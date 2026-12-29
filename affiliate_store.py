"""Admin and public banner storage compatible with web_read_data."""
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from email import policy
from email.parser import BytesParser
from io import BytesIO
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
import time
from urllib.parse import urlsplit

SLOTS = {"sidebar": "Cột phải trang chủ", "guide": "Dưới Mẹo (cột hướng dẫn)",
         "footer": "Cuối trang chủ", "rail": "Cột trái (chỉ màn hình rất rộng)"}
IMAGE = re.compile(r"/api/affiliate/image/([a-f0-9]{32}\.(jpg|png|webp|gif))")
LIMIT = 3 * 1024 * 1024
STORE = "affiliate-banners.json"
PREVIOUS = "affiliate-banners.prev.json"


def directory():
    return Path(os.environ.get("AFFILIATE_DATA_DIR") or Path.home() / "web_read_data")


def https(url):
    parts = urlsplit(url)
    if (parts.scheme != "https" or not parts.hostname or parts.username is not None
            or len(url) > 2000 or re.search(r'[\s\\\x00-\x1f\x7f]', url)):
        raise ValueError("Link phải bắt đầu bằng https://")


def clean(item):
    if not isinstance(item, dict) or str(item.get("slot")) not in SLOTS:
        raise ValueError("Vị trí banner không hợp lệ")
    key = str(item.get("id", "")).lower()
    href = str(item.get("href", "")).strip()
    https(href)
    image = str(item.get("image") or "").strip()
    if image and not IMAGE.fullmatch(image):
        https(image)
    start, end = [str(item.get(k) or "").strip() for k in ("startAt", "endAt")]
    for value in (start, end):
        if value and date.fromisoformat(value).isoformat() != value:
            raise ValueError("Ngày phải có dạng YYYY-MM-DD")
    if end and end < start:
        raise ValueError("Ngày kết thúc trước ngày bắt đầu")
    fields = {"title": 120, "description": 300, "buttonText": 40, "note": 200}
    text = {k: re.sub(r"[\x00-\x1f\x7f]+", " ", str(item.get(k) or "")).strip()[:n] for k, n in fields.items()}
    return dict(text, id=key if re.fullmatch("[a-z0-9]{1,32}", key) else secrets.token_hex(8),
                enabled=item.get("enabled") not in (False, 0, "0", "false"), slot=item["slot"],
                startAt=start, endAt=end, href=href, image=image)


def load():
    path = directory() / STORE
    if not path.is_file():
        path = Path(__file__).with_name(STORE)
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    banners = []
    for item in data["banners"]:
        try:
            banners.append(clean(item))
        except ValueError:
            continue
    return dict(banners=banners, updatedAt=data.get("updatedAt", ""), updatedBy=data.get("updatedBy", ""))


def public():
    today = datetime.now(timezone(timedelta(hours=7))).date().isoformat()
    return [{k: row[k] for k in ("id", "slot", "title", "description", "buttonText", "href", "image")}
            for row in load()["banners"] if row["enabled"] and row["startAt"] <= today
            and (not row["endAt"] or row["endAt"] >= today)]


@contextmanager
def locked(root):
    root.mkdir(mode=0o750, parents=True, exist_ok=True)
    with (root / ".affiliate.lock").open("a+b") as stream:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(stream.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX)
        yield


def atomic(path, content):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        tmp = Path(stream.name)
        stream.write(content)
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def save(payload, email):
    items = payload.get("banners")
    if not isinstance(items, list) or len(items) > 100:
        raise ValueError("Danh sách không hợp lệ hoặc quá 100 banner")
    rows = [clean(item) for item in items]
    ids = set()
    for row in rows:
        while row["id"] in ids:
            row["id"] = secrets.token_hex(8)
        ids.add(row["id"])
    root = directory()
    with locked(root):
        old = load()
        if old["updatedAt"] != payload.get("baseUpdatedAt", ""):
            return None
        path = root / STORE
        if path.exists():
            atomic(root / PREVIOUS, path.read_bytes())
        stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ#") + secrets.token_hex(3)
        data = dict(banners=rows, updatedAt=stamp, updatedBy=email)
        atomic(path, json.dumps(data, ensure_ascii=False, indent=2).encode())
        used = {r["image"] for r in rows + old["banners"]}
        for file in (root / "affiliate-images").glob("*"):
            url = "/api/affiliate/image/" + file.name
            if IMAGE.fullmatch(url) and url not in used and file.is_file() and file.stat().st_mtime < time.time()-86400:
                file.unlink(missing_ok=True)
        return data


def upload(content_type, body):
    from PIL import Image

    if not content_type.lower().startswith("multipart/form-data") or re.search(r"[\r\n]", content_type):
        raise ValueError("Chưa nhận được file ảnh")
    message = BytesParser(policy=policy.default).parsebytes(
        ("Content-Type: " + content_type + "\r\n\r\n").encode() + body)
    part = next((p for p in message.iter_parts() if p.get_param("name", header="content-disposition") == "image"), None)
    raw = part.get_payload(decode=True) if part else None
    if not raw or len(raw) > LIMIT:
        raise ValueError("Cần chọn ảnh tối đa 3 MB")
    try:
        with Image.open(BytesIO(raw), formats=("JPEG", "PNG", "GIF", "WEBP")) as img:
            ext = "jpg" if img.format == "JPEG" else img.format.lower()
            if max(img.size) > 6000:
                raise ValueError("Kích thước ảnh tối đa 6000px mỗi chiều")
            img.verify()
    except (OSError, SyntaxError, Image.DecompressionBombError) as exc:
        raise ValueError("Chỉ nhận ảnh JPG, PNG, WebP hoặc GIF hợp lệ") from exc
    folder = directory() / "affiliate-images"
    folder.mkdir(parents=True, exist_ok=True, mode=0o750)
    name = secrets.token_hex(16) + "." + ext
    atomic(folder / name, raw)
    return "/api/affiliate/image/" + name
