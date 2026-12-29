"""cPanel only. Preflight, atomic Passenger switch and automatic PHP rollback."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
HOME = Path.home()
API = HOME / "public_html" / "api"
VENV = HOME / "virtualenv" / ROOT.relative_to(HOME) / "3.10" if ROOT.is_relative_to(HOME) else None
PRIVATE = HOME / ".web_read_python.json"
BACKUP = HOME / ".web_read_rollback"
ROUTE = API / ".htaccess"
ORIGIN = "https://thedeceiver.site"
sys.path.insert(0, str(ROOT))


def write(path, data, mode=0o600):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        stream.write(data)
    os.chmod(stream.name, mode)
    os.replace(stream.name, path)


def import_settings():
    # First installation only. Never print secrets or put them in the repository.
    if PRIVATE.exists():
        return
    fields = """db_host db_port db_name db_user db_password google_client_id google_client_secret
                google_redirect_uri app_session_secret online_story_upstream_base online_story_provider
                online_story_ca_bundle affiliate_data_dir analytics_admin_emails""".split()
    result = subprocess.run([shutil.which("php") or "/usr/local/bin/php", "-r", "$cfg = require $argv[1]; echo json_encode($cfg);",
                             str(HOME / "web_read_config.php")], capture_output=True, check=True)
    config = json.loads(result.stdout)
    config.setdefault("analytics_admin_emails", ["nguyentranhaiphong2@gmail.com"])
    settings = {k.upper(): ",".join(config[k]) if isinstance(config[k], list) else str(config[k])
                for k in fields if config.get(k) is not None}
    settings["PDF_EXTRACTION_ENABLED"] = "0"  # Keep production PDF parsing in-browser.
    write(PRIVATE, json.dumps(settings).encode())


def preflight():
    import passenger_wsgi
    import hybrid_sync
    import google.auth
    import PIL.Image
    import cryptography.hazmat.primitives.ciphers.aead
    from contextlib import closing
    from io import BytesIO

    for path in ("/health", "/auth/status", "/affiliate/banners"):
        status = []
        body = b"".join(passenger_wsgi.application(
            {"SCRIPT_NAME": "/api", "PATH_INFO": path, "wsgi.input": BytesIO()},
            lambda line, headers: status.append(line)))
        if status != ["200 OK"]:
            raise RuntimeError("Preflight failed: " + path)
        data = json.loads(body)
        if path == "/health" and not (data["hybridSync"] and data["onlineStoryProxy"]):
            raise RuntimeError("Missing required configuration")
    with closing(hybrid_sync._db_connection(hybrid_sync.sync_config())) as db:
        with db.cursor() as cur:
            for table in ("users", "auth_sessions", "documents", "reading_progress", "bookmarks",
                          "user_settings", "analytics_events"):
                cur.execute("SELECT 1 FROM " + table + " LIMIT 0")
            import usage_analytics
            usage_analytics.summary(db, 7)
    print("Python dependencies, WSGI, configuration and read-only checks passed.", flush=True)


def probe(route):
    """Require a working web-server binding before touching the active API."""
    import requests
    with tempfile.TemporaryDirectory(prefix="wsgi-", dir=HOME) as app, \
            tempfile.TemporaryDirectory(prefix="check-", dir=API.parent) as public:
        root, mount = Path(app), Path(public)
        mount.chmod(0o755)
        (root / "passenger_wsgi.py").write_text(
            "def application(env, start):\n"
            "    start('200 OK', [('Content-Type', 'text/plain')])\n"
            "    return [b'wsgi-ready']\n")
        config = route.replace(str(ROOT), app).replace("PassengerBaseURI /api", "PassengerBaseURI /" + mount.name)
        for candidate in (config, config[config.index("# DO NOT REMOVE"):].replace("PassengerEnabled on", "")):
            write(mount / ".htaccess", candidate.encode(), 0o644)
            r = requests.get(ORIGIN + "/" + mount.name + "/health", params={"check": time.time_ns()}, timeout=10)
            print("WSGI probe", r.status_code, r.headers.get("Content-Type"), "LiteSpeed" in r.text, flush=True)
            if r.status_code == 200 and r.content == b"wsgi-ready":
                if candidate != config:
                    raise RuntimeError("Only minimal Passenger directives worked")
                return
        raise RuntimeError("Passenger mount unavailable, active route unchanged")


def verify():
    import requests
    for attempt in range(4):
        try:
            response = requests.get(ORIGIN + "/api/health", params={"check": time.time_ns()}, timeout=(4, 8))
            print("Health", response.status_code, response.headers.get("Content-Type"), flush=True)
            if response.ok and response.json().get("runtime") == "python":
                for path, key in (("auth/status", "enabled"), ("affiliate/banners", "banners")):
                    data = requests.get(ORIGIN + "/api/" + path, timeout=(4, 8)).json()
                    if key not in data:
                        raise RuntimeError("Check failed: " + path)
                return
        except (requests.RequestException, ValueError) as exc:
            print(type(exc).__name__, flush=True)
        time.sleep(2)
    raise RuntimeError("Python health check failed")


def activate():
    if not VENV or not (VENV / "bin/python").is_file() or ROOT != HOME / "repositories/web_read_deploy":
        raise RuntimeError("Unexpected cPanel application path")
    os.chdir(ROOT)
    subprocess.run([str(VENV / "bin/python"), "-m", "pip", "install", "--disable-pip-version-check",
                    "--only-binary=:all:", "-r", "requirements.txt"], check=True)
    import_settings()
    preflight()
    BACKUP.mkdir(mode=0o700, exist_ok=True)
    old = ROUTE.read_bytes()
    if b"RewriteRule ^ index.php" in old:
        write(BACKUP / "php.htaccess", old)
    if not (BACKUP / "php.htaccess").is_file():
        raise RuntimeError("No verified PHP fallback route")
    # Keep the PHP implementation available only for rollback.
    for name in ("index.php", "affiliate.php", "xtruyen.php"):
        write(API / name, (ROOT / "api" / name).read_bytes(), 0o644)
    route = (ROOT / "scripts/passenger.htaccess").read_text().replace("@ROOT@", str(ROOT)).replace(
        "@PYTHON@", str(VENV / "bin/python"))
    probe(route)
    (ROOT / "tmp").mkdir(exist_ok=True)
    (ROOT / "tmp/restart.txt").touch()
    write(ROUTE, route.encode(), 0o644)
    try:
        verify()
    except BaseException:
        write(ROUTE, (BACKUP / "php.htaccess").read_bytes(), 0o644)
        print("Restored PHP route.", flush=True)
        raise
    print("Python API live.", flush=True)


if __name__ == "__main__":
    activate()
