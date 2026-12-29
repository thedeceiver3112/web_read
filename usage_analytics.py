"""Same event keys, UTC dates and Vietnam time slots as the original reports."""
import hashlib
import hmac
import re
from datetime import datetime, timedelta, timezone

THEMES = set("""googlesheets googledocs excel vscode photoshop blender linkedin autocad zalo
figma canva powerpoint thuvienphapluat premiere claude chatgpt teams revit misa capcut sap
gmail outlook jira slack workflow indesign""".split())


def record(connection, secret, payload, user_id):
    kind = payload.get("eventType")
    if kind not in ("visit", "theme_view", "identify"):
        raise ValueError("Loại sự kiện thống kê không hợp lệ")
    theme = str(payload.get("theme", "")) if kind == "theme_view" else ""
    if kind == "theme_view" and theme not in THEMES:
        raise ValueError("Giao diện thống kê không hợp lệ")
    path = str(payload.get("path", "/"))[:255]
    if not path.startswith("/"):
        path = "/"

    def digest(value):
        return hmac.new(secret.encode(), value.encode(), hashlib.sha256).hexdigest()

    ids = [str(payload.get(key, "")) for key in ("visitorId", "sessionId")]
    if not all(re.fullmatch(r"[a-zA-Z0-9_-]{16,128}", value) for value in ids):
        raise ValueError("Mã phiên thống kê không hợp lệ")
    visitor, session = map(digest, ids)
    event = digest("|".join([kind, visitor, session, theme]))
    try:
        with connection.cursor() as cursor:
            cursor.execute("""INSERT INTO analytics_events
                (event_key,visitor_hash,session_hash,user_id,event_type,theme,path,occurred_at)
                VALUES (%s,%s,%s,%s,%s,%s,%s,UTC_TIMESTAMP())
                ON DUPLICATE KEY UPDATE user_id=COALESCE(user_id,VALUES(user_id))""",
                           (event, visitor, session, user_id, kind, theme, path))
            inserted = cursor.rowcount == 1
            if user_id is not None:
                cursor.execute("UPDATE analytics_events SET user_id=%s WHERE visitor_hash=%s AND user_id IS NULL",
                               (user_id, visitor))
        connection.commit()
        return inserted
    except Exception:
        connection.rollback()
        raise


SLOTS = [
    ("morning", "Buổi sáng", "🌅", 6, 11),
    ("afternoon", "Buổi chiều", "☀️", 12, 17),
    ("evening", "Buổi tối", "🌆", 18, 23),
    ("night", "Đêm / Khuya", "🌙", 0, 5),
    ("office", "Giờ làm việc", "💼", 8, 16),
]


def summary(connection, days):
    if days not in (7, 30, 90):
        raise ValueError("Khoảng thời gian chỉ hỗ trợ 7, 30 hoặc 90 ngày")
    now = datetime.now(timezone.utc)
    start = now.date() - timedelta(days=days - 1)
    metrics = """COALESCE(SUM(event_type='visit'),0) AS visits,
        COUNT(DISTINCT CASE WHEN event_type='visit' THEN visitor_hash END) AS uniqueVisitors,
        COUNT(DISTINCT CASE WHEN event_type='visit' THEN session_hash END) AS sessions,
        COUNT(DISTINCT CASE WHEN user_id IS NOT NULL THEN user_id END) AS authenticatedUsers"""
    totals = "COUNT(*) AS visits, COUNT(DISTINCT visitor_hash) AS uniqueVisitors"
    local_day = "DATE(DATE_ADD(occurred_at, INTERVAL 7 HOUR))"
    hour = "HOUR(DATE_ADD(occurred_at, INTERVAL 7 HOUR))"
    slot = f"""CASE WHEN {hour}<6 THEN 'night' WHEN {hour}<12 THEN 'morning'
               WHEN {hour}<18 THEN 'afternoon' ELSE 'evening' END"""
    with connection.cursor() as cursor:
        # Only static SQL fragments are passed to rows.
        def rows(columns, tail=""):
            cursor.execute(f"SELECT {columns} FROM analytics_events WHERE occurred_at >= %s {tail}", (start,))
            return [{("key" if k == "slot_key" else k): str(v) if k in ("date", "theme", "slot_key") else int(v)
                     for k, v in row.items()} for row in cursor.fetchall()]

        overall = rows(metrics + ", COALESCE(SUM(event_type='theme_view'),0) AS themeViews")[0]
        daily = {r["date"]: r for r in rows("DATE(occurred_at) AS date," + metrics, "GROUP BY DATE(occurred_at)")}
        by_theme = "theme, COUNT(*) AS views, COUNT(DISTINCT visitor_hash) AS uniqueVisitors"
        theme_filter = "AND event_type='theme_view' AND theme<>'' GROUP BY "
        themes = rows(by_theme, theme_filter + "theme ORDER BY views DESC,theme")
        daily_themes = rows("DATE(occurred_at) AS date," + by_theme,
                            theme_filter + "DATE(occurred_at),theme ORDER BY date DESC,views DESC,theme")
        visits = "AND event_type='visit' "
        by_hour = f"{hour} AS hour, {totals}"
        hourly = {r["hour"]: r for r in rows(by_hour, visits + f"GROUP BY {hour}")}
        daily_hourly = rows(f"{local_day} AS date, {by_hour}",
                            visits + f"GROUP BY {local_day}, {hour} ORDER BY date DESC, hour")
        slots = {}
        daily_slots = []
        for expr, condition in ((slot, ""), ("'office'", f"AND {hour} BETWEEN 8 AND 16 ")):
            cols = f"{expr} AS slot_key, {totals}"
            where = visits + condition
            for row in rows(cols, where + "GROUP BY slot_key"):
                slots[row["key"]] = row
            daily_slots.extend(rows(f"{local_day} AS date, {cols}", where + f"GROUP BY {local_day}, slot_key"))
    empty = dict(visits=0, uniqueVisitors=0)
    dates = [(start + timedelta(days=i)).isoformat() for i in range(days)]
    return dict(ok=True, rangeDays=days, timezone="UTC", hourlyTimezone="UTC+7", generatedAt=now.isoformat(),
                summary=overall, themes=themes, dailyThemes=daily_themes, dailyHourly=daily_hourly,
                dailyTimeSlots=daily_slots,
                daily=[daily.get(d, dict(date=d, sessions=0, authenticatedUsers=0, **empty)) for d in dates],
                hourly=[hourly.get(h, dict(hour=h, **empty)) for h in range(24)],
                timeSlots=[dict(label=label, icon=icon, startHour=a, endHour=b,
                                hours=f"{a:02d}:00–{b+1:02d}:00",
                                **slots.get(key, dict(key=key, **empty))) for key, label, icon, a, b in SLOTS])
