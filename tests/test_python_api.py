from io import BytesIO
import json
import os
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image
import hybrid_sync
import passenger_wsgi


class PythonApi(unittest.TestCase):
    def setUp(self):
        files = tempfile.TemporaryDirectory()
        self.addCleanup(files.cleanup)
        for task in (patch.dict(os.environ, AFFILIATE_DATA_DIR=files.name, ANALYTICS_ADMIN_EMAILS="admin@test.invalid"),
                     patch.object(hybrid_sync, "sync_config", return_value={"enabled": True, "app_secret": "test"}),
                     patch.object(hybrid_sync, "_session_user", return_value={
                         "email": "admin@test.invalid", "csrf_token": "test", "id": 8})):
            task.start()
            self.addCleanup(task.stop)

    def call(self, path, method="GET", data=b"", mime="application/json", csrf="test", expected=200):
        if isinstance(data, dict):
            data = json.dumps(data).encode()
        env = {"REQUEST_METHOD": method, "SCRIPT_NAME": "/api", "PATH_INFO": path.split("?")[0],
               "QUERY_STRING": path.partition("?")[2], "CONTENT_LENGTH": str(len(data)),
               "CONTENT_TYPE": mime, "HTTP_X_CSRF_TOKEN": csrf, "wsgi.input": BytesIO(data)}
        out = []
        raw = b"".join(passenger_wsgi.application(env, lambda status, headers: out.append((status, dict(headers)))))
        self.assertEqual(int(out[0][0][:3]), expected, raw[:100])
        if raw and "json" in out[0][1]["Content-Type"]:
            return json.loads(raw)
        return raw

    def test_public_and_admin(self):
        self.assertEqual(self.call("/health")["runtime"], "python")
        path = "/admin/affiliate/banners"
        body = {"banners": [{"slot": "guide", "href": "https://example.org", "note": "secret"},
                            {"slot": "rail", "enabled": False, "href": "https://example.org"}]}
        self.call(path, "PUT", body, csrf="", expected=403)
        self.call(path, "PUT", body)
        self.call(path, "PUT", body, expected=409)
        self.assertEqual(len(self.call(path)["banners"]), 2)
        public = self.call("/affiliate/banners")["banners"]
        self.assertEqual(len(public), 1)
        self.assertNotIn("note", public[0])
        with patch.dict(os.environ, ANALYTICS_ADMIN_EMAILS="other@test.invalid"):
            self.call(path, expected=403)
            self.call("/admin/analytics", expected=403)
        with patch.object(hybrid_sync, "_session_user", return_value=None):
            self.call(path, expected=401)
            self.assertEqual(self.call("/affiliate/banners")["banners"], public)

    def test_image(self):
        stream = BytesIO()
        Image.new("RGB", (3, 3)).save(stream, "PNG")
        start = b'--test\r\nContent-Disposition: form-data; name="image"; filename="image.png"\r\n\r\n'
        end = b"\r\n--test--\r\n"
        route = "/admin/affiliate/image"
        mime = "multipart/form-data; boundary=test"
        self.call(route, "POST", start + b"bad" + end, mime, expected=400)
        url = self.call(route, "POST", start + stream.getvalue() + end, mime, expected=201)["url"][4:]
        self.assertEqual(self.call(url), stream.getvalue())
        self.assertEqual(self.call(url, "HEAD"), b"")
        self.call("/affiliate/image/../../app.js", expected=404)

    @patch.object(hybrid_sync, "_db_connection")
    def test_analytics(self, factory):
        cursor = factory.return_value.cursor.return_value.__enter__.return_value
        cursor.rowcount = 1
        payload = {"visitorId": "v"*20, "sessionId": "s"*20, "eventType": "visit"}
        self.assertTrue(self.call("/analytics/event", "POST", payload, expected=202)["recorded"])
        self.assertEqual(cursor.execute.call_count, 2)
        cursor.fetchall.side_effect = [[{"visits": 1}]] + [[]]*9
        report = self.call("/admin/analytics?range=7")
        self.assertEqual(len(report["daily"]), 7)
        self.assertEqual(len(report["hourly"]), 24)
        self.assertEqual(len(report["timeSlots"]), 5)
        self.call("/admin/analytics?range=3", expected=400)
