#!/usr/bin/env python3
# Copyright (c) 2026 ubermoc. All rights reserved.
# Proprietary and confidential. See the LICENSE file.
"""Ubermoc Speech for the Linux desktop.

Runs the same backend as the Decky plugin (main.py) as a background service, started by a systemd
user unit at boot/login, and serves its settings page on http://127.0.0.1:8177 (this computer only).
Hold the activator, speak, let go: the text is typed into whatever has focus.
"""
import asyncio
import json
import logging
import os
import signal
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
APP_DIR = os.path.dirname(HERE)
os.environ.setdefault("UBERMOC_APP_DIR", APP_DIR)
sys.path.insert(0, os.path.join(HERE, "shim"))      # `import decky` finds the stand-in
sys.path.insert(0, APP_DIR)

import decky  # noqa: E402
import main as backend  # noqa: E402

HOST = "127.0.0.1"
UI_PORT = int(os.environ.get("UBERMOC_UI_PORT", "8177"))
WEB_DIR = os.path.join(HERE, "web")
MAX_BODY = 64 * 1024
# Not for the browser: the Decky event plumbing and the Steam-keyboard acknowledgement.
BLOCKED = {"call_method", "poll_events", "type_ack", "set_running_app"}
HEADER_REQUIRED = "x-ubermoc"


def _allowed_hosts(port: int) -> set:
    return {f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"}


class Server:
    """A tiny HTTP server (standard library only). A web page may only call it when it is served by
    it: the Host header must be this computer's own address and POSTs need a custom header, so another
    website in the browser cannot make this computer type text (DNS rebinding / cross-site posts)."""

    def __init__(self, plugin, port: int = UI_PORT):
        self.plugin, self.port = plugin, port

    async def start(self):
        self.server = await asyncio.start_server(self._client, HOST, self.port)

    async def _client(self, reader, writer):
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 10)
            lines = head.decode("latin-1").split("\r\n")
            method, target, _ = lines[0].split(" ", 2)
            headers = {}
            for ln in lines[1:]:
                if ":" in ln:
                    k, v = ln.split(":", 1)
                    headers[k.strip().lower()] = v.strip()
            length = int(headers.get("content-length") or 0)
            if length > MAX_BODY:
                return await self._send(writer, 413, {"error": "too large"})
            body = await asyncio.wait_for(reader.readexactly(length), 10) if length else b""
            status, payload, ctype = await self.handle(method, target.split("?")[0], headers, body)
            await self._send(writer, status, payload, ctype)
        except Exception as e:  # noqa: BLE001
            decky.logger.warning(f"web request failed: {e}")
        finally:
            try:
                writer.close()
            except Exception:  # noqa: BLE001
                pass

    async def handle(self, method, path, headers, body):
        """Returns (status, payload, content type); a dict payload is sent as JSON."""
        if headers.get("host", "").lower() not in _allowed_hosts(self.port):
            return 403, {"error": "bad host"}, None
        if method == "GET" and path in ("/", "/index.html"):
            with open(os.path.join(WEB_DIR, "index.html"), "rb") as f:
                return 200, f.read(), "text/html; charset=utf-8"
        if method == "POST" and path.startswith("/api/"):
            if HEADER_REQUIRED not in headers:
                return 403, {"error": "missing header"}, None
            name = path[len("/api/"):]
            if name.startswith("_") or name in BLOCKED or not name.isidentifier():
                return 404, {"error": "no such method"}, None
            try:
                args = json.loads(body or b"{}").get("args", [])
                if not isinstance(args, list):
                    raise ValueError("args must be a list")
            except ValueError:
                return 400, {"error": "bad json"}, None
            fn = getattr(self.plugin, name, None)
            if not callable(fn):
                return 404, {"error": "no such method"}, None
            try:
                res = fn(*args)
                if asyncio.iscoroutine(res):
                    res = await res
            except TypeError as e:
                return 400, {"error": str(e)}, None
            except Exception as e:  # noqa: BLE001
                decky.logger.error(f"{name} failed: {e}")
                return 500, {"error": str(e)}, None
            if name == "get_state":
                self.plugin.panel_seen = 0.0     # an open settings page must not stop typing
            return 200, {"result": res}, None
        return 404, {"error": "not found"}, None

    @staticmethod
    async def _send(writer, status, payload, ctype=None):
        if isinstance(payload, dict):
            data, ctype = json.dumps(payload).encode(), "application/json"
        else:
            data = payload
        reasons = {200: "OK", 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 413: "Payload Too Large",
                   500: "Internal Server Error"}
        writer.write((f"HTTP/1.1 {status} {reasons.get(status, 'Error')}\r\nContent-Type: {ctype}\r\n"
                      f"Content-Length: {len(data)}\r\nCache-Control: no-store\r\n"
                      f"X-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n").encode() + data)
        await writer.drain()


async def run():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    plugin = backend.Plugin()
    await backend.Plugin._main(plugin)
    web = Server(plugin)
    await web.start()
    decky.logger.info(f"settings page: http://{HOST}:{web.port}")
    if plugin._selected():                         # load the model now, so the first dictation is quick
        asyncio.ensure_future(plugin.start_server())
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    await stop.wait()
    web.server.close()
    await backend.Plugin._unload(plugin)


if __name__ == "__main__":
    asyncio.run(run())
