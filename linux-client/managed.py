#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Restricted local management broker and clock supervisor."""
import datetime
import getpass
import json
import os
import pathlib
import re
import signal
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import stat

# The service runs Python in isolated mode. Only the installed, root-owned
# application directory is added for our telemetry module.
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from telemetry import Telemetry, parse_sample
from auth import PasswordAuth, write_record, password_bytes
from fallback import POLICY_DEFAULTS, validate_policy, SourceSelector, ClockOwner, chrony_args, parse_ntp_tracking

CONFIG = pathlib.Path("/etc/velvet-ptp-client")
PROFILE = CONFIG / "profile.json"
PASSWORD = CONFIG / "admin-password.json"
RUN = pathlib.Path("/run/velvet-ptp-client")
UNIT = "velvet-ptp-client.service"
SYSTEM_UNITS = ("systemd-timesyncd.service", "chrony.service", "chronyd.service", "ntp.service", "ntpsec.service", "openntpd.service")
PTP_NAMES = {"ptp4l", "phc2sys", "timemaster", "ts2phc"}
SYSTEM_NAMES = {"chronyd", "ntpd", "ntpsec", "openntpd", "systemd-timesyn"}
LEGACY_FIELDS = {"interface", "domain", "timestamping", "transport", "delay", "announce", "sync", "delayReq", "syncSystemClock", "expectedUtcOffset"}
FIELDS = LEGACY_FIELDS | set(POLICY_DEFAULTS)

def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()

def atomic_json(path, value):
    fd, temp = tempfile.mkstemp(prefix=".velvet-", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as out:
            os.fchmod(out.fileno(), 0o644)
            json.dump(value, out, allow_nan=False)
            out.write("\n")
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)

def validate(p):
    if type(p) is not dict or set(p) not in (LEGACY_FIELDS, FIELDS):
        raise ValueError("Invalid or incomplete client profile.")
    if set(p) == LEGACY_FIELDS:
        p = {**p, **POLICY_DEFAULTS}
    if type(p["interface"]) is not str or (not (p['clockPolicy'] == 'ntp-only' and p['interface'] == '') and
            (not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}", p["interface"]) or p["interface"] in ("global", "lo"))):
        raise ValueError("Invalid interface.")
    for key, choices in (("timestamping", ("hardware", "software")), ("transport", ("UDPv4", "UDPv6", "L2")), ("delay", ("E2E", "P2P"))):
        if p[key] not in choices:
            raise ValueError("Invalid " + key)
    for key, lo, hi in (("domain", 0, 127), ("announce", -3, 4), ("sync", -7, 4), ("delayReq", -7, 4), ("expectedUtcOffset", 0, 100)):
        if type(p[key]) is not int or not lo <= p[key] <= hi:
            raise ValueError("Invalid " + key)
    if type(p["syncSystemClock"]) is not bool:
        raise ValueError("Invalid system clock setting.")
    validate_policy(p)
    return dict(p)

def render(p, free_running=False):
    p = validate(p)
    lines = ["[global]", "clientOnly 1", "domainNumber " + str(p["domain"]),
             "network_transport " + p["transport"], "delay_mechanism " + p["delay"],
             "time_stamping " + p["timestamping"], "twoStepFlag 1", "ptp_minor_version 0",
             "logAnnounceInterval " + str(p["announce"]), "logSyncInterval " + str(p["sync"]),
             "logMinDelayReqInterval " + str(p["delayReq"]), "uds_address /run/velvet-ptp-client/ptp4l",
             "uds_ro_address /run/velvet-ptp-client/ptp4lro", "uds_ro_file_mode 0666", "step_threshold 0"]
    if p["timestamping"] == "software":
        lines += ["first_step_threshold 0", "kernel_leap 0"]
    if free_running:
        lines += ["free_running 1"]
    return "\n".join(lines + ["[" + p["interface"] + "]", ""])

def command(args, timeout=8, check=True):
    done = subprocess.run(args, text=True, capture_output=True, timeout=timeout, env={**os.environ, "LC_ALL": "C"})
    if check and done.returncode:
        raise RuntimeError((done.stderr or done.stdout or "Command failed").strip()[:500])
    return done

def read_profile():
    try:
        return validate(json.loads(PROFILE.read_text()))
    except FileNotFoundError:
        return None

def unit_property(unit, prop):
    return command(["/usr/bin/systemctl", "show", "--property="+prop, "--value", unit], check=False).stdout.strip() or "unknown"

def conflicts(ptp=True, system_clock=False, exclude=()):
    names = set()
    for entry in pathlib.Path("/proc").glob("[0-9]*/comm"):
        if int(entry.parent.name) in exclude:
            continue
        try:
            names.add(entry.read_text().strip())
        except OSError:
            pass
    found = sorted(names & (PTP_NAMES if ptp else set()))
    if system_clock:
        found += sorted(names & SYSTEM_NAMES)
        for unit in SYSTEM_UNITS:
            if unit_property(unit, "ActiveState") in ("active", "activating", "reloading"):
                found.append(unit)
    return sorted(set(found))

def process_family(pid):
    # Chrony can have helper processes. Exclude only descendants of our live
    # supervised writer; after it is stopped no stale/orphan helper is exempt.
    parents = {}
    for path in pathlib.Path('/proc').glob('[0-9]*/status'):
        try:
            match = re.search(r'^PPid:\s+(\d+)\s*$',path.read_text(),re.M)
            if match:
                parents[int(path.parent.name)] = int(match[1])
        except OSError:
            pass
    family = {pid}
    while True:
        extra = {child for child,parent in parents.items() if parent in family} - family
        if not extra:
            return tuple(family)
        family.update(extra)

def state():
    log = command(["/usr/bin/journalctl", "-u", UNIT, "-n", "25", "--no-pager", "-o", "short-iso"], check=False)
    return {"profile": read_profile(), "active": unit_property(UNIT, "ActiveState"),
            "boot": unit_property(UNIT, "UnitFileState") == "enabled", "conflicts": conflicts(False, True, own_ntp_pid()),
            "bootConflicts": boot_conflicts(), "ntpAvailable": ntp_available(), "log": log.stdout[-10000:]}

def own_ntp_pid():
    # For display only: exclude our own chronyd, not an external process or a stale PID.
    try:
        raw = json.loads((RUN/'status.json').read_text())
        pid = raw.get('writerPid')
        parent = int(unit_property(UNIT, 'MainPID'))
        if raw.get('clockSource') == 'ntp' and type(pid) is int and pid > 1 and parent > 1:
            proc = pathlib.Path('/proc')/str(pid)
            if (proc/'comm').read_text().strip() == 'chronyd' and re.search(r'^PPid:\s+'+str(parent)+r'\s*$', (proc/'status').read_text(), re.M):
                return process_family(pid)
    except (OSError, ValueError, TypeError):
        pass
    return ()

def ntp_identity():
    import pwd
    for path in ('/usr/sbin/chronyd', '/usr/bin/chronyc'):
        if not os.access(path, os.X_OK):
            raise ValueError('Chrony is not installed. Run install.sh --managed --with-ntp.')
    for name in ('_chrony', 'chrony'):
        try:
            account = pwd.getpwnam(name)
            if account.pw_uid != 0 and account.pw_gid != 0:
                return account
        except KeyError:
            pass
    raise ValueError('Chrony service account unavailable.')

def ntp_available():
    try:
        ntp_identity()
        return True
    except (ValueError, ImportError):
        return False

def boot_conflicts():
    return [unit for unit in SYSTEM_UNITS if unit_property(unit, "UnitFileState") in ("enabled", "enabled-runtime")]

def parse_timestamp_caps(caps):
    has = lambda flag: bool(re.search(r"^\s*"+flag+r"(?:\s*\([^\n]*\))?\s*$", caps, re.M))
    legacy = re.search(r"^\s*PTP Hardware Clock:\s*(\d+)\s*$", caps, re.M)
    provider = re.search(r"^\s*Hardware timestamp provider index:\s*(\d+)\s*$", caps, re.M)
    qualifier = re.search(r"^\s*Hardware timestamp provider qualifier:\s*(\S+)", caps, re.M | re.I)
    phc = int(legacy[1]) if legacy else (int(provider[1]) if provider and qualifier and qualifier[1].lower() == "precise" else None)
    return {"hardware": has("hardware-transmit") and has("hardware-receive") and has("hardware-raw-clock"), "software": has("software-transmit") and has("software-receive"), "phc": phc}

def check_nic(p):
    if p.get('clockPolicy') == 'ntp-only':
        return
    iface = pathlib.Path("/sys/class/net") / p["interface"]
    if not iface.is_dir() or (p.get('clockPolicy') != 'ptp-preferred' and (iface / "operstate").read_text().strip() != "up"):
        raise ValueError("Selected network interface is not up.")
    caps = parse_timestamp_caps(command(["/usr/sbin/ethtool", "-T", p["interface"]]).stdout)
    if p["timestamping"] == "hardware":
        if (iface / "master").exists():
            raise ValueError("NIC belongs to a bridge/bond; use a dedicated physical PTP interface.")
        if not caps["hardware"] or caps["phc"] is None:
            raise ValueError("Hardware timestamping and PHC not confirmed.")
        if not pathlib.Path("/dev/ptp"+str(caps["phc"])).exists():
            raise ValueError("Reported PHC device /dev/ptp"+str(caps["phc"])+" is unavailable.")
    elif not caps["software"]:
        raise ValueError("Software timestamping not confirmed.")

def check_start(p):
    if not p:
        raise ValueError("Apply a profile first.")
    check_nic(p)
    if p.get('clockPolicy', 'ptp-only') != 'ptp-only':
        ntp_identity()
    blocked = conflicts(True, p["syncSystemClock"])
    if blocked:
        raise ValueError("Conflicting clock processes/services: " + ", ".join(blocked) + ". Stop or migrate them separately.")

def action(name, data):
    if name == "status" and data == {}:
        return state()
    if name == "apply":
        if unit_property(UNIT, "ActiveState") not in ("inactive", "failed"):
            raise ValueError("Stop the client before applying configuration.")
        if unit_property(UNIT, "UnitFileState") == "enabled":
            raise ValueError("Disable boot startup before applying a different profile.")
        p = validate(data)
        check_nic(p)
        if p['clockPolicy'] != 'ptp-only':
            ntp_identity()
        atomic_json(PROFILE, p)
        return state()
    if name != "service" or type(data) is not dict or set(data) != {"action"}:
        raise ValueError("Unknown management operation.")
    verb = data["action"]
    if verb not in ("start", "stop", "restart", "enable", "disable"):
        raise ValueError("Invalid service action.")
    p = read_profile()
    if verb == "start" and unit_property(UNIT, "ActiveState") != "active":
        check_start(p)
    if verb == "restart":
        if not p:
            raise ValueError("Apply a profile first.")
        check_nic(p)
        if p['clockPolicy'] != 'ptp-only':
            ntp_identity()
    if verb == "enable" and (not p or unit_property(UNIT, "ActiveState") != "active"):
        raise ValueError("Start and validate the client before enabling boot startup.")
    if verb == "enable" and p["syncSystemClock"]:
        blocked = boot_conflicts()
        if blocked:
            raise ValueError("Other system clock services enabled at boot: " + ", ".join(blocked))
    command(["/usr/bin/systemctl", verb, UNIT], timeout=35)
    return state()

def parse_pmc(text):
    result, current = {}, None
    for raw in text.splitlines():
        line = raw.strip()
        header = re.match(r"^(\S+).*\bRESPONSE\s+MANAGEMENT\s+([A-Z0-9_]+)\s*$", line)
        if header:
            current = {}
            result.setdefault(header[2], []).append(current)
        elif re.search(r"sending:|MANAGEMENT_ERROR_STATUS|\bRESPONSE\s+MANAGEMENT", line):
            current = None
        elif current is not None:
            pair = re.match(r"^([A-Za-z][A-Za-z0-9_]*)\s+(.+)$", line)
            if pair:
                current[pair[1]] = pair[2].strip()
    return result

def gm_ready(text, p, acquiring=False):
    d = parse_pmc(text)
    ports = d.get("PORT_DATA_SET", [])
    props = d.get("TIME_PROPERTIES_DATA_SET", [{}])[0]
    ts = d.get("TIME_STATUS_NP", [{}])[0]
    local = d.get("DEFAULT_DATA_SET", [{}])[0]
    states = ("SLAVE", "CLIENT", "UNCALIBRATED") if acquiring else ("SLAVE", "CLIENT")
    if (len(ports) != 1 or ports[0].get("portState") not in states
        or ts.get("gmPresent") != "true" or not ts.get("gmIdentity") or ts.get("gmIdentity") == local.get("clockIdentity")
        or local.get("domainNumber") != str(p["domain"])
        or props.get("currentUtcOffset") != str(p["expectedUtcOffset"])
        or props.get("currentUtcOffsetValid") != "1" or props.get("ptpTimescale") != "1"
        or props.get("leap61") != "0" or props.get("leap59") != "0"):
        return None
    return ts["gmIdentity"]

def pmc(p):
    address = RUN / "pmc"
    address.unlink(missing_ok=True)
    try:
        return command(["/usr/sbin/pmc", "-u", "-d", str(p["domain"]), "-s", str(RUN/"ptp4lro"), "-i", str(address),
                        "GET PORT_DATA_SET", "GET TIME_STATUS_NP", "GET CURRENT_DATA_SET", "GET PARENT_DATA_SET",
                        "GET DEFAULT_DATA_SET", "GET TIME_PROPERTIES_DATA_SET"], timeout=4).stdout
    finally:
        address.unlink(missing_ok=True)

def notify(message):
    addr = os.environ.get("NOTIFY_SOCKET")
    if addr:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sender:
            sender.connect("\0" + addr[1:] if addr.startswith("@") else addr)
            sender.sendall(message.encode())

def terminate(child):
    if child is not None and child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(timeout=3)

def prepare_ntp_directory(account):
    directory = RUN/'chrony'
    if directory.is_symlink():
        raise RuntimeError('Unexpected Chrony runtime symlink.')
    directory.mkdir(mode=0o770, exist_ok=True)
    info = directory.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, account.pw_uid):
        raise RuntimeError('Unexpected Chrony runtime directory ownership.')
    os.chown(directory, 0, account.pw_gid)
    os.chmod(directory, 0o770)
    # Called only after checking no other clock writer exists. Clear only our paths.
    for name in ('chronyd.pid', 'chronyd.sock'):
        path = directory/name
        if path.exists() or path.is_symlink():
            path.unlink()
    # Chrony validates the directory owner/group against its privilege-drop
    # account. The parent runtime directory remains root-owned.
    os.chown(directory, account.pw_uid, account.pw_gid)
    return directory

def query_ntp(account):
    socket_path = RUN/'chrony'/'chronyd.sock'
    def query(verb):
        result = subprocess.run(['/usr/bin/chronyc', '-n', '-h', str(socket_path), verb],
                                text=True, capture_output=True, timeout=3,
                                env={**os.environ, 'LC_ALL':'C'}, user=account.pw_uid,
                                group=account.pw_gid, extra_groups=[])
        if result.returncode:
            raise RuntimeError((result.stderr or result.stdout or 'Chrony query failed').strip()[:250])
        return result.stdout
    result = parse_ntp_tracking(query('tracking'), query('sources'))
    return {**result, 'timestamp': now()}

def hybrid_engine(p):
    """NTP-only or hardware PTP preferred. Never allow two owned system writers."""
    stopping = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())
    signal.signal(signal.SIGINT, lambda *_: stopping.set())
    account = ntp_identity()
    history = Telemetry(p)
    history.event('engine_started', {'clockPolicy': p['clockPolicy'], 'syncSystemClock': True})
    selector = SourceSelector(p['clockPolicy'], p['ptpLossSeconds'], p['ptpRecoverySeconds'], time.monotonic())
    lock = threading.Lock()
    ptp, ptp_started, ptp_retry = None, 0, 0
    latest_ptp, latest_system, generation, ptp_generation = None, None, 0, 0
    prior_gm, prior_port, prior_ntp = None, None, None
    ever_owner, ntp_was_synced = False, False
    ntp_last_ok = 0
    retry = {'ptp': 0, 'ntp': 0}

    def capture(stream, source, token):
        nonlocal latest_ptp, latest_system
        for line in stream:
            print(line.rstrip(), flush=True)
            sample = parse_sample(source, line)
            if sample:
                with lock:
                    if source == 'ptp' and token == ptp_generation:
                        latest_ptp = (sample, time.monotonic())
                        history.sample(sample)
                    elif source == 'system' and token == generation:
                        latest_system = sample
                        history.sample(sample)
        stream.close()

    def stop_ptp():
        nonlocal ptp, latest_ptp, ptp_generation
        with lock:
            ptp_generation += 1
            latest_ptp = None
        terminate(ptp)
        ptp = None

    def start_ptp():
        nonlocal ptp, ptp_started, ptp_generation
        check_nic(p)
        for filename in ('ptp4l', 'ptp4lro'):
            (RUN/filename).unlink(missing_ok=True)
        (RUN/'ptp4l.conf').write_text(render(p))
        ptp = subprocess.Popen(['/usr/sbin/ptp4l', '-f', str(RUN/'ptp4l.conf'), '-m'],
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
        ptp_started = time.monotonic()
        ptp_generation += 1
        threading.Thread(target=capture, args=(ptp.stdout, 'ptp', ptp_generation), daemon=True).start()
        history.event('ptp_monitor_started')

    def guard():
        excluded = set()
        for proc in (ptp,owner.process):
            if proc is not None and proc.poll() is None:
                excluded.update(process_family(proc.pid))
        blocked = conflicts(True, True, excluded)
        if blocked:
            raise RuntimeError('Conflicting clock processes/services: ' + ', '.join(blocked))

    def start_writer(source):
        nonlocal generation, latest_system, ntp_was_synced, ntp_last_ok
        if stopping.is_set():
            raise OSError('Service stopping; handover cancelled.')
        with lock:
            generation += 1
            latest_system = None
        if source == 'ptp':
            # Revalidate after stopping Chrony, immediately before starting phc2sys.
            try:
                valid = ptp is not None and ptp.poll() is None and gm_ready(pmc(p),p) == selector.candidate
            except (OSError, RuntimeError, subprocess.TimeoutExpired):
                valid = False
            if not valid or not selector.candidate:
                raise OSError('Grandmaster no longer validated at handover.')
            proc = subprocess.Popen(['/usr/sbin/phc2sys','-a','-r','-n',str(p['domain']),'-z',str(RUN/'ptp4l'),
                                     '-F','0','-S','0','-x','-m'],stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,bufsize=1)
            threading.Thread(target=capture,args=(proc.stdout,'system',generation),daemon=True).start()
            return proc
        ntp_was_synced = False
        ntp_last_ok = time.monotonic()
        directory = prepare_ntp_directory(account)
        # No distribution config, no step directive, no NTP server listener.
        # Permit access to the private command directory before chronyd drops
        # privileges, without adding DAC_OVERRIDE to the supervisor.
        return subprocess.Popen(chrony_args(p, account.pw_name, directory), stdout=None, stderr=subprocess.STDOUT,
                                extra_groups=[account.pw_gid])

    owner = ClockOwner(terminate, guard, start_writer, history.event)
    try:
        notify('READY=1\nSTATUS=Managed clock policy acquiring source')
        while not stopping.is_set():
            tick = time.monotonic()
            error, text, gm, ntp = None, '', None, None
            exited = owner.reap()
            if exited:
                retry[exited] = tick + 30
                error = exited.upper()+' writer exited; holding clock until retry.'
            guard()
            if p['clockPolicy'] == 'ptp-preferred':
                if ptp is not None and (ptp.poll() is not None or (not (RUN/'ptp4lro').is_socket() and tick-ptp_started>10)):
                    if owner.source == 'ptp':
                        owner.switch(None)
                    stop_ptp()
                    ptp_retry = tick+15
                    history.event('ptp_monitor_unavailable')
                if ptp is None and tick >= ptp_retry:
                    try:
                        start_ptp()
                    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as exc:
                        stop_ptp()
                        ptp_retry = tick+15
                        error = 'PTP monitor unavailable: '+str(exc)[:200]
                if ptp is not None and (RUN/'ptp4lro').is_socket():
                    try:
                        text = pmc(p)
                        gm = gm_ready(text,p)
                    except (OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
                        error = 'PTP management unavailable: '+str(exc)[:200]
                ports = parse_pmc(text).get('PORT_DATA_SET', [])
                port = ports[0].get('portState') if len(ports)==1 else None
                if port != prior_port:
                    history.event('port_state_changed', {'from':prior_port,'to':port}); prior_port=port
                if gm != prior_gm:
                    history.event('grandmaster_changed' if gm and prior_gm else 'grandmaster_acquired' if gm else 'grandmaster_lost',{'from':prior_gm,'to':gm});prior_gm=gm
                with lock:
                    observed = latest_ptp
                # When acquiring/recovering, require a recent locked PHC close to GM.
                # While PTP owns the system clock, a transient offset excursion alone
                # is not loss of the master and must not trigger an NTP handover.
                if not observed or time.monotonic()-observed[1]>max(3,3*2**p['sync']) or observed[0]['servoState'] not in (2,3) or (owner.source!='ptp' and abs(observed[0]['offsetNs'])>10000):
                    gm = None
            selection_gm = gm if tick >= retry['ptp'] else None
            target = selector.target(selection_gm, time.monotonic())
            if target is not None and tick < retry[target]:
                target = None
            try:
                owner.switch(target)
                if owner.source:
                    ever_owner = True
                    selector.activated(owner.source)
            except OSError as exc:
                if target:
                    retry[target] = tick+30
                error = 'Clock writer startup failed: '+str(exc)[:250]
                history.event('clock_writer_start_failed', {'source':target,'error':error})
            if owner.source == 'ntp' and owner.process.poll() is None:
                try:
                    ntp = query_ntp(account)
                    ntp_last_ok = time.monotonic()
                    if ntp['synchronized']:
                        ntp_was_synced = True
                        history.sample({**ntp,'source':'ntp','delayNs':ntp['rootDelayNs'],'outsideTarget':False})
                except (OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
                    error = 'NTP telemetry unavailable: '+str(exc)[:200]
                    if time.monotonic()-ntp_last_ok >= 15:
                        print(error + '; stopping NTP writer before retry.', file=sys.stderr, flush=True)
                        history.event('ntp_monitor_unavailable', {'error':error})
                        owner.switch(None)
                        retry['ntp'] = time.monotonic()+30
            ntp_state = (ntp.get('server'),ntp.get('synchronized')) if ntp else None
            if ntp_state != prior_ntp:
                history.event('ntp_source_state_changed', {'server':ntp_state[0] if ntp_state else None,'synchronized':ntp_state[1] if ntp_state else False});prior_ntp=ntp_state
            with lock:
                system = latest_system if owner.source == 'ptp' else None
            if owner.source == 'ntp':
                source_state = 'ntp-synchronized' if ntp and ntp['synchronized'] else 'ntp-holdover' if ntp_was_synced else 'ntp-acquiring'
            elif owner.source == 'ptp':
                source_state = 'ptp-tracking' if system and system['servoState'] in (2,3) else 'ptp-acquiring'
            else:
                source_state = 'holdover' if ever_owner else 'acquiring'
            atomic_json(RUN/'status.json', {'timestamp':now(),'pmc':text,'systemServo':system,'gmVerified':bool(gm),
                       'servoRunning':owner.source=='ptp','softwareFreeRunning':False,'error':error,'historyError':history.error,
                       'clockSource':owner.source,'sourceState':source_state,'ntp':ntp,
                       'writerPid':owner.process.pid if owner.process else None,'profile':p})
            stopping.wait(2)
    except Exception as exc:
        history.event('engine_error', str(exc)[:300])
        raise
    finally:
        try:
            owner.switch(None)
        finally:
            stop_ptp()
            history.event('engine_stopped')
            history.close()
            (RUN/'status.json').unlink(missing_ok=True)

def engine():
    p = read_profile()
    check_start(p)
    if p['clockPolicy'] != 'ptp-only':
        hybrid_engine(p)
        return
    path = RUN / "ptp4l.conf"
    stopping = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())
    signal.signal(signal.SIGINT, lambda *_: stopping.set())
    child, servo, sample, candidate, stable = None, None, None, None, 0
    generation = 0
    lock = threading.Lock()
    history = Telemetry(p)
    history.event('engine_started', {'syncSystemClock': p['syncSystemClock'], 'syncInterval': p['sync']})
    previous_gm, previous_port = None, None
    def capture(stream, source, gen=None):
        nonlocal sample
        for line in stream:
            print(line.rstrip(), flush=True)
            parsed = parse_sample(source, line)
            if parsed:
                if source == 'ptp':
                    history.sample(parsed)
                    continue
                with lock:
                    if generation == gen:
                        sample = parsed
                        history.sample(parsed)
        stream.close()
    def stop_servo():
        nonlocal servo, sample, generation
        with lock:
            generation += 1
            sample = None
        if servo is not None:
            terminate(servo)
            history.event('system_servo_stopped')
        servo = None
    def start_ptp(free=False):
        for filename in ("ptp4l", "ptp4lro"):
            (RUN/filename).unlink(missing_ok=True)
        path.write_text(render(p, free))
        proc = subprocess.Popen(["/usr/sbin/ptp4l", "-f", str(path), "-m"], stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, bufsize=1)
        threading.Thread(target=capture, args=(proc.stdout, 'ptp'), daemon=True).start()
        until = time.monotonic() + 10
        while time.monotonic() < until and not stopping.is_set():
            if proc.poll() is not None:
                raise RuntimeError("ptp4l exited during startup.")
            if (RUN/"ptp4lro").is_socket():
                return proc
            stopping.wait(.25)
        terminate(proc)
        raise RuntimeError("ptp4l did not create its read-only management socket.")
    # Software timestamping is started in free-running mode first. A valid,
    # stable GM must be seen before restarting it with system discipline.
    software_free = p["timestamping"] == "software"
    software_deadline = None
    try:
        child = start_ptp(software_free)
        notify("READY=1\nSTATUS=PTP client running; acquiring Grandmaster")
        while not stopping.is_set():
            if child.poll() is not None or (servo is not None and servo.poll() is not None):
                raise RuntimeError("A clock process exited unexpectedly.")
            blocked = conflicts(True, p["syncSystemClock"], tuple(x.pid for x in (child, servo) if x))
            if blocked:
                raise RuntimeError("New clock conflict: " + ", ".join(blocked))
            text, error = "", None
            try:
                text = pmc(p)
            except (OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
                error = str(exc)[:350]
            gm = gm_ready(text, p, acquiring=software_free)
            ports = parse_pmc(text).get('PORT_DATA_SET', [])
            port = ports[0].get('portState') if len(ports) == 1 else None
            if port != previous_port:
                history.event('port_state_changed', {'from': previous_port, 'to': port})
                previous_port = port
            if gm != previous_gm:
                event = 'grandmaster_changed' if gm and previous_gm else 'grandmaster_acquired' if gm else 'grandmaster_lost'
                history.event(event, {'from': previous_gm, 'to': gm})
                previous_gm = gm
            if p["timestamping"] == "software" and not software_free:
                # During the one-time acquisition window, allow an uncalibrated
                # port only if the same validated GM/time properties are visible,
                # or wait briefly for Announce after the engine restart.
                visible = gm_ready(text, p, acquiring=True)
                selected = parse_pmc(text).get("TIME_STATUS_NP", [{}])[0].get("gmPresent") == "true"
                if gm == candidate:
                    software_deadline = None
                elif (software_deadline is None or time.monotonic() > software_deadline
                      or (selected and visible != candidate)):
                    raise RuntimeError("Software client lost verified Grandmaster; stopped.")
            elif gm != candidate:
                stop_servo()
                candidate, stable = gm, 0
            elif gm:
                stable += 1
            if gm and stable >= 2 and p["syncSystemClock"]:
                if p["timestamping"] == "hardware" and servo is None:
                    servo = subprocess.Popen(["/usr/sbin/phc2sys", "-a", "-r", "-n", str(p["domain"]), "-z", str(RUN/"ptp4l"),
                                               "-F", "0", "-S", "0", "-x", "-m"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
                    history.event('system_servo_started', {'grandmaster': gm})
                    threading.Thread(target=capture, args=(servo.stdout, 'system', generation), daemon=True).start()
                elif software_free:
                    # The administrator explicitly authorized system clock
                    # slew. Restart software ptp4l after validating the GM.
                    terminate(child)
                    child = start_ptp(False)
                    software_free = False
                    software_deadline = time.monotonic() + 20
                    text, gm = "", None
            with lock:
                fresh_sample = sample
            atomic_json(RUN/"status.json", {"timestamp": now(), "pmc": text, "systemServo": fresh_sample,
                        "gmVerified": bool(gm), "servoRunning": servo is not None,
                        "softwareFreeRunning": software_free, "error": error, "historyError": history.error,
                        "clockSource": 'ptp' if servo is not None or p['timestamping']=='software' and not software_free else None,
                        "profile": p})
            stopping.wait(2)
    except Exception as exc:
        history.event('engine_error', str(exc)[:300])
        raise
    finally:
        stop_servo()
        terminate(child)
        history.event('engine_stopped')
        history.close()
        (RUN/"status.json").unlink(missing_ok=True)

class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(8)
        code, result = 400, {}
        try:
            raw = self.rfile.readline(16385)
            if len(raw) > 16384 or not raw.endswith(b"\n"):
                raise ValueError("Invalid request length.")
            request = json.loads(raw)
            if type(request) is not dict or set(request) != {"session", "action", "data"}:
                raise ValueError("Invalid request.")
            code, result = self.server.auth.handle(request["session"], request["action"], request["data"], action)
        except (ValueError, RuntimeError, OSError, subprocess.TimeoutExpired) as exc:
            result = {"error": str(exc)[:500]}
        self.wfile.write((json.dumps({"code": code, "data": result}) + "\n").encode())
        self.wfile.flush()

def broker():
    if os.environ.get("LISTEN_PID") != str(os.getpid()) or os.environ.get("LISTEN_FDS") != "1":
        raise RuntimeError("Requires systemd Unix socket activation.")
    with socketserver.UnixStreamServer("", Handler, bind_and_activate=False) as server:
        server.socket.close()
        server.socket = socket.socket(fileno=3)
        server.auth = PasswordAuth(PASSWORD)
        server.serve_forever()

def reset_password():
    if not sys.stdin.isatty():
        raise SystemExit("Run password reset interactively in a terminal.")
    first = getpass.getpass("New administration password (12–128 characters): ")
    second = getpass.getpass("Confirm new password: ")
    if first != second:
        raise SystemExit("Passwords do not match; unchanged.")
    try:
        password_bytes(first, new=True)
        write_record(PASSWORD, first, replace=True)
    except (ValueError, OSError, RuntimeError) as exc:
        raise SystemExit(str(exc)) from None
    print("Administration password reset. Existing sessions are revoked; clock service unchanged.")


if __name__ == "__main__":
    if os.geteuid() != 0:
        raise SystemExit("Root supervisor must run via systemd.")
    if sys.argv[1:] == ["engine"]:
        engine()
    elif sys.argv[1:] == ["broker"]:
        broker()
    elif sys.argv[1:] == ["reset-password"]:
        reset_password()
    else:
        raise SystemExit("Unknown invocation.")
