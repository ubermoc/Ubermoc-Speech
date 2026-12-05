"""The desktop service: the Decky stand-in and the local web server's access rules."""
import asyncio
import importlib
import os
import subprocess
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "desktop", "shim"))
sys.path.insert(0, os.path.join(ROOT, "desktop"))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "py_modules"))


class Fake:
    panel_seen = 5.0

    async def get_state(self):
        return {"phase": "idle"}

    async def echo(self, a, b=1):
        return [a, b]

    def _private(self):
        return "no"


class Shim(unittest.TestCase):
    def test_paths_are_per_user_and_there_is_no_emit(self):
        import decky
        self.assertTrue(decky.DECKY_PLUGIN_SETTINGS_DIR.endswith("ubermoc-speech"))
        self.assertTrue(decky.DECKY_PLUGIN_LOG_DIR.endswith("ubermoc-speech"))
        self.assertFalse(hasattr(decky, "emit"))      # main.py falls back to its own queue

    def test_backend_imports_with_the_shim(self):
        main = importlib.import_module("main")
        self.assertTrue(hasattr(main, "Plugin"))


class Web(unittest.TestCase):
    def setUp(self):
        from ubermoc_speech_desktop import Server
        self.plugin = Fake()
        self.web = Server(self.plugin, port=8177)
        self.h = {"host": "127.0.0.1:8177", "x-ubermoc": "1"}

    def call(self, method, path, headers=None, body=b""):
        return asyncio.run(self.web.handle(method, path, self.h if headers is None else headers, body))

    def test_page_is_served(self):
        status, body, ctype = self.call("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b"Ubermoc Speech", body)

    def test_api_calls_a_method_with_args(self):
        status, payload, _ = self.call("POST", "/api/echo", body=b'{"args": [3, 4]}')
        self.assertEqual((status, payload), (200, {"result": [3, 4]}))

    def test_open_settings_page_does_not_suppress_typing(self):
        self.call("POST", "/api/get_state", body=b"{}")
        self.assertEqual(self.plugin.panel_seen, 0.0)

    def test_foreign_host_is_refused(self):
        status, *_ = self.call("POST", "/api/get_state", {"host": "evil.example", "x-ubermoc": "1"}, b"{}")
        self.assertEqual(status, 403)

    def test_post_without_the_custom_header_is_refused(self):
        status, *_ = self.call("POST", "/api/get_state", {"host": "127.0.0.1:8177"}, b"{}")
        self.assertEqual(status, 403)

    def test_private_blocked_and_unknown_methods_are_not_reachable(self):
        for name in ("_private", "call_method", "poll_events", "type_ack", "nope", "a.b"):
            status, *_ = self.call("POST", f"/api/{name}", body=b"{}")
            self.assertEqual(status, 404, name)

    def test_bad_json_and_bad_args(self):
        self.assertEqual(self.call("POST", "/api/echo", body=b"{")[0], 400)
        self.assertEqual(self.call("POST", "/api/echo", body=b'{"args": 1}')[0], 400)
        self.assertEqual(self.call("POST", "/api/echo", body=b'{"args": []}')[0], 400)   # missing argument


class Scripts(unittest.TestCase):
    def test_shell_scripts_parse(self):
        for name in ("install-desktop.sh", "uninstall-desktop.sh"):
            subprocess.run(["bash", "-n", os.path.join(ROOT, "scripts", name)], check=True)

    def test_unit_has_the_placeholder_the_installer_fills(self):
        with open(os.path.join(ROOT, "desktop", "ubermoc-speech.service")) as f:
            unit = f.read()
        self.assertIn("@APP_DIR@/desktop/ubermoc_speech_desktop.py", unit)
        self.assertIn("WantedBy=default.target", unit)


if __name__ == "__main__":
    unittest.main()
