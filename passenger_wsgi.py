import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
PRIVATE_CONFIG = Path.home() / ".web_read_python.json"
if PRIVATE_CONFIG.is_file():
    for key, value in json.loads(PRIVATE_CONFIG.read_text(encoding="utf-8")).items():
        os.environ[key] = str(value)

from document_processing import extract_pdf_payload
from hybrid_sync import handle_api_request, status_line, body_limit, sync_config
from online_story_proxy import ONLINE_STORY_DIAG_VERSION, handle_online_story_proxy, proxy_configured


MAX_UPLOAD_SIZE = 200 * 1024 * 1024
PDF_ENABLED = os.environ.get("PDF_EXTRACTION_ENABLED", "1") == "1"


def normalized_request_path(environ):
    request_path = environ.get("PATH_INFO") or "/"
    script_name = (environ.get("SCRIPT_NAME") or "").rstrip("/")

    if request_path.startswith("/webread-wsgi/"):
        return "/api" + request_path[len("/webread-wsgi"):]
    if script_name == "/webread-wsgi" or environ.get("REQUEST_URI", "").startswith("/webread-wsgi/"):
        script_name = "/api"

    # When Passenger is mounted at /api, WSGI strips that prefix from
    # PATH_INFO and exposes it through SCRIPT_NAME instead.
    if (script_name == "/api" or environ.get("REQUEST_URI", "").startswith("/api/")) and not request_path.startswith("/api/"):
        return "/api" + (request_path if request_path.startswith("/") else "/" + request_path)

    return request_path



def parse_pdf_upload(environ):
    content_length = int(environ.get("CONTENT_LENGTH") or 0)
    if content_length <= 0 or content_length > MAX_UPLOAD_SIZE:
        raise ValueError("PDF upload exceeds the 200 MB limit")
    body = environ["wsgi.input"].read(content_length)
    content_type = environ.get("CONTENT_TYPE", "")

    if "multipart/form-data" not in content_type:
        return body, "document.pdf"

    boundary_match = re.search(r"boundary=([^;]+)", content_type)
    if not boundary_match:
        return None, "document.pdf"

    boundary = boundary_match.group(1).strip('"').encode()
    filename = "document.pdf"

    for part in body.split(b"--" + boundary):
        if b'filename="' not in part:
            continue

        header_end = part.find(b"\r\n\r\n")
        if header_end == -1:
            continue

        headers = part[:header_end].decode("utf-8", errors="ignore")
        filename_match = re.search(r'filename="([^"]+)"', headers)
        if filename_match:
            filename = filename_match.group(1)

        pdf_data = part[header_end + 4 :]
        pdf_data = pdf_data.rstrip(b"\r\n")
        return pdf_data, filename

    return None, filename


def json_response(start_response, payload, status="200 OK"):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    start_response(
        status,
        [
            ("Content-Type", "application/json; charset=utf-8"),
            ("Content-Length", str(len(data))),
            ("Cache-Control", "no-store"),
        ],
    )
    return [data]


def extract_pdf(environ, start_response):
    pdf_data, filename = parse_pdf_upload(environ)
    if not pdf_data:
        return json_response(start_response, {"success": False, "error": "No PDF data provided"}, "400 Bad Request")

    return json_response(start_response, extract_pdf_payload(pdf_data, filename))

def application(environ, start_response):
    request_method = environ.get("REQUEST_METHOD", "GET").upper()
    request_path = normalized_request_path(environ)
    query_string = environ.get("QUERY_STRING") or ""
    raw_path = f"{request_path}?{query_string}" if query_string else request_path
    request_headers = {
        key[5:].replace("_", "-").lower(): value
        for key, value in environ.items()
        if key.startswith("HTTP_")
    }
    if environ.get("CONTENT_TYPE"):
        request_headers["content-type"] = environ["CONTENT_TYPE"]
    api_body = b""
    if request_method in {"POST", "PUT", "PATCH"} and request_path != "/api/extract-pdf":
        size = environ.get("CONTENT_LENGTH") or "0"
        if not size.isdecimal() or len(size) > 10 or int(size) > body_limit(request_path):
            return json_response(start_response, {"error": "Dữ liệu vượt giới hạn"}, "413 Payload Too Large")
        if int(size):
            api_body = environ["wsgi.input"].read(int(size))
    api_response = handle_online_story_proxy(
        request_method,
        raw_path,
        environ.get("REMOTE_ADDR", ""),
    )
    if api_response is None:
        api_response = handle_api_request(request_method, raw_path, request_headers, api_body)
    if api_response is not None:
        data = api_response.body()
        response_headers = list(api_response.headers or [])
        response_headers.append(("Content-Length", str(len(data))))
        response_headers.extend([
            ("X-Content-Type-Options", "nosniff"),
            ("Referrer-Policy", "same-origin"),
        ])
        if not any(k.lower() == "cache-control" for k, _ in response_headers):
            response_headers.append(("Cache-Control", "no-store"))
        start_response(status_line(api_response.status), response_headers)
        return [] if request_method == "HEAD" else [data]

    if request_method == "GET" and request_path == "/api/health":
        return json_response(start_response, {
            "ok": True,
            "runtime": "python",
            "pdfExtraction": PDF_ENABLED,
            "hybridSync": sync_config()["enabled"],
            "onlineStoryProxy": proxy_configured(),
            "onlineStoryDiag": ONLINE_STORY_DIAG_VERSION,
        })

    if request_method == "POST" and request_path == "/api/extract-pdf":
        if not PDF_ENABLED:
            return json_response(start_response, {"success": False}, "404 Not Found")
        try:
            return extract_pdf(environ, start_response)
        except ValueError as exc:
            status = "413 Payload Too Large" if "200 MB limit" in str(exc) else "400 Bad Request"
            return json_response(start_response, {"success": False, "error": str(exc)}, status)
        except Exception as exc:
            return json_response(start_response, {"success": False, "error": str(exc)}, "500 Internal Server Error")

    # Passenger serves the API only. Never serve files from the repository.
    return json_response(start_response, {"error": "API không tồn tại"}, "404 Not Found")
