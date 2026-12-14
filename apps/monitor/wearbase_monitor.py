"""WearBase localhost probes and durable incident reporting. Python 3.9+, Linux."""
import fcntl
import http.client
import json
import logging
import os
import re
import secrets
import shutil
import signal
import socket
import sqlite3
import stat
import struct
import subprocess
import threading
import time
from contextlib import closing, contextmanager
from pathlib import Path

LABELS = {
    "server.crash": "服务异常退出",
    "server.down": "服务不可用",
    "server.restart": "服务已重启",
    "server.recovered": "服务已恢复",
    "resource.cpu": "CPU 使用率超限",
    "resource.memory": "内存使用率超限",
    "resource.disk": "磁盘使用率超限",
    "resource.recovered": "资源使用率已恢复",
    "postgres.down": "PostgreSQL 本机协议探测失败",
    "postgres.recovered": "PostgreSQL 本机协议探测已恢复",
    "redis.down": "Redis 本机协议探测失败",
    "redis.recovered": "Redis 本机协议探测已恢复",
}
NETWORK_ERRORS = (OSError, http.client.HTTPException, ValueError, RecursionError)


def secret(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as reader:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_uid != os.geteuid():
            raise ValueError("unsafe credential file")
        value = reader.read(513)
        if len(value) > 512:
            raise ValueError("invalid credential length")
        return value.decode("ascii").rstrip("\r\n")


class LocalApi:
    def __init__(self, port, token, *, host=None):
        if host is not None and not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}", host):
            raise ValueError("invalid monitor host")
        # Only override Host for virtual-host routing. Never resolve or connect to it.
        self.headers = {"Host": host} if host else {}
        if not re.fullmatch(r"[!-~]{32,256}", token):
            raise ValueError("invalid monitor credential")
        self.port = port
        self.token = token

    def connection(self):
        return http.client.HTTPConnection("127.0.0.1", self.port, timeout=2)

    def healthy(self):
        try:
            with closing(self.connection()) as conn:
                conn.request("GET", "/health", headers=self.headers)
                response = conn.getresponse()
                return response.status == 200 and response.read(3) == b"ok"
        except NETWORK_ERRORS:
            return False

    def version(self):
        try:
            with closing(self.connection()) as conn:
                conn.request("GET", "/api/version", headers=self.headers)
                response = conn.getresponse()
                if response.status == 200:
                    raw = response.read(257)
                    if re.fullmatch(rb"[A-Za-z0-9._+-]{1,256}", raw):
                        return raw.decode("ascii")
        except NETWORK_ERRORS:
            pass
        return "unknown"

    def ingest(self, body):
        with closing(self.connection()) as conn:
            conn.request("POST", "/api/v1/monitor/ingest", json.dumps(body).encode(),
                         {**self.headers, "Content-Type": "application/json",
                          "X-Monitor-Token": self.token})
            response = conn.getresponse()
            if response.status != 200:
                raise OSError("unexpected HTTP response")
            raw = response.read(4097)
            if len(raw) > 4096:
                raise OSError("oversize response")
            reply = json.loads(raw)
            if not isinstance(reply, dict) or reply.get("ok") is not True:
                raise OSError("missing receipt")


class Store:
    """Durable FIFO for the loopback ingest endpoint. Ignore all legacy notification lanes."""
    def __init__(self, path):
        self.path = path
        with self.transaction() as db:
            db.execute("CREATE TABLE IF NOT EXISTS state (name TEXT PRIMARY KEY, down INTEGER, instance TEXT)")
            db.execute("CREATE TABLE IF NOT EXISTS deployment (id INTEGER PRIMARY KEY, version TEXT)")
            db.execute("""CREATE TABLE IF NOT EXISTS queue (
                seq INTEGER PRIMARY KEY, lane TEXT, body TEXT, due INTEGER DEFAULT 0,
                failures INTEGER DEFAULT 0)""")
            db.execute("CREATE INDEX IF NOT EXISTS lane_order ON queue(lane, seq)")

    @contextmanager
    def transaction(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            yield db

    def observe(self, name, down, unit=None, version=None):
        observed_at = int(time.time())
        with self.transaction() as db:
            old = db.execute("SELECT down,instance FROM state WHERE name=?", (name,)).fetchone()
            instance = json.dumps(unit[2:]) if unit else (old[1] if old else None)
            cached = db.execute("SELECT version FROM deployment WHERE id=1").fetchone()
            if name == "server" and down and unit and old and old[1] != instance:
                # An unseen restart may have replaced the last known deployment.
                version = "unknown"
            if version is None:
                version = cached[0] if cached else "unknown"
            elif cached != (version,):
                db.execute("INSERT OR REPLACE INTO deployment VALUES(1,?)", (version,))
            if old == (down, instance):
                return
            db.execute("INSERT OR REPLACE INTO state VALUES(?,?,?)", (name, down, instance))
            resource = name in ("cpu", "memory", "disk")
            if down and not (old and old[0]):
                category = "resource." + name if resource else name + ".down"
                if name == "server" and unit and (unit[0] == "failed" or unit[1] != "success"):
                    category = "server.crash"
            elif not down and old and old[0]:
                category = "resource.recovered" if resource else name + ".recovered"
            elif not down and unit and old and old[1] and instance != old[1]:
                category = "server.restart"
            else:
                return
            summary = LABELS[category]
            if category == "resource.recovered":
                summary += f" ({name})"
            summary += time.strftime(" %Y-%m-%d %H:%M:%S UTC", time.gmtime(observed_at))
            event_id = secrets.token_hex(16)
            body = {"event_id": event_id, "category": category, "summary": summary,
                    "observed_at": observed_at, "version": version}
            db.execute("INSERT INTO queue(lane,body) VALUES('ingest',?)", (json.dumps(body),))

    def attempt(self, handler, now):
        # Keep network I/O outside transactions so sampling continues during outages.
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute("""SELECT seq,body,due,failures FROM queue
                                WHERE lane='ingest' ORDER BY seq LIMIT 1""").fetchone()
        if not row or row[2] > now:
            return False
        seq, raw, _, failures = row
        body = json.loads(raw)
        try:
            handler(body)
        except NETWORK_ERRORS:
            delay = min(300, 2 ** min(9, failures + 1))
            with self.transaction() as db:
                db.execute("UPDATE queue SET due=?,failures=failures+1 WHERE seq=?", (now + delay, seq))
            logging.warning("Ingest failed, retry in %ds", delay)
            return False
        with self.transaction() as db:
            db.execute("DELETE FROM queue WHERE seq=?", (seq,))
        return True


class Monitor:
    def __init__(self, store, api):
        self.store = store
        self.api = api

    def check_server(self, unit):
        down = not self.api.healthy() or bool(unit and unit[0] != "active")
        self.store.observe("server", down, unit, None if down else self.api.version())

    def deliver(self, now):
        for _ in range(16):
            if not self.store.attempt(self.api.ingest, now):
                break


def unit_status(name):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.@-]*\.service", name):
        raise ValueError("invalid systemd unit")
    out = subprocess.run(
        ["/usr/bin/systemctl", "show", "--property=ActiveState,Result,NRestarts,InvocationID", name],
        env={"LC_ALL": "C"}, text=True, timeout=2, check=True,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    fields = dict(line.split("=", 1) for line in out.stdout.splitlines())
    return fields["ActiveState"], fields["Result"], int(fields["NRestarts"]), fields.get("InvocationID", "")


def resources(proc, disk, previous):
    with (proc / "stat").open() as data:
        cpu = [int(x) for x in data.readline().split()[1:9]]
    sample = sum(cpu), cpu[3] + cpu[4]
    memory = {k: int(v.split()[0]) for k, v in
              (line.split(":", 1) for line in (proc / "meminfo").read_text().splitlines())}
    usage = shutil.disk_usage(disk)
    result = {"memory": 100 - 100 * memory["MemAvailable"] / memory["MemTotal"],
              "disk": 100 * usage.used / usage.total}
    if previous and sample[0] > previous[0]:
        result["cpu"] = 100 - 100 * (sample[1] - previous[1]) / (sample[0] - previous[0])
    return result, sample


def probe_dependency(kind, port):
    """Check the unauthenticated protocol only. Application probes have separate events."""
    deadline = time.monotonic() + 2
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=2) as conn:
            if kind == "postgres":
                conn.sendall(struct.pack("!II", 8, 80877103))  # SSLRequest, no credentials
                return conn.recv(2) in (b"S", b"N")
            if kind == "redis":
                conn.sendall(b"*1\r\n$4\r\nPING\r\n")
                reply = b""
                while len(reply) < 512:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    conn.settimeout(remaining)
                    part = conn.recv(512 - len(reply))
                    if not part:
                        break
                    reply += part
                    if b"\n" in reply:
                        return (reply == b"+PONG\r\n"
                                or re.fullmatch(rb"-NOAUTH [ -~]+\r\n", reply) is not None)
    except OSError:
        pass
    return False


def setting(name, default, minimum, maximum):
    value = int(os.environ.get("WEARBASE_MONITOR_" + name, default))
    if not minimum <= value <= maximum:
        raise ValueError("invalid monitor setting")
    return value


class Sampler:
    def __init__(self, monitor):
        self.monitor = monitor
        self.unit = os.environ.get("WEARBASE_MONITOR_UNIT", "")
        self.disk = Path(os.environ.get("WEARBASE_MONITOR_DISK_PATH", "/"))
        self.limits = {k: setting(k.upper() + "_PERCENT", 90, 1, 100)
                       for k in ("cpu", "memory", "disk")}
        self.ports = {k: setting(k.upper() + "_PORT", 0, 0, 65535)
                      for k in ("postgres", "redis")}
        self.previous = None
        self.required = setting("DEPENDENCY_SAMPLES", 1, 1, 10)
        self.samples = {}

    def sample_dependencies(self):
        for kind, port in self.ports.items():
            if not port:
                continue
            down = not probe_dependency(kind, port)
            previous, count = self.samples.get(kind, (None, 0))
            count = min(self.required, count + 1) if previous == down else 1
            self.samples[kind] = down, count
            if count == self.required:
                self.monitor.store.observe(kind, down)

    def sample(self):
        unit = None
        if self.unit:
            try:
                unit = unit_status(self.unit)
            except (OSError, subprocess.SubprocessError, KeyError):
                logging.warning("Cannot read systemd status")
        self.monitor.check_server(unit)
        self.sample_dependencies()
        try:
            usage, self.previous = resources(Path("/proc"), self.disk, self.previous)
        except (OSError, ValueError, KeyError, IndexError, ZeroDivisionError):
            logging.warning("Cannot sample resource usage")
            return
        for name, value in usage.items():
            self.monitor.store.observe(name, value >= self.limits[name])


def serve(monitor):
    sampler = Sampler(monitor)
    interval = setting("INTERVAL", 10, 1, 3600)
    stopped = threading.Event()
    failed = threading.Event()
    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, lambda *_: stopped.set())

    def worker(action, seconds):
        try:
            while not stopped.is_set():
                action()
                stopped.wait(seconds)
        except Exception:
            # Never log raw exceptions. Restart with the durable queue intact.
            failed.set()
            stopped.set()

    jobs = [(sampler.sample, interval), (lambda: monitor.deliver(int(time.time())), 1)]
    threads = [threading.Thread(target=worker, args=job, daemon=True) for job in jobs]
    for thread in threads:
        thread.start()
    stopped.wait()
    for thread in threads:
        thread.join(timeout=6)
    if failed.is_set():
        raise RuntimeError("monitor worker failed")


def main():
    os.umask(0o077)
    credentials = Path(os.environ["CREDENTIALS_DIRECTORY"])
    state_dir = Path(os.environ["STATE_DIRECTORY"])
    info = state_dir.stat()
    if info.st_mode & 0o077 or info.st_uid != os.geteuid():
        raise ValueError("unsafe state directory")
    api = LocalApi(setting("PORT", 8080, 1, 65535), secret(credentials / "monitor-token"),
                   host=os.environ.get("WEARBASE_MONITOR_HOST"))
    with (state_dir / "monitor.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        serve(Monitor(Store(state_dir / "queue.db"), api))


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    try:
        main()
    except Exception:
        logging.error("Monitor stopped. Check settings, credentials, state storage and running instances.")
        raise SystemExit(1) from None
