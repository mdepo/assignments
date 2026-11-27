"""
Pull assignments from a Canvas calendar feed (.ics), send a phone notification
listing what's due today, and write encrypted data for the dashboard.

Environment variables (set as GitHub Actions secrets):
  CANVAS_ICS_URL      - your Canvas "Calendar Feed" link
  NTFY_TOPIC          - your private ntfy topic name
  DASHBOARD_PASSWORD  - password used to encrypt the dashboard data
Optional:
  TIMEZONE            - defaults to America/New_York (Lynn University, Boca Raton)
  NOTIFY              - "auto" (default: once per day, at/after 9 AM local), "always", or "never"
  NOTIFY_HOUR         - defaults to 9
  ICS_FILE            - read a local .ics file instead of the URL (for testing)
"""

import base64
import json
import os
import re
import sys
import urllib.request
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

TZ = ZoneInfo(os.environ.get("TIMEZONE", "America/New_York"))
HERE = os.path.dirname(os.path.abspath(__file__))
OUT_FILE = os.path.join(HERE, "docs", "data.json")
STATE_FILE = os.path.join(HERE, "state.json")  # remembers the last day we notified
DAYS_AHEAD = 14   # how far ahead the dashboard shows
DAYS_BEHIND = 3   # recently-passed items shown on the dashboard
PBKDF2_ITERATIONS = 250_000


# ---------- ICS parsing (Canvas feeds are simple, so no library needed) ----------

def unfold(text):
    """Join folded ICS lines (continuation lines start with a space or tab)."""
    return re.sub(r"\r?\n[ \t]", "", text).splitlines()


def unescape(value):
    return (value.replace("\\n", "\n").replace("\\N", "\n")
                 .replace("\\,", ",").replace("\\;", ";").replace("\\\\", "\\"))


def parse_dt(params, value):
    """Return (aware datetime in TZ, all_day flag)."""
    if "VALUE=DATE" in params or re.fullmatch(r"\d{8}", value):
        d = datetime.strptime(value[:8], "%Y%m%d")
        # Canvas all-day assignments are due at end of day.
        return d.replace(hour=23, minute=59, tzinfo=TZ), True
    if value.endswith("Z"):
        dt = datetime.strptime(value, "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
    else:
        m = re.search(r"TZID=([^;:]+)", params)
        tz = ZoneInfo(m.group(1)) if m else TZ
        dt = datetime.strptime(value[:15], "%Y%m%dT%H%M%S").replace(tzinfo=tz)
    return dt.astimezone(TZ), False


def parse_events(ics_text):
    events, cur = [], None
    for line in unfold(ics_text):
        if line == "BEGIN:VEVENT":
            cur = {}
        elif line == "END:VEVENT":
            if cur is not None:
                events.append(cur)
            cur = None
        elif cur is not None and ":" in line:
            key, value = line.split(":", 1)
            name, _, params = key.partition(";")
            cur[name.upper()] = (params, value)
    return events


def to_assignment(ev):
    uid = ev.get("UID", ("", ""))[1]
    # Canvas assignment UIDs look like "event-assignment-12345";
    # quizzes/discussions with due dates also show up as assignments.
    if "assignment" not in uid.lower():
        return None
    if "DTSTART" not in ev:
        return None
    due, all_day = parse_dt(*ev["DTSTART"])
    summary = unescape(ev.get("SUMMARY", ("", "Untitled"))[1]).strip()
    course = ""
    m = re.match(r"^(.*)\s\[(.+)\]$", summary)  # "Essay 2 [ENG 101 Fall 2026]"
    if m:
        summary, course = m.group(1).strip(), m.group(2).strip()
    url = ev.get("URL", ("", ""))[1]
    return {
        "id": uid,
        "title": summary,
        "course": course,
        "due": due.isoformat(),
        "allDay": all_day,
        "url": url,
    }


def load_ics():
    path = os.environ.get("ICS_FILE")
    if path:
        with open(path, encoding="utf-8") as f:
            return f.read()
    url = os.environ.get("CANVAS_ICS_URL", "").strip()
    if not url:
        sys.exit("CANVAS_ICS_URL is not set.")
    url = url.replace("webcal://", "https://", 1)
    req = urllib.request.Request(url, headers={"User-Agent": "canvas-reminders/1.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read().decode("utf-8", errors="replace")


# ---------- Notification ----------

def fmt_time(a):
    if a["allDay"]:
        return "end of day"
    return datetime.fromisoformat(a["due"]).strftime("%-I:%M %p")


def send_ntfy(today_items, dashboard_url):
    topic = os.environ.get("NTFY_TOPIC", "").strip()
    if not topic:
        print("NTFY_TOPIC not set; skipping notification.")
        return
    if today_items:
        n = len(today_items)
        title = f"{n} assignment{'s' if n != 1 else ''} due today"
        lines = [f"• {a['title']} ({a['course'] or 'Canvas'}) – {fmt_time(a)}" for a in today_items]
        body = "\n".join(lines)
        priority = "high"
        tags = "books"
    else:
        title = "Nothing due today 🎉"
        body = "No Canvas assignments are due today."
        priority = "default"
        tags = "tada"
    headers = {
        "Title": title.encode("utf-8"),
        "Priority": priority,
        "Tags": tags,
    }
    if dashboard_url:
        headers["Click"] = dashboard_url
    req = urllib.request.Request(
        f"https://ntfy.sh/{topic}", data=body.encode("utf-8"), headers=headers, method="POST"
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        print(f"Notification sent ({r.status}): {title}")


# ---------- Encryption for the public dashboard ----------

def encrypt(payload, password):
    salt, iv = os.urandom(16), os.urandom(12)
    key = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt,
                     iterations=PBKDF2_ITERATIONS).derive(password.encode("utf-8"))
    ct = AESGCM(key).encrypt(iv, json.dumps(payload).encode("utf-8"), None)
    b64 = lambda b: base64.b64encode(b).decode()
    return {"v": 1, "iter": PBKDF2_ITERATIONS, "salt": b64(salt), "iv": b64(iv), "data": b64(ct)}


# ---------- Main ----------

def main():
    now = datetime.now(TZ)
    today = now.date()
    assignments = [a for a in (to_assignment(e) for e in parse_events(load_ics())) if a]
    assignments.sort(key=lambda a: a["due"])

    def due_date(a):
        return datetime.fromisoformat(a["due"]).date()

    window = [a for a in assignments
              if today - timedelta(days=DAYS_BEHIND) <= due_date(a) <= today + timedelta(days=DAYS_AHEAD)]
    today_items = [a for a in assignments if due_date(a) == today]
    print(f"{len(assignments)} assignments in feed, {len(today_items)} due today ({today}).")

    password = os.environ.get("DASHBOARD_PASSWORD", "")
    if password:
        payload = {"updated": now.isoformat(), "timezone": str(TZ), "assignments": window}
        os.makedirs(os.path.dirname(OUT_FILE), exist_ok=True)
        with open(OUT_FILE, "w") as f:
            json.dump(encrypt(payload, password), f)
        print(f"Wrote encrypted dashboard data to {OUT_FILE}")
    else:
        print("DASHBOARD_PASSWORD not set; dashboard data not written.")

    mode = os.environ.get("NOTIFY", "auto").lower()
    notify_hour = int(os.environ.get("NOTIFY_HOUR", "9"))
    state = {}
    if os.path.exists(STATE_FILE):
        with open(STATE_FILE) as f:
            state = json.load(f)
    already = state.get("last_notified") == today.isoformat()
    # GitHub's scheduler can run late, so "at or after 9" + "once per day" is safer than "exactly 9".
    if mode == "always" or (mode == "auto" and now.hour >= notify_hour and not already):
        send_ntfy(today_items, os.environ.get("DASHBOARD_URL", ""))
        state["last_notified"] = today.isoformat()
        with open(STATE_FILE, "w") as f:
            json.dump(state, f)
    else:
        print(f"Not notifying (mode={mode}, local hour={now.hour}, already sent today={already}).")


if __name__ == "__main__":
    main()
