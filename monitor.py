#!/usr/bin/env python3
"""Netter, a local network accounting and dashboard server."""

import argparse
from collections import defaultdict, deque
from datetime import datetime
import fcntl
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import signal
from socketserver import TCPServer
import sqlite3
import subprocess
import sys
import threading
import time
from urllib.parse import parse_qs, urlsplit

import analytics_store
from analytics import Analytics, analytics_csv
from analytics_time import validate_settings


ROOT = Path(__file__).resolve().parent
BPF_INSTALL_ROOT = Path("/usr/local/libexec/netter")
RANGES = {"live": (300, 5), "1h": (3600, 60), "24h": (86400, 1800),
          "7d": (604800, 10800), "30d": (2592000, 43200)}
ASSETS = {"/": ("index.html", "text/html"), "/style.css": ("style.css", "text/css"),
          "/app.js": ("app.js", "text/javascript"), "/netter.png": ("netter.png", "image/png")}
for filename, mime in (("analytics.css", "text/css"), ("analytics.js", "text/javascript"),
                       ("analytics-charts.js", "text/javascript"), ("analytics-tabs.js", "text/javascript")):
    ASSETS[f"/{filename}"] = (filename, mime)
TCP_FIELD = re.compile(r"(?:^|\s)(sk|bytes_received|bytes_acked|bytes_sent|bytes_retrans):([\da-f]+)")
SOCKET_OWNER = re.compile(r'"([^"]*)",pid=(\d+),fd=\d+')
PROXY_EXECUTABLES = frozenset({"v2ray", "v2ray-core", "xray", "xray-core"})


def read_interfaces():
    interfaces = {}
    with open("/proc/net/dev", encoding="ascii") as source:
        for row in source:
            name, colon, counters = row.rpartition(":")
            name = name.strip()
            if not colon or name == "lo":
                continue
            fields = counters.split()
            if len(fields) >= 16:
                interfaces[name] = (int(fields[0]), int(fields[8]))
    return interfaces


def active_uplinks(available):
    ipv4 = []
    ipv6 = []
    try:
        with open("/proc/net/route", encoding="ascii") as source:
            next(source, None)
            for row in source:
                name, dest, _, flags, _, _, metric, mask, *_ = row.split()
                if name in available and dest == mask == "00000000" and int(flags, 16) & 1:
                    ipv4.append((int(metric), name))
    except OSError:
        pass
    try:
        with open("/proc/net/ipv6_route", encoding="ascii") as source:
            for row in source:
                dest, dest_len, _, source_len, _, metric, _, _, flags, name = row.split()
                if (name in available and dest == "0" * 32 and dest_len == source_len == "00"
                        and int(flags, 16) & 1 and not int(flags, 16) & 0x200):
                    ipv6.append((int(metric, 16), name))
    except OSError:
        pass
    routed = {min(routes)[1] for routes in (ipv4, ipv6) if routes}
    if routed:
        physical = {name for name in routed if (Path("/sys/class/net") / name / "device").exists()}
        return physical or routed

    connected = set()
    for name in available:
        interface = Path("/sys/class/net") / name
        try:
            if (interface / "device").exists() and (interface / "carrier").read_text().strip() == "1":
                connected.add(name)
        except OSError:
            continue
    return connected


class AppProbe:
    method = "none"

    def __init__(self):
        self.status = "System-only mode"
        self.active = False
        self.counters = {}
        self.frame = None
        self.lock = threading.Lock()

    def snapshot(self):
        with self.lock:
            return self.counters, self.active, self.status

    def sample(self):
        with self.lock:
            return self.frame, self.counters if self.active else None

    def proxy_listeners(self):
        return ()

    def close(self):
        pass


def socket_endpoint(endpoint):
    host, _, port = endpoint.rpartition(":")
    host = host.strip("[]").split("%", 1)[0]
    if host == "*":
        return None, int(port)
    address = ipaddress.ip_address(host)
    return getattr(address, "ipv4_mapped", None) or address, int(port)


def is_proxy(name):
    return bool(name and name.lower().removesuffix(" (deleted)") in PROXY_EXECUTABLES)


def socket_owner(info, labels):
    owners = SOCKET_OWNER.findall(info.partition("users:")[2].partition("))")[0])
    for command, pid in sorted(owners, key=lambda owner: int(owner[1])):
        if pid not in labels:
            try:
                filename = Path(os.readlink(f"/proc/{pid}/exe")).name
                labels[pid] = os.fsencode(filename).decode("utf-8", "replace")
            except OSError:
                labels[pid] = None
        name = labels[pid]
        if is_proxy(command) and not is_proxy(name):
            return command
        if name:
            return name
    return None


def proxy_endpoint(endpoint, listeners, ports):
    address, port = endpoint
    if address.is_loopback and port in ports:
        return True
    return any(port == bound_port and (
        bind is None or bind == address or
        (bind.is_unspecified and (bind.version == address.version or dual_stack))
    ) for bind, bound_port, dual_stack in listeners)


def tcp_snapshot(output, proxy_ports=(), proxy_only=False):
    connections = []
    listeners = set()
    visible_ports = set()
    labels = {}
    for line in output.splitlines():
        try:
            state, local, peer, info = line.split(maxsplit=3)
            source = socket_endpoint(local)
            if state == "LISTEN":
                bind, port = source
                if is_proxy(socket_owner(info, labels)):
                    listeners.add((*source, "v6only:0" in info))
                elif port in proxy_ports and (bind is None or bind.is_loopback or bind.is_unspecified):
                    visible_ports.add(port)
                continue
            destination = socket_endpoint(peer)
        except ValueError:
            continue
        if source[0] is None or destination[0] is None:
            continue
        fields = dict(TCP_FIELD.findall(info))
        key = fields.get("sk")
        if not key:
            continue
        connections.append((key, source, destination, socket_owner(info, labels), fields))

    sockets = {}
    for key, source, destination, name, fields in connections:
        local = source[0].is_loopback or destination[0].is_loopback or source[0] == destination[0]
        if local:
            # Count the client half of a local connection to the proxy. The
            # accepted proxy socket has the listening port on its source side.
            if is_proxy(name) or not proxy_endpoint(destination, listeners, proxy_ports):
                continue
            if proxy_endpoint(source, listeners, proxy_ports):
                continue
            if destination[0].is_loopback and destination[1] in proxy_ports:
                visible_ports.add(destination[1])
        elif proxy_only:
            continue
        rx = int(fields.get("bytes_received", 0))
        if "bytes_sent" in fields:
            tx = max(0, int(fields["bytes_sent"]) - int(fields.get("bytes_retrans", 0)))
        else:
            tx = max(0, int(fields.get("bytes_acked", 0)) - 1)
        sockets[key] = (name, rx, tx)
    endpoints = {f"[{bind}]:{port}" if bind and bind.version == 6 else f"{bind or '*'}:{port}"
                 for bind, port, _ in listeners}
    endpoints.update(f"loopback:{port}" for port in visible_ports
                     if not any(bound_port == port for _, bound_port, _ in listeners))
    return sockets, tuple(sorted(endpoints))


class TcpProbe(AppProbe):
    method = "tcp"

    def __init__(self, proxy_ports=(), proxy_only=False):
        super().__init__()
        self.thread = None
        self.stop = threading.Event()
        self.proxy_ports = set(proxy_ports)
        self.proxy_only = proxy_only
        self.listeners = ()

    def launch(self, seconds):
        if not shutil.which("ss"):
            self.status = "Install iproute2 for TCP application tracking"
            return
        self.status = "Waiting for the first TCP socket sample"
        self.thread = threading.Thread(target=self.run, args=(max(4, seconds),),
                                       name="netter-tcp-probe", daemon=True)
        self.thread.start()

    def run(self, interval):
        command = ["ss", "-aHOntiepQ"]
        environment = {**os.environ, "LC_ALL": "C"}
        previous = None
        while not self.stop.is_set():
            try:
                result = subprocess.run(command, capture_output=True, text=True, errors="replace",
                                        env=environment, timeout=3, check=True)
                if result.stderr and not result.stdout:
                    raise OSError(result.stderr.strip())
                sockets, listeners = tcp_snapshot(result.stdout, self.proxy_ports, self.proxy_only)
                with self.lock:
                    totals = dict(self.counters)
                    if previous is not None:
                        for key, (name, rx, tx) in sockets.items():
                            if not name:
                                continue
                            _, old_rx, old_tx = previous.get(key, (None, 0, 0))
                            _, total_rx, total_tx = totals.get(name, (name, 0, 0))
                            if rx > old_rx or tx > old_tx:
                                totals[name] = (name, total_rx + max(0, rx - old_rx),
                                                total_tx + max(0, tx - old_tx))
                    self.counters = totals
                    self.frame = (time.time(), time.monotonic())
                    self.listeners = listeners
                    self.active = True
                    self.status = f"Visible TCP sockets sampled every {interval} s"
                previous = sockets
            except (OSError, subprocess.SubprocessError):
                previous = None
                with self.lock:
                    self.active = False
                    self.status = "TCP socket counters unavailable"
            self.stop.wait(interval)

    def proxy_listeners(self):
        with self.lock:
            return self.listeners

    def close(self):
        self.stop.set()
        if self.thread:
            self.thread.join()


class BpfProbe(AppProbe):
    method = "ebpf"

    def __init__(self, proxy_ports=()):
        super().__init__()
        self.process = None
        self.proxy_tcp = TcpProbe(proxy_ports, proxy_only=True)

    def launch(self, seconds):
        self.proxy_tcp.launch(seconds)
        if not Path("/sys/kernel/btf/vmlinux").is_file():
            self.status = "Kernel BTF is unavailable"
            return
        installed = ROOT == BPF_INSTALL_ROOT
        helper_dir = ROOT if installed else ROOT / "build"
        sudo = "/usr/bin/sudo" if installed else shutil.which("sudo")
        try:
            if not installed:
                if not sudo or not shutil.which("make"):
                    self.status = "make and sudo are required"
                    return
                subprocess.run(["make", "-s"], cwd=ROOT, check=True)
                cached = subprocess.run([sudo, "-n", "-v"], stderr=subprocess.DEVNULL)
                if cached.returncode and (not sys.stdin.isatty() or subprocess.run([sudo, "-v"]).returncode):
                    self.status = "Application tracking requires sudo"
                    return
            command = [sudo, "-n", "--", str(helper_dir / "netpulse-probe"),
                       str(helper_dir / "usage.bpf.o"), str(seconds)]
            self.process = subprocess.Popen(command, stdout=subprocess.PIPE, text=True,
                                            encoding="ascii", errors="replace")
        except subprocess.CalledProcessError:
            self.status = "The eBPF helper did not build"
            return
        except OSError as error:
            self.status = str(error)
            return
        self.status = "Starting eBPF helper"
        threading.Thread(target=self.read, name="netter-app-probe", daemon=True).start()

    def read(self):
        counters = {}
        with self.process.stdout as output:
            for line in output:
                line = line.rstrip("\n")
                if line == "READY":
                    with self.lock:
                        self.active = True
                        self.status = "eBPF accounting active"
                elif line == "SAMPLE":
                    counters = {}
                elif line == "END":
                    with self.lock:
                        self.counters = counters
                        self.frame = (time.time(), time.monotonic())
                else:
                    try:
                        key, rx, tx, name = line.split("\t")
                        label = bytes.fromhex(name).decode("utf-8", "replace")
                        counters[key] = (label, int(rx), int(tx))
                    except ValueError:
                        continue
        with self.lock:
            self.active = False
            self.status = "eBPF helper stopped. Check the process logs."

    def close(self):
        self.proxy_tcp.close()
        if self.process and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()

    def snapshot(self):
        counters, active, status = super().snapshot()
        proxy, _, _ = self.proxy_tcp.snapshot()
        return {**counters, **{("proxy", name): value for name, value in proxy.items()}}, active, status

    def proxy_listeners(self):
        return self.proxy_tcp.proxy_listeners()


class Monitor:
    def __init__(self, state, seconds, wanted, probe):
        state.parent.mkdir(parents=True, exist_ok=True)
        self.state_lock = state.with_name(state.name + ".lock").open("a")
        try:
            fcntl.flock(self.state_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.db = sqlite3.connect(state, check_same_thread=False)
        except BlockingIOError as error:
            self.state_lock.close()
            raise OSError(f"another Netter instance is using {state}") from error
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS traffic (
                minute INTEGER PRIMARY KEY,
                rx INTEGER NOT NULL, tx INTEGER NOT NULL, seconds REAL NOT NULL,
                peak_rx REAL NOT NULL, peak_tx REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS applications (
                minute INTEGER NOT NULL, name TEXT NOT NULL,
                rx INTEGER NOT NULL, tx INTEGER NOT NULL, PRIMARY KEY (minute, name)
            ) WITHOUT ROWID;
        """)
        analytics_store.init(self.db)
        self.analytics = Analytics(state)
        self.seconds = seconds
        self.wanted = set(wanted)
        self.probe = probe
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self.started = int(time.time())
        self.updated = None
        self.uplinks = set()
        self.available = set()
        self.speed = (0, 0)
        self.issue = None
        self.events = deque(maxlen=5)
        self.recent = deque(maxlen=305)
        self.hourly_cache = (None, [])
        self.sample_thread = threading.Thread(target=self.run, name="netter-sampler")
        self.sample_thread.start()

    def run(self):
        previous = {}
        previous_uplinks = set()
        previous_apps = {}
        previous_frame = None
        previous_frame_apps = {}
        last_flush = time.monotonic()
        last_cleanup = -float("inf")
        before = last_flush
        previous_stamp = time.time()
        last_stamp = previous_stamp
        while not self.stop.is_set():
            current = time.monotonic()
            stamp = time.time()
            now = int(stamp)
            span = current - before
            before = current
            minute = now // 60 * 60
            app_counters, _, _ = self.probe.snapshot()
            app_delta = defaultdict(lambda: [0, 0])
            for key, (name, rx, tx) in app_counters.items():
                _, old_rx, old_tx = previous_apps.get(key, (name, 0, 0))
                if rx > old_rx or tx > old_tx:
                    counts = app_delta[name]
                    counts[0] += max(rx - old_rx, 0)
                    counts[1] += max(tx - old_tx, 0)
            previous_apps = app_counters
            frame, frame_apps = self.probe.sample()
            app_frame = None
            if frame_apps is None:
                previous_frame = None
                previous_frame_apps = {}
            elif frame and frame != previous_frame:
                if previous_frame:
                    elapsed = frame[1] - previous_frame[1]
                    if 0 < elapsed <= max(4, self.seconds) * 2 + 1 and frame[0] > previous_frame[0]:
                        measurements = defaultdict(lambda: [0, 0])
                        for key, (name, app_rx, app_tx) in frame_apps.items():
                            _, old_rx, old_tx = previous_frame_apps.get(key, (name, 0, 0))
                            change = analytics_store.delta((app_rx, app_tx), (old_rx, old_tx))
                            if change and any(change) and not is_proxy(name):
                                counts = measurements[name]
                                counts[0] += change[0]
                                counts[1] += change[1]
                        app_frame = frame[0], elapsed, measurements
                previous_frame, previous_frame_apps = frame, frame_apps
            try:
                counters = read_interfaces()
                uplinks = self.wanted & counters.keys() if self.wanted else active_uplinks(counters)
                issue = None
            except (OSError, ValueError) as error:
                counters, uplinks, issue = {}, set(), str(error)
            interfaces = {}
            if (0 < span <= self.seconds * 2 + 1 and stamp > last_stamp and
                    abs(stamp - previous_stamp - span) < 2):
                for name in uplinks & previous_uplinks:
                    change = analytics_store.delta(counters[name], previous[name])
                    if change is not None:
                        interfaces[name] = change
            previous, previous_uplinks = counters, uplinks
            previous_stamp, last_stamp = stamp, max(last_stamp, stamp)
            rx = sum(counts[0] for counts in interfaces.values())
            tx = sum(counts[1] for counts in interfaces.values())
            speed = (rx / span, tx / span) if interfaces else (0, 0)

            with self.lock:
                if self.updated is None or uplinks != self.uplinks:
                    self.events.appendleft([now, sorted(uplinks)])
                self.uplinks, self.available, self.issue = uplinks, set(counters), issue
                self.updated, self.speed = now, speed
                measured = analytics_store.record(self.db, stamp, span, interfaces,
                                                   (rx, tx) if interfaces else None, app_frame)
                if measured or app_delta:
                    self.recent.append((now, rx if measured else 0, tx if measured else 0,
                                        span if measured else 0, speed, app_delta))
                if measured:
                    self.db.execute("""
                        INSERT INTO traffic VALUES (?, ?, ?, ?, ?, ?)
                        ON CONFLICT(minute) DO UPDATE SET
                            rx = traffic.rx + excluded.rx, tx = traffic.tx + excluded.tx,
                            seconds = traffic.seconds + excluded.seconds,
                            peak_rx = MAX(traffic.peak_rx, excluded.peak_rx),
                            peak_tx = MAX(traffic.peak_tx, excluded.peak_tx)
                    """, (minute, rx, tx, span, *speed))
                if app_delta:
                    self.db.executemany("""
                        INSERT INTO applications VALUES (?, ?, ?, ?)
                        ON CONFLICT(minute, name) DO UPDATE SET
                            rx = applications.rx + excluded.rx, tx = applications.tx + excluded.tx
                    """, ((minute, name, *counts) for name, counts in app_delta.items()))
                if current - last_cleanup >= 3600:
                    keep_since = minute - analytics_store.RAW_DAYS * 86400
                    self.db.execute("DELETE FROM analytics_samples WHERE stamp < ?", (keep_since,))
                    last_cleanup = current
                if current - last_flush >= 10:
                    self.db.commit()
                    last_flush = current
            self.stop.wait(max(0, self.seconds - (time.monotonic() - current)))

    def dashboard(self, period):
        duration, bucket = RANGES[period]
        now = int(time.time())
        end = now // bucket * bucket
        start = end + bucket - duration
        bins = {}
        with self.lock:
            if period == "live":
                apps = defaultdict(lambda: [0, 0])
                for timestamp, rx, tx, span, (peak_rx, peak_tx), deltas in self.recent:
                    stamp = timestamp // bucket * bucket
                    if not start <= stamp <= end:
                        continue
                    if span:
                        totals = bins.setdefault(stamp, [0, 0, 0, 0, 0])
                        totals[0] += rx
                        totals[1] += tx
                        totals[2] += span
                        totals[3] = max(totals[3], peak_rx)
                        totals[4] = max(totals[4], peak_tx)
                    for name, (app_rx, app_tx) in deltas.items():
                        apps[name][0] += app_rx
                        apps[name][1] += app_tx
                application_rows = [(name, *counts) for name, counts in apps.items()]
            else:
                rows = self.db.execute("""
                    SELECT minute / ? * ?, SUM(rx), SUM(tx), SUM(seconds), MAX(peak_rx), MAX(peak_tx)
                    FROM traffic WHERE minute BETWEEN ? AND ? GROUP BY 1
                """, (bucket, bucket, start, now))
                bins = {row[0]: row[1:] for row in rows}
                application_rows = list(self.db.execute("""
                    SELECT name, SUM(rx), SUM(tx) FROM applications
                    WHERE minute BETWEEN ? AND ? GROUP BY name
                """, (start, now)))
            minute = now // 60
            if self.hourly_cache[0] != minute:
                hour_offset = int(datetime.now().astimezone().utcoffset().total_seconds()) % 3600
                hour_start = (now + hour_offset) // 3600 * 3600 - hour_offset - 7 * 86400
                hours = list(self.db.execute("""
                    SELECT (minute + ?) / 3600 * 3600 - ?, SUM(rx + tx)
                    FROM traffic WHERE minute BETWEEN ? AND ? GROUP BY 1
                """, (hour_offset, hour_offset, hour_start, now)))
                self.hourly_cache = minute, hours
            apps, proxy_relays = [], []
            for row in sorted(application_rows, key=lambda row: (-(row[1] + row[2]), row[0])):
                (proxy_relays if is_proxy(row[0]) else apps).append(row)
            result = {
                "start": start, "end": end, "bucket": bucket,
                "series": [[stamp, *bins[stamp][:3]] if stamp in bins else [stamp, None, None, 0]
                           for stamp in range(start, end + bucket, bucket)],
                "rx": sum(row[0] for row in bins.values()),
                "tx": sum(row[1] for row in bins.values()),
                "peakRx": max((row[3] for row in bins.values()), default=0),
                "peakTx": max((row[4] for row in bins.values()), default=0),
                "apps": apps, "proxyRelays": proxy_relays,
                "hours": self.hourly_cache[1],
                "interfaces": sorted(self.uplinks), "available": sorted(self.available),
                "manual": bool(self.wanted), "events": list(self.events), "speed": self.speed,
                "started": self.started, "updated": self.updated, "sampleSeconds": self.seconds,
                "issue": self.issue,
            }
        _, result["appActive"], result["appStatus"] = self.probe.snapshot()
        result["appMethod"] = self.probe.method
        result["proxyListeners"] = self.probe.proxy_listeners()
        return result

    def close(self):
        self.stop.set()
        self.sample_thread.join()
        self.db.commit()
        self.db.close()
        self.state_lock.close()


class Handler(BaseHTTPRequestHandler):
    def allowed_host(self):
        host = self.headers.get("Host")
        port = self.server.server_port
        return host in {f"127.0.0.1:{port}", f"localhost:{port}"}

    def do_GET(self):
        if not self.allowed_host():
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        url = urlsplit(self.path)
        asset_path = "/netter.png" if url.path == "/favicon.ico" else url.path
        if asset_path in self.server.assets:
            body, content_type = self.server.assets[asset_path]
        elif url.path == "/api/usage":
            period = parse_qs(url.query).get("period", ["1h"])[0]
            if period not in RANGES:
                self.send_error(HTTPStatus.BAD_REQUEST, "Unknown period")
                return
            body = json.dumps(self.server.monitor.dashboard(period), ensure_ascii=True).encode()
            content_type = "application/json"
        elif url.path in {"/api/analytics", "/api/analytics/export", "/api/analytics/settings"}:
            try:
                analytics = self.server.monitor.analytics
                if url.path == "/api/analytics/settings":
                    self.json_response(analytics.settings())
                    return
                params = parse_qs(url.query, keep_blank_values=True, max_num_fields=16)
                if url.path.endswith("/export"):
                    body = analytics_csv(analytics.report(params, export=True)).encode()
                    content_type = "text/csv"
                else:
                    self.json_response(analytics.report(params))
                    return
            except ValueError as error:
                self.json_response({"error": str(error)}, HTTPStatus.BAD_REQUEST)
                return
            except sqlite3.Error:
                self.json_response({"error": "Analytics history is temporarily unavailable."},
                                   HTTPStatus.SERVICE_UNAVAILABLE)
                return
        else:
            self.send_error(HTTPStatus.NOT_FOUND)
            return

        self.respond(body, content_type)

    def do_PUT(self):
        if not self.allowed_host() or self.headers.get("Origin") not in (
                None, f"http://{self.headers.get('Host')}"):
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        if self.path != "/api/analytics/settings":
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        if self.headers.get_content_type() != "application/json":
            self.json_response({"error": "Send settings as application/json."},
                               HTTPStatus.UNSUPPORTED_MEDIA_TYPE)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 16384:
                raise ValueError("Settings must be between 1 and 16,384 bytes.")
            payload = json.loads(self.rfile.read(length))
            monitor = self.server.monitor
            with monitor.lock:
                value = validate_settings(payload, analytics_store.settings(monitor.db))
                analytics_store.save(monitor.db, value)
            monitor.analytics.invalidate()
            self.json_response(value)
        except ValueError as error:
            self.json_response({"error": str(error)}, HTTPStatus.BAD_REQUEST)
        except sqlite3.Error:
            self.json_response({"error": "Could not save analytics settings."}, HTTPStatus.SERVICE_UNAVAILABLE)

    def json_response(self, value, status=HTTPStatus.OK):
        self.respond(json.dumps(value, ensure_ascii=True, allow_nan=False).encode(),
                     "application/json", status)

    def respond(self, body, content_type, status=HTTPStatus.OK):
        self.send_response(status)
        if content_type == "text/csv":
            self.send_header("Content-Disposition", 'attachment; filename="netter-analytics.csv"')
        if content_type.startswith("text/") or content_type == "application/json":
            content_type += "; charset=utf-8"
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; style-src 'self' 'unsafe-inline'; "
                         "object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, _format, *_args):
        pass


class LocalServer(ThreadingHTTPServer):
    def server_bind(self):
        TCPServer.server_bind(self)
        # The dashboard listens on a numeric loopback address. No name lookup is needed.
        self.server_name, self.server_port = self.server_address

    def service_actions(self):
        probe = self.monitor.probe
        if ROOT == BPF_INSTALL_ROOT and isinstance(probe, BpfProbe):
            if probe.process is None:
                raise OSError(probe.snapshot()[2])
            status = probe.process.poll()
            if status is not None:
                raise OSError(f"The installed eBPF helper exited with status {status}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--system-only", action="store_true", help="skip application accounting")
    mode.add_argument("--ebpf", action="store_true", help="opt in to privileged TCP and UDP accounting")
    parser.add_argument("--interface", action="append", default=[], help="monitor this uplink (repeatable)")
    parser.add_argument("--proxy-port", type=int, action="append", default=[],
                        help="also count app connections to this local TCP proxy port (repeatable)")
    parser.add_argument("--sample-seconds", type=int, choices=range(1, 61), default=2, metavar="1-60")
    parser.add_argument("--port", type=int, default=8727, help="local dashboard port")
    default_state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
    parser.add_argument("--state", type=Path, default=default_state / "netpulse/usage.sqlite3",
                        help="SQLite history file")
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("--port must be between 0 and 65535")
    if any(not 1 <= port <= 65535 for port in args.proxy_port):
        parser.error("--proxy-port must be between 1 and 65535")
    if "lo" in args.interface:
        parser.error("the loopback device lo cannot be monitored")
    if os.geteuid() == 0:
        parser.error("run Netter as your normal user. It uses sudo for the eBPF helper only.")
    os.umask(0o077)

    def exit_cleanly(_signum, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, exit_cleanly)
    probe = AppProbe()
    if not args.system_only:
        probe = (BpfProbe if args.ebpf else TcpProbe)(args.proxy_port)
    monitor = None
    try:
        with LocalServer(("127.0.0.1", args.port), Handler) as server:
            server.assets = {path: ((ROOT / "web" / filename).read_bytes(), mime)
                             for path, (filename, mime) in ASSETS.items()}
            if not args.system_only:
                probe.launch(args.sample_seconds)
            monitor = Monitor(args.state, args.sample_seconds, args.interface, probe)
            server.monitor = monitor
            print(f"Netter is running at http://127.0.0.1:{server.server_port}", flush=True)
            print("Leave this terminal open to record usage. Press Ctrl+C to stop.", flush=True)
            server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        pass
    except (OSError, sqlite3.Error) as error:
        parser.exit(1, f"Netter: {error}\n")
    finally:
        if monitor:
            monitor.close()
        probe.close()


if __name__ == "__main__":
    main()
