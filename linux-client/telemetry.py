"""Bounded, asynchronous, persistent LinuxPTP telemetry. MIT license."""
import datetime
import json
import os
import pathlib
import queue
import re
import threading
import time
import uuid

STATE = pathlib.Path('/var/lib/velvet-ptp-client')
HOUR = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}\.jsonl$')
MAX_HOUR_BYTES = 16 * 1024 * 1024
TARGET_NS = 10000


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def parse_sample(source, line):
    pattern = (r'\bmaster offset\s+([+-]?\d+)\s+s(\d+)\s+freq\s+([+-]?\d+)\s+path delay\s+([+-]?\d+)'
               if source == 'ptp' else r'\bCLOCK_REALTIME\b.*?\boffset\s+([+-]?\d+)\s+s(\d+)\s+freq\s+([+-]?\d+)\s+delay\s+([+-]?\d+)')
    match = re.search(pattern, line)
    if not match:
        return None
    offset, state, freq, delay = map(int, match.groups())
    tick = re.search(r'\[(\d+(?:\.\d+)?)\]', line)
    return {'timestamp': now(), 'source': source, 'offsetNs': offset,
            'servoState': state, 'freqPpb': freq, 'delayNs': delay,
            'outsideTarget': abs(offset) > TARGET_NS,
            'monotonicSec': float(tick[1]) if tick else None}


class Telemetry:
    """Clock readers enqueue without waiting on filesystem I/O.

    Single writer, UTC-hour JSONL files, seven complete days plus current day.
    A disk error or rate cap is visible but never interrupts clock discipline.
    """
    def __init__(self, profile, directory=STATE):
        self.directory = pathlib.Path(directory)
        self.session = uuid.uuid4().hex
        self.context = {k: profile[k] for k in ('interface', 'domain', 'timestamping')}
        self.context['clockPolicy'] = profile.get('clockPolicy', 'ptp-only')
        self.pending = queue.Queue(maxsize=4096)
        self.error = None
        self.closed = False
        self.worker = threading.Thread(target=self._write, daemon=True)
        self.worker.start()

    def _warn(self, message):
        if self.error != message:
            self.error = message
            print('Velvet telemetry: ' + message, flush=True)

    def _enqueue(self, record):
        if self.closed:
            return
        try:
            self.pending.put_nowait({**record, **self.context, 'session': self.session})
        except queue.Full:
            self._warn('History queue full; samples dropped.')

    def sample(self, sample):
        self._enqueue({'kind': 'sample', **sample})

    def event(self, event, detail=None):
        self._enqueue({'kind': 'event', 'timestamp': now(), 'event': event, 'detail': detail})

    def _prune(self, hour):
        cutoff = (datetime.date.fromisoformat(hour[:10]) - datetime.timedelta(days=7)).isoformat()
        for path in self.directory.iterdir():
            if HOUR.fullmatch(path.name) and path.name[:10] < cutoff:
                path.unlink()

    def _write(self):
        fd, hour, size, last_sync = None, None, 0, time.monotonic()
        try:
            while not self.closed or not self.pending.empty():
                try:
                    record = self.pending.get(timeout=.25)
                except queue.Empty:
                    continue
                try:
                    key = record['timestamp'][:13]
                    if key != hour or fd is None:
                        if fd is not None:
                            os.close(fd)
                            fd = None
                        self._prune(key)
                        path = self.directory / (key + '.jsonl')
                        fd = os.open(path, os.O_CREAT | os.O_WRONLY | os.O_APPEND | getattr(os, 'O_NOFOLLOW', 0), 0o644)
                        hour, size = key, os.fstat(fd).st_size
                    data = (json.dumps(record, separators=(',', ':'), allow_nan=False) + '\n').encode('utf-8')
                    if size + len(data) > MAX_HOUR_BYTES:
                        self._warn('Hourly telemetry storage cap reached; samples dropped.')
                        continue
                    written = os.write(fd, data)
                    size += written
                    if written != len(data):
                        self._warn('Incomplete history write; a sample was lost.')
                    if time.monotonic() - last_sync >= 30:
                        os.fsync(fd)
                        last_sync = time.monotonic()
                except (OSError, ValueError) as exc:
                    self._warn('History unavailable: ' + str(exc)[:180])
                finally:
                    self.pending.task_done()
        finally:
            if fd is not None:
                try:
                    os.fsync(fd)
                except OSError as exc:
                    self._warn('History flush failed: ' + str(exc)[:180])
                finally:
                    os.close(fd)

    def close(self):
        self.closed = True
        self.worker.join(timeout=3)
