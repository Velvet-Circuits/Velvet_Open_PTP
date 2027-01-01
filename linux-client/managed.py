#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Restricted local management broker and clock supervisor."""
import datetime
import hmac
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

# The service runs Python in isolated mode. Only the installed, root-owned
# application directory is added for our telemetry module.
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from telemetry import Telemetry, parse_sample

CONFIG = pathlib.Path("/etc/velvet-ptp-client")
PROFILE = CONFIG / "profile.json"
TOKEN = CONFIG / "admin-token"
RUN = pathlib.Path("/run/velvet-ptp-client")
UNIT = "velvet-ptp-client.service"
SYSTEM_UNITS = ("systemd-timesyncd.service", "chrony.service", "chronyd.service", "ntp.service", "ntpsec.service", "openntpd.service")
PTP_NAMES = {"ptp4l", "phc2sys", "timemaster", "ts2phc"}
SYSTEM_NAMES = {"chronyd", "ntpd", "ntpsec", "openntpd", "systemd-timesyn"}
FIELDS = {"interface", "domain", "timestamping", "transport", "delay", "announce", "sync", "delayReq", "syncSystemClock", "expectedUtcOffset"}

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
    if type(p) is not dict or set(p) != FIELDS:
        raise ValueError("Invalid or incomplete client profile.")
    if type(p["interface"]) is not str or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}", p["interface"]) or p["interface"] in ("global", "lo"):
        raise ValueError("Invalid interface.")
    for key, choices in (("timestamping", ("hardware", "software")), ("transport", ("UDPv4", "UDPv6", "L2")), ("delay", ("E2E", "P2P"))):
        if p[key] not in choices:
            raise ValueError("Invalid " + key)
    for key, lo, hi in (("domain", 0, 127), ("announce", -3, 4), ("sync", -7, 4), ("delayReq", -7, 4), ("expectedUtcOffset", 0, 100)):
        if type(p[key]) is not int or not lo <= p[key] <= hi:
            raise ValueError("Invalid " + key)
    if type(p["syncSystemClock"]) is not bool:
        raise ValueError("Invalid system clock setting.")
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

def state():
    log = command(["/usr/bin/journalctl", "-u", UNIT, "-n", "25", "--no-pager", "-o", "short-iso"], check=False)
    return {"profile": read_profile(), "active": unit_property(UNIT, "ActiveState"),
            "boot": unit_property(UNIT, "UnitFileState") == "enabled", "conflicts": conflicts(False, True),
            "bootConflicts": boot_conflicts(), "log": log.stdout[-10000:]}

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
    iface = pathlib.Path("/sys/class/net") / p["interface"]
    if not iface.is_dir() or (iface / "operstate").read_text().strip() != "up":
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

def engine():
    p = read_profile()
    check_start(p)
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
                        "softwareFreeRunning": software_free, "error": error, "historyError": history.error, "profile": p})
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
            if type(request) is not dict or set(request) != {"token", "action", "data"}:
                raise ValueError("Invalid request.")
            supplied = request["token"]
            expected = TOKEN.read_text().strip()
            if type(supplied) is not str or not re.fullmatch(r"[0-9a-f]{64}", supplied) or not re.fullmatch(r"[0-9a-f]{64}", expected) or not hmac.compare_digest(supplied, expected):
                code, result = 401, {"error": "Invalid administration token."}
            else:
                result, code = action(request["action"], request["data"]), 200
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
        server.serve_forever()

if __name__ == "__main__":
    if os.geteuid() != 0:
        raise SystemExit("Root supervisor must run via systemd.")
    if sys.argv[1:] == ["engine"]:
        engine()
    elif sys.argv[1:] == ["broker"]:
        broker()
    else:
        raise SystemExit("Unknown invocation.")
