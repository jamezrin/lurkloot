"""Run the built Linux shell under Xvfb with a fixture sidecar and a recording xdg-open."""

import ctypes
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time


def executable(path, script):
    path.write_text(script)
    path.chmod(0o755)


def wait_for(app, condition, message):
    deadline = time.monotonic() + 30
    while not condition():
        if app.poll() is not None or time.monotonic() > deadline:
            raise RuntimeError(message)
        time.sleep(0.05)


def check(root):
    # Mirror Cargo's resource layout so the real shell starts our local sidecar.
    build = root / "target/debug"
    (build / "sidecar").mkdir(parents=True)
    (build / ".cargo-lock").touch()
    (build / "portable.txt").touch()  # Disable update checks.
    binary = build / "lurkloot-desktop"
    shutil.copy("target/debug/lurkloot-desktop", binary)
    executable(build / "sidecar/lurkloot", """#!/usr/bin/env python3
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import sys
import threading

class Page(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(b'''<style>body {margin:0} a {display:block;height:50vh}</style>
          <a target="_blank" rel="noreferrer" href="https://www.twitch.tv/example">Twitch</a>
          <a target="_blank" rel="noreferrer" href="https://kick.com/example">Kick</a>
          <script>requestAnimationFrame(() => requestAnimationFrame(() => fetch('/ready')))</script>''')
        if self.path == '/ready':
            (Path.home() / 'ready').touch()

server = HTTPServer(('127.0.0.1', 0), Page)
print('{"event":"ready","url":"http://127.0.0.1:%d/"}' % server.server_port, flush=True)
threading.Thread(target=server.serve_forever, daemon=True).start()
sys.stdin.read()
""")
    executable(root / "xdg-open", '#!/bin/sh\necho "$1" >> "$HOME/opened"\n')
    opened = root / "opened"
    opened.touch()
    env = dict(os.environ, HOME=str(root), PATH=f"{root}:{os.environ['PATH']}",
               XDG_CONFIG_HOME=str(root / "config"), XDG_DATA_HOME=str(root / "data"),
               XDG_CACHE_HOME=str(root / "cache"), GDK_BACKEND="x11")
    # Real pointer events exercise WebKit's user-gesture checks and on_new_window.
    x11 = ctypes.CDLL("libX11.so.6")
    xtest = ctypes.CDLL("libXtst.so.6")
    x11.XOpenDisplay.restype = ctypes.c_void_p
    display = ctypes.c_void_p(x11.XOpenDisplay(None))
    if not display:
        raise RuntimeError("Run under xvfb-run -a dbus-run-session")
    app = subprocess.Popen([binary], cwd=root, env=env)
    try:
        wait_for(app, (root / "ready").exists, "Channel page did not render")
        expected = []
        for y, url in [(180, "https://www.twitch.tv/example"), (450, "https://kick.com/example")]:
            xtest.XTestFakeMotionEvent(display, 0, 350, y, 0)
            for pressed in (1, 0):
                xtest.XTestFakeButtonEvent(display, 1, pressed, 0)
            x11.XSync(display, 0)
            expected.append(url)
            wait_for(app, lambda: len(opened.read_text().splitlines()) >= len(expected),
                     f"No browser handoff for {url}")
            assert opened.read_text().splitlines() == expected, opened.read_text()
    finally:
        app.terminate()
        app.wait()
        x11.XCloseDisplay(display)


with tempfile.TemporaryDirectory() as directory:
    check(Path(directory))
