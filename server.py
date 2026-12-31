#!/usr/bin/env python3
"""Serves the Monolog recorder and keeps recordings in ./LOGS/.

Run:  python3 server.py        (then open http://localhost:8080)
"""
import json
import os
import re
import subprocess
import sys
import threading
import time
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

ROOT = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(ROOT, "src", "web")
LOGS = os.path.join(ROOT, "LOGS")
PORT = int(os.environ.get("PORT", 8080))
HOSTS = {f"localhost:{PORT}", f"127.0.0.1:{PORT}"}

FINAL_NAME = re.compile(r"^[^/\\\x00-\x1f.][^/\\\x00-\x1f]{0,180}\.(mp4|webm)$")
PART_NAME = re.compile(r"^rec-[0-9]{10,16}\.(mp4|webm)\.part$")
RANGE = re.compile(r"^bytes=(\d*)-(\d*)$")

# The page touches its .part file every few seconds while recording or paused,
# so one that has been quiet this long belongs to a tab that is gone.
STALE_AFTER = 120


def free_path(name):
    stem, ext = os.path.splitext(name)
    dest, n = os.path.join(LOGS, name), 2
    while os.path.exists(dest):
        dest = os.path.join(LOGS, f"{stem} ({n}){ext}")
        n += 1
    return dest


def recover_parts():
    """Turn recordings left behind by a closed or crashed tab into normal logs."""
    os.makedirs(LOGS, exist_ok=True)  # in case the folder was thrown away in Finder
    for part in sorted(os.listdir(LOGS)):
        m = PART_NAME.match(part)
        if not m:
            continue
        src = os.path.join(LOGS, part)
        st = os.stat(src)
        if st.st_size == 0 or time.time() - st.st_mtime < STALE_AFTER:
            continue
        day = time.strftime("%Y-%m-%d", time.localtime(st.st_mtime))
        os.rename(src, free_path(f"Video Log {day} - Recovered.{m.group(1)}"))


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WEB, **kwargs)

    def translate_path(self, path):
        """The page comes from src/web and the videos from LOGS. Nothing else is served."""
        self.directory = WEB
        if path.startswith("/LOGS/"):
            self.directory, path = LOGS, path[len("/LOGS"):]
        return super().translate_path(path)

    def log_message(self, fmt, *args):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def send_json(self, code, payload):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def is_local(self):
        """These are private videos: only answer this page, not other websites."""
        origin = self.headers.get("Origin")
        return self.headers.get("Host") in HOSTS and (
            origin is None or urlparse(origin).netloc in HOSTS)

    def do_GET(self):
        if not self.is_local():
            return self.send_json(403, {"error": "local use only"})
        path = urlparse(self.path).path
        if path == "/api/ping":
            return self.send_json(200, {"ok": True})
        if path == "/api/logs":
            return self.send_logs()
        try:
            if self.headers.get("Range"):
                return self.send_range()
            super().do_GET()
        except ConnectionError:
            pass  # the browser drops video requests whenever you seek

    def send_logs(self):
        recover_parts()
        entries = []
        for name in os.listdir(LOGS):
            if not FINAL_NAME.match(name):
                continue
            st = os.stat(os.path.join(LOGS, name))
            entries.append({
                "name": name,
                "size": st.st_size,
                "mtime": int(st.st_mtime * 1000),
            })
        entries.sort(key=lambda e: e["mtime"], reverse=True)
        self.send_json(200, {"logs": entries})

    def send_range(self):
        """Partial responses, which the browser needs to seek inside a video."""
        path = self.translate_path(self.path)
        m = RANGE.match(self.headers["Range"])
        if not m or not os.path.isfile(path):
            return super().do_GET()
        size = os.path.getsize(path)
        first, last = m.groups()
        if first:
            start, end = int(first), min(int(last or size - 1), size - 1)
        else:
            start, end = max(size - int(last or 0), 0), size - 1
        if start > end:
            self.send_response(416)
            self.send_header("Content-Range", f"bytes */{size}")
            self.send_header("Content-Length", "0")
            return self.end_headers()
        self.send_response(206)
        self.send_header("Content-Type", self.guess_type(path))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        with open(path, "rb") as f:
            f.seek(start)
            left = end - start + 1
            while left > 0:
                buf = f.read(min(left, 1 << 18))
                if not buf:
                    break
                self.wfile.write(buf)
                left -= len(buf)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        url = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        part = q.get("part", "")
        if self.is_local() and url.path == "/api/finder":
            opened = sys.platform == "darwin" and subprocess.run(["open", LOGS]).returncode == 0
            return self.send_json(200 if opened else 501, {"ok": opened})
        if not self.is_local() or not PART_NAME.match(part):
            self.close_connection = True
            return self.send_json(403, {"error": "not allowed"})
        src = os.path.join(LOGS, part)

        if url.path == "/api/chunk":
            os.makedirs(LOGS, exist_ok=True)
            with open(src, "ab") as f:
                while length > 0:
                    buf = self.rfile.read(min(length, 1 << 20))
                    if not buf:
                        break
                    f.write(buf)
                    length -= len(buf)
            os.utime(src)
            return self.send_json(200, {"ok": True})

        if url.path == "/api/finish":
            name = q.get("name", "")
            if not FINAL_NAME.match(name):
                return self.send_json(400, {"error": "bad name"})
            if not os.path.exists(src):
                return self.send_json(404, {"error": "nothing recorded"})
            dest = free_path(name)
            os.rename(src, dest)
            return self.send_json(200, {"ok": True, "name": os.path.basename(dest)})

        self.send_json(404, {"error": "not found"})


class Server(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        # Browsers drop connections all the time (closing a tab, seeking in a video).
        if not isinstance(sys.exc_info()[1], ConnectionError):
            super().handle_error(request, client_address)


def main():
    os.makedirs(LOGS, exist_ok=True)
    url = f"http://localhost:{PORT}"
    try:
        server = Server(("127.0.0.1", PORT), Handler)
    except OSError:
        sys.exit(f"Port {PORT} is already in use. If Monolog is already running, open {url}\n"
                 f"Otherwise pick another port:  PORT={PORT + 1} python3 server.py")
    print(f"Monolog is running at {url}\nRecordings are saved in {LOGS}\nPress Ctrl+C to stop.")
    if "--no-open" not in sys.argv:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nBye.")


if __name__ == "__main__":
    main()
