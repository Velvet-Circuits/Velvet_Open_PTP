# SPDX-License-Identifier: MIT
"""Root-owned password verifier and in-memory administrative sessions."""
import collections
import hashlib
import hmac
import json
import os
import pathlib
import re
import secrets
import stat
import tempfile
import time

# OWASP scrypt parameters: 32 MiB memory, three passes, no extra dependency.
PARAMS = dict(n=2**15, r=8, p=3, maxmem=64*1024*1024, dklen=32)
SESSION_IDLE = 30*60
SESSION_MAX = 12*60*60
MAX_SESSIONS = 32


def password_bytes(password, new=False):
    if not isinstance(password, str):
        raise ValueError("Invalid password.")
    try:
        value = password.encode('utf-8')
    except UnicodeError:
        raise ValueError("Invalid password.") from None
    if not 1 <= len(password) <= 128 or len(value) > 512:
        raise ValueError("Password must contain 12–128 characters." if new else "Invalid password.")
    if new and len(password) < 12:
        raise ValueError("Password must contain 12–128 characters.")
    return value


def new_record(password):
    value = password_bytes(password, new=True)
    salt = secrets.token_bytes(32)
    verifier = hashlib.scrypt(value, salt=salt, **PARAMS)
    return {'version': 1, 'algorithm': 'scrypt', 'salt': salt.hex(), 'hash': verifier.hex()}


def load_record(path):
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    except FileNotFoundError:
        return None
    with os.fdopen(fd, 'rb') as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or (os.name == 'posix' and
                (info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600)):
            raise RuntimeError("Invalid password file; reset it locally as administrator.")
        try:
            record = json.loads(file.read(4097))
        except (ValueError, UnicodeError):
            raise RuntimeError("Invalid password file; reset it locally as administrator.") from None
    if (type(record) is not dict or set(record) != {'version','algorithm','salt','hash'} or
            type(record['version']) is not int or record['version'] != 1 or record['algorithm'] != 'scrypt' or
            any(not isinstance(record[k], str) or not re.fullmatch(r'[0-9a-f]{64}', record[k])
                for k in ('salt','hash'))):
        raise RuntimeError("Invalid password file; reset it locally as administrator.")
    return record


def write_record(path, password, replace=False):
    """Atomic first setup (no overwrite) or explicit privileged reset."""
    record = new_record(password)
    fd, temporary = tempfile.mkstemp(prefix='.velvet-password-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as file:
            if os.name == 'posix':
                os.fchmod(file.fileno(), 0o600)
            json.dump(record, file, separators=(',', ':'))
            file.write('\n')
            file.flush()
            os.fsync(file.fileno())
        if replace:
            os.replace(temporary, path)
        elif os.name == 'nt':
            # Windows rename fails rather than overwriting an existing destination.
            # This branch supports the local cross-platform test suite.
            os.rename(temporary, path)
        else:
            # Linking a complete file is atomic and refuses a concurrent setup/reset.
            os.link(temporary, path)
        if os.name == 'posix':
            dirfd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(dirfd)
            finally:
                os.close(dirfd)
    finally:
        pathlib.Path(temporary).unlink(missing_ok=True)
    return record


def verify(record, password):
    try:
        value = password_bytes(password)
    except ValueError:
        return False
    computed = hashlib.scrypt(value, salt=bytes.fromhex(record['salt']), **PARAMS)
    return hmac.compare_digest(computed, bytes.fromhex(record['hash']))


class PasswordAuth:
    def __init__(self, path, clock=time.monotonic):
        self.path, self.clock = path, clock
        self.sessions = {}
        self.failures = collections.deque()
        self.generation = None

    @staticmethod
    def key(session):
        if not isinstance(session, str) or not re.fullmatch(r'[0-9a-f]{64}', session):
            return None
        return hashlib.sha256(session.encode('ascii')).digest()

    def prune(self, record, now):
        for key, (generation, created, last) in list(self.sessions.items()):
            if (not record or generation != record['salt'] or now-created >= SESSION_MAX or
                    now-last >= SESSION_IDLE):
                del self.sessions[key]

    def authenticated(self, session, record, now):
        self.prune(record, now)
        key = self.key(session)
        if key not in self.sessions:
            return False
        generation, created, _ = self.sessions[key]
        self.sessions[key] = (generation, created, now)
        return True

    def issue(self, record, old_session, now):
        self.prune(record, now)
        self.sessions.pop(self.key(old_session), None)
        while len(self.sessions) >= MAX_SESSIONS:
            del self.sessions[next(iter(self.sessions))]
        session = secrets.token_hex(32)
        self.sessions[self.key(session)] = (record['salt'], now, now)
        return session

    def handle(self, session, action, data, operation):
        """Every privileged call reaches this check, including direct Unix socket calls."""
        record = load_record(self.path)
        now = self.clock()
        generation = record['salt'] if record else None
        if generation != self.generation:
            self.failures.clear()
            self.generation = generation
        if action == 'logout' and data == {}:
            self.sessions.pop(self.key(session), None)
            return 200, {'authenticated': False}
        if action == 'info' and data == {}:
            return 200, {'configured': record is not None, 'authenticated': self.authenticated(session, record, now)}
        if action == 'setup':
            if record is not None:
                return 409, {'error': 'Password already configured. Sign in.'}
            if type(data) is not dict or set(data) != {'password','confirmation'}:
                return 400, {'error': 'Password and confirmation required.'}
            if data['password'] != data['confirmation']:
                return 400, {'error': 'Passwords do not match.'}
            try:
                record = write_record(self.path, data['password'])
            except FileExistsError:
                return 409, {'error': 'Password already configured. Sign in.'}
            return 200, {'session': self.issue(record, session, self.clock())}
        if action == 'login':
            if record is None:
                return 409, {'error': 'Set an administration password first.'}
            if type(data) is not dict or set(data) != {'password'}:
                return 400, {'error': 'Password required.'}
            while self.failures and now-self.failures[0] >= 60:
                self.failures.popleft()
            if len(self.failures) >= 5:
                return 429, {'error': 'Too many unsuccessful attempts. Wait one minute and retry.'}
            if not verify(record, data['password']):
                self.failures.append(now)
                return 401, {'error': 'Invalid administration password.'}
            self.failures.clear()
            return 200, {'session': self.issue(record, session, self.clock())}
        if action not in ('status','apply','service'):
            return 400, {'error': 'Unknown management operation.'}
        if not self.authenticated(session, record, now):
            return 401, {'error': 'Management session expired or locked.'}
        return 200, operation(action, data)
