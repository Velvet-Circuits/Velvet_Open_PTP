"""PTP/NTP policy and strictly sequential CLOCK_REALTIME ownership. MIT."""
import ipaddress
import math
import re

POLICY_DEFAULTS = {'clockPolicy': 'ptp-only', 'ntpPrimary': '', 'ntpSecondary': '',
                   'ptpLossSeconds': 30, 'ptpRecoverySeconds': 60}
POLICIES = ('ptp-only', 'ntp-only', 'ptp-preferred')


def valid_server(value):
    if type(value) is not str or len(value) > 253 or not value:
        return False
    try:
        ip = ipaddress.ip_address(value)
        return not (ip.is_multicast or ip.is_unspecified or ip.is_loopback or '%' in value)
    except ValueError:
        labels = value.rstrip('.').split('.')
        return (value.lower().rstrip('.') != 'localhost' and not value.endswith('..') and
                all(re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?', label) for label in labels))


def validate_policy(p):
    mode = p['clockPolicy']
    if mode not in POLICIES:
        raise ValueError('Invalid clock policy.')
    for key in ('ntpPrimary', 'ntpSecondary'):
        if type(p[key]) is not str or (p[key] and not valid_server(p[key])):
            raise ValueError('Invalid NTP server: ' + key)
    if p['ntpSecondary'] and p['ntpPrimary'].lower().rstrip('.') == p['ntpSecondary'].lower().rstrip('.'):
        raise ValueError('Configure distinct NTP servers.')
    if mode != 'ptp-only' and (not p['ntpPrimary'] or not p['syncSystemClock']):
        raise ValueError('NTP policies require a primary server and explicit system clock opt-in.')
    if mode == 'ptp-preferred' and p['timestamping'] != 'hardware':
        raise ValueError('Automatic fallback requires hardware PTP timestamping in this preview.')
    for key, lo, hi in (('ptpLossSeconds', 10, 300), ('ptpRecoverySeconds', 15, 600)):
        if type(p[key]) is not int or not lo <= p[key] <= hi:
            raise ValueError('Invalid ' + key)


class SourceSelector:
    """Monotonic hysteresis; no clock changes or OS operations here."""
    def __init__(self, mode, loss, recovery, now):
        self.mode, self.loss, self.recovery = mode, loss, recovery
        self.candidate, self.since, self.observations = None, now, 0
        self.unqualified_since = now
        self.fallback = False

    def target(self, gm, now):
        if self.mode == 'ntp-only':
            return 'ntp'
        if gm != self.candidate:
            self.candidate, self.since, self.observations = gm, now, int(bool(gm))
        elif gm:
            self.observations += 1
        qualified = bool(gm) and self.observations >= 3 and (not self.fallback or now-self.since >= self.recovery)
        if qualified:
            self.unqualified_since = None
            return 'ptp'
        if self.unqualified_since is None:
            self.unqualified_since = now
        # A flapping, never-qualified GM does not reset the loss timer.
        if self.mode == 'ptp-preferred' and (self.fallback or now-self.unqualified_since >= self.loss):
            self.fallback = True
            return 'ntp'
        return None

    def activated(self, source):
        if source == 'ptp':
            self.fallback = False


class ClockOwner:
    """Exactly one managed CLOCK_REALTIME writer. Stop/wait + guard precede start."""
    def __init__(self, stop, guard, start, event):
        self.stop_process, self.guard, self.start_process, self.event = stop, guard, start, event
        self.source, self.process = None, None

    def reap(self):
        if self.process is not None and self.process.poll() is not None:
            source, code = self.source, self.process.returncode
            self.process, self.source = None, None
            self.event('clock_writer_exited', {'source': source, 'exitCode': code})
            return source
        return None

    def switch(self, target):
        if self.source == target and (target is None or self.process is not None and self.process.poll() is None):
            return
        old = self.source
        if self.process is not None:
            try:
                self.stop_process(self.process)
            except Exception as exc:
                raise RuntimeError('Previous clock writer could not be stopped; handover refused.') from exc
            if self.process.poll() is None:
                raise RuntimeError('Previous clock writer did not terminate; handover refused.')
            self.process, self.source = None, None
            self.event('clock_writer_stopped', {'source': old})
        if target is not None:
            # Recheck external clocks after the previous writer has exited.
            self.guard()
            self.process = self.start_process(target)
            self.source = target
            self.event('clock_writer_started', {'source': target, 'previous': old})


def chrony_args(p, user, directory):
    """Every directive is fixed or contains a strictly validated host token."""
    validate_policy(p)
    if p['clockPolicy'] == 'ptp-only':
        raise ValueError('NTP is not enabled.')
    args = ['/usr/sbin/chronyd', '-n', '-R', '-u', user,
            'port 0', 'cmdport 0', 'bindcmdaddress ' + str(directory / 'chronyd.sock'),
            'pidfile ' + str(directory / 'chronyd.pid'), 'leapsecmode slew', 'maxslewrate 1000']
    for host in (p['ntpPrimary'], p['ntpSecondary']):
        if host:
            args.append('server ' + host + ' iburst minpoll 4 maxpoll 6')
    return args


def parse_ntp_tracking(tracking, sources):
    """Require a selected reachable NTP server, not just stale tracking data."""
    fields = {a.strip(): b.strip() for line in tracking.splitlines() if ':' in line
              for a, b in [line.split(':', 1)]}
    selected = None
    for line in sources.splitlines():
        parts = line.split()
        if len(parts) >= 6 and parts[0] == '^*':
            try:
                reach, poll = int(parts[4], 8), int(parts[3])
                last_rx = parts[5]
                match = re.fullmatch(r'(\d+)([mhd]?)', last_rx)
                age = int(match[1]) * {'': 1, 'm': 60, 'h': 3600, 'd': 86400}[match[2]] if match else math.inf
                if reach and 0 <= poll <= 12 and age <= max(30, 3 * 2**poll):
                    selected = {'server': parts[1], 'reach': reach, 'lastRxSeconds': age}
            except (ValueError, KeyError):
                pass
    result = {'synchronized': False, 'server': selected['server'] if selected else None,
              'leapStatus': fields.get('Leap status'), 'stratum': None, 'offsetNs': None,
              'lastOffsetNs': None, 'rootDelayNs': None, 'rootDispersionNs': None}
    try:
        stratum = int(fields.get('Stratum', '0'))
        result['stratum'] = stratum
        # The configured source must be selected and the tracking state fresh/valid.
        if not selected or not 1 <= stratum <= 15 or fields.get('Leap status') != 'Normal':
            return result
        reference = re.search(r'\(([^)]+)\)', fields.get('Reference ID',''))
        if not reference:
            return result
        # Source selection can change between the two monitoring commands.
        # Report no verified estimate unless both refer to the same address.
        try:
            same = ipaddress.ip_address(reference[1]) == ipaddress.ip_address(selected['server'])
        except ValueError:
            same = reference[1].lower() == selected['server'].lower()
        if not same:
            return result
        offset = re.fullmatch(r'(\d+(?:\.\d+)?) seconds (fast|slow) of NTP time', fields.get('System time', ''))
        if not offset:
            return result
        def seconds_ns(name):
            value = float(fields[name].split()[0])
            if not math.isfinite(value) or abs(value) > 1e9:
                raise ValueError('Invalid NTP estimate')
            return round(value * 1e9)
        value = float(offset[1])
        if not math.isfinite(value) or value > 1e9:
            return result
        result.update(synchronized=True, offsetNs=round(value*1e9)*(-1 if offset[2]=='slow' else 1),
                      lastOffsetNs=seconds_ns('Last offset'), rootDelayNs=seconds_ns('Root delay'),
                      rootDispersionNs=seconds_ns('Root dispersion'), **selected)
    except (ValueError, KeyError, OverflowError):
        result['synchronized'] = False
        result['offsetNs'] = None
    return result
