import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import hybrid_sync as sync


class DriveLoginTests(unittest.TestCase):
    def setUp(self):
        self.config = dict(enabled=True, app_secret="test-session-key", client_id="test",
                           redirect_uri="https://example.test/api/auth/google/callback")
        config = patch.object(sync, "sync_config", return_value=self.config)
        session = patch.object(sync, "_session_user", return_value={"csrf_token": "csrf"})
        for mock in (config, session):
            mock.start()
            self.addCleanup(mock.stop)
        self.headers = {"cookie": "sr_session=test", "x-csrf-token": "csrf"}

    def test_web_requests_drive_but_desktop_does_not(self):
        for path, drive in [("google/start", True), ("desktop/start?challenge=" + "a" * 64, False)]:
            response = sync.handle_api_request("GET", "/api/auth/" + path, {})
            query = parse_qs(urlsplit(dict(response.headers)["Location"]).query)
            self.assertEqual(sync.DRIVE_SCOPE in query["scope"][0].split(), drive)
            self.assertEqual(query["access_type"], ["offline" if drive else "online"])

    def callback(self, grant):
        state = sync._signed_oauth_state("/index.html", self.config["app_secret"])
        with patch.object(sync, "_exchange_google_code", return_value={"sub": "user", "_drive": grant}), \
             patch.object(sync, "_create_login_session", return_value="test") as create:
            response = sync.handle_api_request("GET", "/api/auth/google/callback?code=mock&state=" + state,
                                               {"cookie": "sr_oauth_state=" + state})
        self.assertEqual(create.call_args.args[1], {"sub": "user"})
        self.assertEqual(dict(response.headers)["Location"], "/index.html")
        cookie = next(v for k, v in response.headers if v.startswith("sr_drive="))
        self.assertIn("HttpOnly", cookie)
        self.assertIn("Secure", cookie)
        self.assertIn("Path=/api/auth/drive-token", cookie)
        self.headers["cookie"] += "; " + cookie.split(";")[0]

    def post(self):
        return sync.handle_api_request("POST", sync.DRIVE_PATH, self.headers)

    def test_login_without_drive_permission(self):
        self.callback(None)
        self.assertEqual(self.post().payload, {"connected": False})

    def test_grant_bound_to_session_and_csrf(self):
        self.callback(dict(accessToken="mock-access", expires=time.time() + 3600, refresh="mock-refresh"))
        result = self.post()
        self.assertEqual(result.payload["accessToken"], "mock-access")
        self.assertNotIn(b"mock-refresh", result.body())
        self.headers["cookie"] = self.headers["cookie"].replace("sr_session=test", "sr_session=other")
        self.assertEqual(self.post().payload, {"connected": False})
        self.headers.pop("x-csrf-token")
        self.assertEqual(self.post().status, 403)

    def test_refresh_and_logout(self):
        self.callback(dict(accessToken="old", expires=1, refresh="mock-refresh"))
        with patch.object(sync, "_google_token", return_value={"access_token": "new", "expires_in": 3600}) as exchange:
            result = self.post()
        self.assertEqual(exchange.call_args.args[1]["grant_type"], "refresh_token")
        self.assertEqual(result.payload["accessToken"], "new")
        self.assertIn("Set-Cookie", dict(result.headers))
        with patch.object(sync, "_logout"):
            logout = sync.handle_api_request("POST", "/api/auth/logout", self.headers)
        self.assertEqual(sum("Max-Age=0" in v for k, v in logout.headers if k == "Set-Cookie"), 2)
