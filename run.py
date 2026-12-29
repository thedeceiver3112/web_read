import http.server
import socketserver
import webbrowser
import os
import sys
import json
import re

PORT = 8080
DIRECTORY = os.path.dirname(os.path.abspath(__file__))
MAX_UPLOAD_SIZE = 200 * 1024 * 1024
LOCAL_AUTH_MOCK = "--mock-auth" in sys.argv
LOCAL_MOCK_CSRF = "local-dev-csrf"

import importlib
import document_processing
from document_processing import extract_pdf_payload
from hybrid_sync import handle_api_request, body_limit
from online_story_proxy import handle_online_story_proxy, proxy_configured


def load_local_environment():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env.local")
    if not os.path.isfile(path):
        return
    with open(path, "r", encoding="utf-8") as handle:
        for raw_line in handle:
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


load_local_environment()

class StealthHTTPRequestHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIRECTORY, **kwargs)

    def log_message(self, format, *args):
        # Silent logs to keep terminal stealthy
        pass

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        request_path = self.path.split("?", 1)[0].lower()
        if request_path.endswith((".html", ".js", ".css")) or request_path in {"/", "/api/health", "/version.json"}:
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
            self.send_header("Pragma", "no-cache")
            self.send_header("Expires", "0")
        super().end_headers()

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            # Browsers routinely cancel in-flight static responses on refresh,
            # navigation, or cache revalidation. The connection is already gone.
            self.close_connection = True

    def do_HEAD(self):
        if not self._handle_hybrid_api():
            super().do_HEAD()

    def do_GET(self):
        if self._handle_hybrid_api():
            return
        if self.path == '/api/health':
            data_bytes = json.dumps({
                "ok": True,
                "runtime": "python",
                "pdfExtraction": True,
                "hybridSync": True,
                "onlineStoryProxy": proxy_configured(),
            }).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(data_bytes)))
            self.end_headers()
            self.wfile.write(data_bytes)
            return

        return super().do_GET()

    def do_POST(self):
        if self.path.split('?', 1)[0] != '/api/extract-pdf' and self._handle_hybrid_api():
            return
        if self.path == '/api/extract-pdf':
            try:
                content_length = int(self.headers.get('Content-Length', 0))
                if content_length <= 0 or content_length > MAX_UPLOAD_SIZE:
                    self.send_error(413, "PDF upload exceeds the 200 MB limit")
                    return
                body = self.rfile.read(content_length)

                # Check if multipart or raw binary
                pdf_data = None
                filename = 'document.pdf'

                content_type = self.headers.get('Content-Type', '')
                if 'multipart/form-data' in content_type:
                    boundary = content_type.split("boundary=")[1].encode()
                    parts = body.split(b'--' + boundary)
                    for part in parts:
                        if b'filename="' in part:
                            header_end = part.find(b'\r\n\r\n')
                            if header_end != -1:
                                headers = part[:header_end].decode('utf-8', errors='ignore')
                                m = re.search(r'filename="([^"]+)"', headers)
                                if m:
                                    filename = m.group(1)
                                pdf_data = part[header_end + 4 : -2] # strip trailing \r\n
                                break
                else:
                    pdf_data = body

                if not pdf_data:
                    self.send_error(400, "No PDF data provided")
                    return

                importlib.reload(document_processing)
                response_payload = document_processing.extract_pdf_payload(pdf_data, filename)
                data_bytes = json.dumps(response_payload, ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Content-Length', str(len(data_bytes)))
                self.send_header('Access-Control-Allow-Origin', '*')
                self.end_headers()
                self.wfile.write(data_bytes)
                return
            except Exception as e:
                err_resp = json.dumps({"success": False, "error": str(e)}).encode('utf-8')
                self.send_response(500)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Content-Length', str(len(err_resp)))
                self.end_headers()
                self.wfile.write(err_resp)
                return
        
        return super().do_POST()

    def do_PUT(self):
        if self._handle_hybrid_api():
            return
        self.send_error(404, "API not found")

    def _handle_hybrid_api(self):
        path = self.path.split('?', 1)[0]
        if not path.startswith('/api/') or path in {'/api/health', '/api/extract-pdf'}:
            return False

        if LOCAL_AUTH_MOCK and self._handle_local_auth_mock(path):
            return True

        size = self.headers.get('Content-Length') or '0'
        if not size.isdecimal() or len(size) > 10 or int(size) > body_limit(path):
            self.send_error(413)
            return True
        content_length = int(size)
        body = self.rfile.read(content_length) if content_length else b''
        headers = {key.lower(): value for key, value in self.headers.items()}
        if self.server.server_address[0] in {'127.0.0.1', 'localhost'} or self.headers.get('Host', '').startswith(('localhost', '127.0.0.1')):
            headers.setdefault('x-forwarded-proto', 'http')
        response = handle_online_story_proxy(
            self.command,
            self.path,
            self.client_address[0] if self.client_address else "",
        )
        if response is None:
            response = handle_api_request(self.command, self.path, headers, body)
        if response is None:
            return False

        data_bytes = response.body()
        self.send_response(response.status)
        for name, value in response.headers or []:
            self.send_header(name, value)
        self.send_header('Content-Length', str(len(data_bytes)))
        if not any(k.lower() == 'cache-control' for k, _ in response.headers or []):
            self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        if self.command != 'HEAD' and data_bytes:
            self.wfile.write(data_bytes)
        return True

    def _handle_local_affiliate_mock(self, path):
        # Local stand-in for api/affiliate.php so admin-banners.html works with --mock-auth.
        import secrets
        from email import policy
        from email.parser import BytesParser
        data_dir = os.path.join(DIRECTORY, "output", "mock-affiliate")
        store = os.path.join(data_dir, "affiliate-banners.json")
        image_dir = os.path.join(data_dir, "images")

        def load():
            if os.path.isfile(store):
                with open(store, "r", encoding="utf-8") as handle:
                    return json.load(handle)
            return {"banners": [], "updatedAt": "", "updatedBy": ""}

        image_match = re.fullmatch(r"/api/affiliate/image/([a-f0-9]{32}\.(?:jpg|png|webp|gif))", path)
        if image_match and self.command == 'GET':
            file_path = os.path.join(image_dir, image_match.group(1))
            if not os.path.isfile(file_path):
                self.send_error(404)
                return True
            with open(file_path, "rb") as handle:
                data_bytes = handle.read()
            ext = image_match.group(1).rsplit(".", 1)[1]
            self.send_response(200)
            self.send_header('Content-Type', {"jpg": "image/jpeg"}.get(ext, f"image/{ext}"))
            self.send_header('Content-Length', str(len(data_bytes)))
            self.end_headers()
            self.wfile.write(data_bytes)
            return True
        if path == '/api/affiliate/banners' and self.command == 'GET':
            banners = [b for b in load()["banners"] if b.get("enabled", True)]
            return self._send_mock_json({"banners": banners})
        if not path.startswith('/api/admin/affiliate/'):
            return False

        slots = {"sidebar": "Cột phải trang chủ", "footer": "Cuối trang chủ", "rail": "Cột trái (chỉ màn hình rất rộng)"}
        if path == '/api/admin/affiliate/banners' and self.command == 'GET':
            return self._send_mock_json({"ok": True, "slots": slots, **load()})
        content_length = int(self.headers.get('Content-Length', 0) or 0)
        body = self.rfile.read(content_length) if content_length else b''
        if self.headers.get('X-CSRF-Token', '') != LOCAL_MOCK_CSRF:
            return self._send_mock_json({"error": "CSRF token không hợp lệ"}, 403)
        if path == '/api/admin/affiliate/banners' and self.command == 'PUT':
            payload = json.loads(body or b'{}')
            current = load()
            if payload.get("baseUpdatedAt", "") != current["updatedAt"]:
                return self._send_mock_json({"error": "Dữ liệu đã được sửa ở tab/máy khác. Tải lại trang rồi sửa lại nhé."}, 409)
            for banner in payload.get("banners", []):
                if not str(banner.get("href", "")).startswith("https://"):
                    return self._send_mock_json({"error": "Link phải bắt đầu bằng https://"}, 400)
            import datetime
            saved = {
                "banners": payload.get("banners", []),
                "updatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") + "#" + secrets.token_hex(3),
                "updatedBy": "local.dev@example.test",
            }
            os.makedirs(data_dir, exist_ok=True)
            with open(store, "w", encoding="utf-8") as handle:
                json.dump(saved, handle, ensure_ascii=False, indent=2)
            return self._send_mock_json({"ok": True, "slots": slots, **saved})
        if path == '/api/admin/affiliate/image' and self.command == 'POST':
            message = BytesParser(policy=policy.default).parsebytes(
                b"Content-Type: " + self.headers.get('Content-Type', '').encode() + b"\r\n\r\n" + body)
            for part in message.iter_parts():
                if part.get_param('name', header='content-disposition') != 'image':
                    continue
                data_bytes = part.get_payload(decode=True) or b''
                ext = {b"\x89PNG": "png", b"\xff\xd8\xff": "jpg", b"GIF8": "gif"}
                kind = next((v for k, v in ext.items() if data_bytes.startswith(k)), None)
                if data_bytes[:4] == b"RIFF" and data_bytes[8:12] == b"WEBP":
                    kind = "webp"
                if not kind:
                    return self._send_mock_json({"error": "Chỉ nhận ảnh JPG, PNG, WebP hoặc GIF"}, 400)
                name = f"{secrets.token_hex(16)}.{kind}"
                os.makedirs(image_dir, exist_ok=True)
                with open(os.path.join(image_dir, name), "wb") as handle:
                    handle.write(data_bytes)
                return self._send_mock_json({"ok": True, "url": f"/api/affiliate/image/{name}"}, 201)
            return self._send_mock_json({"error": "Chưa nhận được file ảnh"}, 400)
        return self._send_mock_json({"error": "API không tồn tại"}, 404)

    def _handle_local_auth_mock(self, path):
        if (path.startswith('/api/affiliate/') or path.startswith('/api/admin/affiliate/')) \
                and self._handle_local_affiliate_mock(path):
            return True
        if path == '/api/auth/drive-token' and self.command == 'POST':
            return self._send_mock_json({"connected": False})
        if path == '/api/auth/status' and self.command == 'GET':
            return self._send_mock_json({
                "enabled": True,
                "authenticated": True,
                "csrfToken": LOCAL_MOCK_CSRF,
                "user": {
                    "email": "local.dev@example.test",
                    "displayName": "Local Test User",
                    "avatarUrl": "",
                },
            })

        if path == '/api/admin/analytics' and self.command == 'GET':
            return self._send_mock_json({
                "ok": True,
                "rangeDays": 30,
                "timezone": "UTC",
                "hourlyTimezone": "UTC+7",
                "generatedAt": "2026-10-14T06:30:00Z",
                "summary": {"visits": 42, "uniqueVisitors": 18, "sessions": 31, "authenticatedUsers": 7, "themeViews": 56},
                "daily": [
                    {"date": "2026-10-13", "visits": 17, "uniqueVisitors": 9, "sessions": 12, "authenticatedUsers": 4},
                    {"date": "2026-10-14", "visits": 25, "uniqueVisitors": 12, "sessions": 19, "authenticatedUsers": 5},
                ],
                "hourly": [
                    {"hour": hour, "visits": (hour * 3) % 11, "uniqueVisitors": (hour * 2) % 7}
                    for hour in range(24)
                ],
                "themes": [
                    {"theme": "googlesheets", "views": 30, "uniqueVisitors": 12},
                    {"theme": "vscode", "views": 16, "uniqueVisitors": 8},
                    {"theme": "outlook", "views": 10, "uniqueVisitors": 6},
                ],
                "dailyThemes": [
                    {"date": "2026-10-14", "theme": "googlesheets", "views": 18, "uniqueVisitors": 8},
                    {"date": "2026-10-14", "theme": "vscode", "views": 7, "uniqueVisitors": 4},
                    {"date": "2026-10-13", "theme": "googlesheets", "views": 12, "uniqueVisitors": 4},
                    {"date": "2026-10-13", "theme": "vscode", "views": 9, "uniqueVisitors": 4},
                    {"date": "2026-10-13", "theme": "outlook", "views": 10, "uniqueVisitors": 6},
                ],
                "timeSlots": [
                    {"key": "morning", "label": "Buổi sáng", "hours": "06:00–12:00", "icon": "🌅", "startHour": 6, "endHour": 11, "visits": 16, "uniqueVisitors": 9},
                    {"key": "afternoon", "label": "Buổi chiều", "hours": "12:00–18:00", "icon": "☀️", "startHour": 12, "endHour": 17, "visits": 14, "uniqueVisitors": 8},
                    {"key": "evening", "label": "Buổi tối", "hours": "18:00–24:00", "icon": "🌆", "startHour": 18, "endHour": 23, "visits": 6, "uniqueVisitors": 4},
                    {"key": "night", "label": "Đêm / Khuya", "hours": "00:00–06:00", "icon": "🌙", "startHour": 0, "endHour": 5, "visits": 6, "uniqueVisitors": 3},
                    {"key": "office", "label": "Giờ làm việc", "hours": "08:00–17:00", "icon": "💼", "startHour": 8, "endHour": 16, "visits": 24, "uniqueVisitors": 11},
                ],
                "dailyHourly": [
                    {"date": "2026-10-14", "hour": hour, "visits": 12 if hour == 9 else (hour * 2) % 6 + 1, "uniqueVisitors": 8 if hour == 9 else (hour % 3) + 1}
                    for hour in range(24)
                ] + [
                    {"date": "2026-10-13", "hour": hour, "visits": 9 if hour == 14 else (hour * 3) % 5 + 1, "uniqueVisitors": 6 if hour == 14 else (hour % 3) + 1}
                    for hour in range(24)
                ],
                "dailyTimeSlots": [
                    {"date": "2026-10-14", "key": "morning", "visits": 11, "uniqueVisitors": 7},
                    {"date": "2026-10-14", "key": "afternoon", "visits": 8, "uniqueVisitors": 5},
                    {"date": "2026-10-14", "key": "evening", "visits": 4, "uniqueVisitors": 2},
                    {"date": "2026-10-14", "key": "night", "visits": 2, "uniqueVisitors": 1},
                    {"date": "2026-10-14", "key": "office", "visits": 15, "uniqueVisitors": 8},
                    {"date": "2026-10-13", "key": "morning", "visits": 5, "uniqueVisitors": 3},
                    {"date": "2026-10-13", "key": "afternoon", "visits": 6, "uniqueVisitors": 4},
                    {"date": "2026-10-13", "key": "evening", "visits": 2, "uniqueVisitors": 2},
                    {"date": "2026-10-13", "key": "night", "visits": 4, "uniqueVisitors": 2},
                    {"date": "2026-10-13", "key": "office", "visits": 9, "uniqueVisitors": 5},
                ],
            })

        if path == '/api/sync/document' and self.command == 'GET':
            return self._send_mock_json({
                "ok": True,
                "document": None,
                "progress": None,
                "bookmarks": [],
                "settings": None,
            })

        if path == '/api/sync/document' and self.command == 'PUT':
            content_length = int(self.headers.get('Content-Length', 0) or 0)
            if content_length:
                self.rfile.read(content_length)
            if self.headers.get('X-CSRF-Token', '') != LOCAL_MOCK_CSRF:
                return self._send_mock_json({"error": "CSRF token không hợp lệ"}, 403)
            return self._send_mock_json({"ok": True, "mock": True})

        if path == '/api/auth/logout' and self.command == 'POST':
            return self._send_mock_json({"ok": True, "mock": True})

        return False

    def _send_mock_json(self, payload, status=200):
        data_bytes = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(data_bytes)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data_bytes)
        return True

def find_free_port(start_port=8080, max_tries=20):
    import socket
    for port in range(start_port, start_port + max_tries):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex(('127.0.0.1', port)) != 0:
                return port
    return start_port

def main():
    os.chdir(DIRECTORY)
    from scripts.sync_asset_version import sync_versions
    version, updated_pages = sync_versions(DIRECTORY)
    print(f"[*] Asset version {version}: updated {len(updated_pages)} HTML page(s).")
    port = find_free_port(PORT)
    url = f"http://localhost:{port}"

    print("=" * 60)
    print("   MICROSOFT EXCEL 365 STEALTH NOVEL READER")
    print("=" * 60)
    print(f"[*] Server dang chay tai: {url}")
    print("[*] Da tich hop bo phan giai PDF toc do cao (pypdf).")
    if LOCAL_AUTH_MOCK:
        print("[DEV] Mock Google Login dang bat - khong ket noi database.")
    print("[*] Nhan Ctrl+C de dung.")
    print("=" * 60)

    if "--no-browser" not in sys.argv:
        webbrowser.open(url)

    with http.server.ThreadingHTTPServer(("", port), StealthHTTPRequestHandler) as httpd:
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nDa tat server.")

if __name__ == '__main__':
    main()
