"""
Canvas reminders: the part that runs on GitHub.

Every run does three things:
  1. reads your Canvas calendar feed
  2. hands the next mornings' reminders to ntfy, which delivers each one at 9:00 AM
  3. saves the encrypted list that the dashboard shows

Step 2 is why it does not matter when GitHub runs this. GitHub often starts scheduled
jobs hours late, but ntfy holds each message and sends it at the right time. A later run
replaces any message that has not gone out yet, so changes in Canvas still get in.
On a school break, with nothing coming up, there are no reminders until something is posted.

Settings come from environment variables (GitHub Actions secrets):
  CANVAS_ICS_URL      your Canvas "Calendar Feed" link
  DASHBOARD_PASSWORD  the password that opens the dashboard
Optional:
  NTFY_TOPIC          your own ntfy channel name (leave it out to get a private one)
  NOTIFY_HOUR         hour of the daily reminder, 0-23 (default 9)
  TIMEZONE            default America/New_York
  SEND_NOW            "true" also sends today's reminder right away
"""

import base64
import hashlib
import hmac
import http.client
import json
import os
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

TZ = ZoneInfo(os.environ.get("TIMEZONE") or "America/New_York")
HOUR = int(os.environ.get("NOTIFY_HOUR") or 9)
NTFY = (os.environ.get("NTFY_SERVER") or "https://ntfy.sh").rstrip("/")
HERE = os.path.dirname(os.path.abspath(__file__))
DATA_FILE = os.environ.get("DATA_FILE") or os.path.join(HERE, "docs", "data.json")

KEEP_DAYS = 30        # how long past assignments stay on the dashboard
MORNINGS_AHEAD = 3    # ntfy accepts messages up to 3 days early
ITERATIONS = 600_000  # password hashing rounds
MAX_LINES = 12        # longest list in one notification

# The first version printed its channel name in the public README, so that channel is no
# longer private. This is a fingerprint of the name, not the name itself.
RETIRED_CHANNELS = {"00a0c4be9a14189fa457dd42e7c9fd6a646ba456857cab52c6348c5a8d5228c7"}


class Unreachable(Exception):
    """A website did not give a usable answer, even after retrying."""


def http_request(url, body=None, method=None, tries=4, pause=3):
    """Fetch a URL and return the bytes. Retries when the other side is busy or down."""
    reason = "no answer"
    for attempt in range(tries):
        if attempt:
            time.sleep(pause * 2 ** (attempt - 1))
        request = urllib.request.Request(
            url, data=body, method=method, headers={"User-Agent": "canvas-reminders/2.0"})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return response.read()
        except urllib.error.HTTPError as error:
            reason = f"HTTP {error.code}"
            if error.code != 429 and error.code < 500:
                break  # asking again will not change a "no"
        except (OSError, http.client.HTTPException) as error:
            reason = type(error).__name__
    raise Unreachable(reason)  # never include the URL: the feed link is private


# ---------- Reading Canvas ----------

def unescape(value):
    return re.sub(r"\\(.)", lambda m: "\n" if m[1] in "nN" else m[1], value)


def parse_events(raw):
    """Split calendar bytes into events: {"SUMMARY": (parameters, value), ...}"""
    # Long lines are folded: a line break plus one space or tab continues the line before.
    text = re.sub(rb"\r?\n[ \t]", b"", raw).decode("utf-8", errors="replace")
    events, current = [], None
    for line in re.split(r"\r\n|\r|\n", text):
        if line == "BEGIN:VEVENT":
            current = {}
        elif line == "END:VEVENT":
            if current is not None:
                events.append(current)
            current = None
        elif current is not None and ":" in line:
            key, value = line.split(":", 1)
            name, _, params = key.partition(";")
            current.setdefault(name.upper(), (params, value))
    return events


def parse_due(params, value):
    """Return (due time, all-day flag). Canvas marks 11:59 PM deadlines as all-day."""
    value = value.strip()
    if re.fullmatch(r"\d{8}", value):
        return datetime.strptime(value + "2359", "%Y%m%d%H%M").replace(tzinfo=TZ), True
    due = datetime.strptime(value[:15], "%Y%m%dT%H%M%S")
    if value.endswith("Z"):
        return due.replace(tzinfo=timezone.utc).astimezone(TZ), False
    zone = re.search(r'TZID="?([^";:]+)', params)
    try:
        zone = ZoneInfo(zone[1]) if zone else TZ
    except Exception:
        zone = TZ
    return due.replace(tzinfo=zone).astimezone(TZ), False


def split_course(summary):
    """'Essay 2 [ENG 101 - Fall]' -> ('Essay 2', 'ENG 101 - Fall')"""
    text = " ".join(summary.split())
    if text.endswith("]"):
        depth = 0
        for i in range(len(text) - 1, -1, -1):
            depth += (text[i] == "]") - (text[i] == "[")
            if depth == 0:
                return text[:i].strip() or "Untitled", text[i + 1:-1].strip()
    return text or "Untitled", ""


def short_course(name):
    """'BIO 110 A - 2026 Undergraduate Fall Day' -> 'BIO 110'"""
    match = re.match(r"([A-Za-z]{2,5})[\s-]?(\d{3,4}[A-Z]?)\b", name)
    if match:
        return f"{match[1].upper()} {match[2]}"
    return clip(re.split(r"\s+-\s+|:\s", name)[0], 26)


def clip(text, limit):
    if len(text) <= limit:
        return text
    cut = text[:limit - 1]
    if " " in cut[limit // 2:]:
        cut = cut[:cut.rindex(" ")]
    return cut.rstrip(" ,.;:-") + "\u2026"


def tidy(text):
    """Turn Canvas's plain-text description into a short, readable preview."""
    link = r"\s*\(https?://[^)\s]+\)"
    text = text.replace("\xa0", " ")
    text = re.sub(r"\[[^\]\n]*\.(?:png|jpe?g|gif|heic|webp|svg)\]" + link, "", text, flags=re.I)
    text = re.sub(r"\[\s*\]" + link, "", text)
    text = re.sub(r"\[([^\]\n]+)\]" + link, r"\1", text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\s*\n\s*", "\n", text)
    return clip(text.strip(" `\n"), 300)


def direct_link(url):
    """Canvas links to its calendar page. Point straight at the assignment instead."""
    match = re.match(
        r"(https://[^/]+)/calendar\?(?:.*&)?include_contexts=course_(\d+)\b.*#assignment_(\d+)$", url)
    if match:
        return f"{match[1]}/courses/{match[2]}/assignments/{match[3]}"
    return url if url.startswith("https://") else ""


def to_item(event):
    """Turn one calendar event into the record the dashboard uses, or None to skip it."""
    field = lambda name: event.get(name, ("", ""))[1].strip()
    uid = field("UID")
    if not uid or "DTSTART" not in event:
        return None
    try:
        due, all_day = parse_due(*event["DTSTART"])
    except ValueError:
        return None
    title, course = split_course(unescape(field("SUMMARY")))
    if "include_contexts=user_" in field("URL"):
        course = "Personal"
    return {
        "id": uid,
        "kind": "assignment" if "assignment" in uid.lower() else "event",
        "title": clip(title, 160),
        "course": course,
        "code": short_course(course),
        "due": due.isoformat(),
        "allDay": all_day,
        "url": direct_link(field("URL")),
        "about": tidy(unescape(field("DESCRIPTION"))),
    }


def read_canvas(now):
    """Return every item from the feed, soonest first."""
    path = os.environ.get("ICS_FILE")  # a saved feed, for testing
    if path:
        with open(path, "rb") as file:
            raw = file.read()
    else:
        raw = http_request(feed_link())
    if b"BEGIN:VCALENDAR" not in raw:
        raise Unreachable("the answer was not a calendar")
    items = {}
    for event in parse_events(raw):
        item = to_item(event)
        if item and when(item) > now - timedelta(days=KEEP_DAYS):
            items[item["id"]] = item
    items = sorted(items.values(), key=lambda i: (when(i), i["title"]))
    # Two sections of one course (a lecture and its lab) need more than "BIO 110".
    names = {}
    for item in items:
        names.setdefault(item["code"], set()).add(item["course"])
    for item in items:
        if len(names[item["code"]]) > 1:
            item["code"] = clip(re.split(r"\s+-\s+", item["course"])[0], 26)
    return items


def feed_link():
    link = os.environ.get("CANVAS_ICS_URL", "").strip()
    return re.sub(r"^webcal://", "https://", link)


# ---------- Dates ----------

def when(item):
    return datetime.fromisoformat(item["due"])


def due_day(item):
    """The day an item belongs to. Due at exactly midnight means the end of the day before."""
    return (when(item) - timedelta(minutes=1)).date()


def send_time(day):
    return datetime(day.year, day.month, day.day, HOUR, tzinfo=TZ)


def seconds_until(moment, now):
    return moment.timestamp() - now.timestamp()


def clock(moment):
    text = moment.strftime("%-I:%M %p")
    return "midnight" if text == "12:00 AM" else text


def day_name(day, today):
    if day == today:
        return "today"
    if day == today + timedelta(days=1):
        return "tomorrow"
    return day.strftime("%a, %b %-d")


# ---------- Reminders ----------

def messages(raw):
    """The messages in ntfy's answer (one JSON object per line)."""
    for line in raw.decode("utf-8", errors="replace").splitlines():
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if message.get("event") == "message":
            yield message


def compose(day, items, read_at=None, stale_since=None):
    """Write the reminder for one morning. Returns (title, text, emoji tag, priority)."""
    read_at = read_at or send_time(day)
    tomorrow = day + timedelta(days=1)
    work = [i for i in items if i["kind"] == "assignment"]
    today = [i for i in work if due_day(i) == day and when(i) >= read_at]
    # The next reminder would come too late for these.
    early = [i for i in work if due_day(i) == tomorrow
             and when(i) <= send_time(tomorrow) + timedelta(hours=1)]

    parts = []
    if today:
        title = f"{len(today)} assignment{'' if len(today) == 1 else 's'} due today"
        parts.append(bullets(today))
    else:
        title = "Due early tomorrow" if early else "Nothing due today"
    if early:
        parts.append(("Due early tomorrow:\n" if today else "") + bullets(early))
    if not today:
        later = [i for i in work if due_day(i) > day and i not in early]
        if later:
            nxt = later[0]
            parts.append(f"Next up: {name(nxt)}, {day_name(due_day(nxt), day)}")
        elif not early:
            parts.append("Nothing else is on your Canvas calendar right now.")
    if stale_since:
        parts.append("Canvas hasn't answered since "
                     f"{stale_since.strftime('%a, %b %-d')}, so this may be out of date.")
    busy = bool(today or early)
    return title, "\n\n".join(parts), "books" if busy else "white_check_mark", 4 if busy else 3


def name(item):
    title = clip(item["title"], 80)
    return f"{title} ({item['code']})" if item["code"] else title


def bullets(items):
    lines = [f"\u2022 {name(i)}, {clock(when(i))}" for i in items[:MAX_LINES]]
    if len(items) > MAX_LINES:
        lines.append(f"and {len(items) - MAX_LINES} more")
    return "\n".join(lines)


def publish(channel, slot, message, link="", at=None):
    """Send a notification, or hold it until `at`. The same slot replaces the held one."""
    title, text, tag, priority = message
    body = {"topic": channel, "sequence_id": slot, "title": title, "message": text,
            "tags": [tag], "priority": priority}
    if link:
        # A button, not a tap target: on an iPhone a tap would open Safari, which keeps its own
        # password and checkmarks apart from the Home Screen app.
        body["actions"] = [{"action": "view", "label": "Open my list", "url": link}]
    if at:
        body["delay"] = str(int(at.timestamp()))
    http_request(NTFY + "/", json.dumps(body).encode("utf-8"))


def schedule_mornings(channel, items, now, link="", stale_since=None, held=False):
    """Hand ntfy the next mornings' reminders. `held` says that earlier ones may be waiting there.
    Returns (when the next one goes out, whether ntfy took everything)."""
    upcoming, accepted = None, True
    for offset in range(MORNINGS_AHEAD + 1):
        day = now.date() + timedelta(days=offset)
        at = send_time(day)
        # Too close and a held message may already be on its way; past 3 days ntfy says no.
        if not 90 < seconds_until(at, now) < MORNINGS_AHEAD * 86400 - 600:
            continue
        ahead = any(i["kind"] == "assignment" and when(i) > at for i in items)
        try:
            if ahead or stale_since:
                publish(channel, f"morning-{day}", compose(day, items, None, stale_since), link, at)
                upcoming = upcoming or at
            elif held:  # nothing left to remind you of
                http_request(f"{NTFY}/{channel}/morning-{day}", method="DELETE")
        except Unreachable as problem:
            accepted = False
            print(f"::warning::ntfy did not accept the reminder for {day}: {problem}")
    return upcoming, accepted


def catch_up(channel, items, now, link=""):
    """If this morning's reminder never went out and something is due, send it now."""
    day = now.date()
    if not 0 <= -seconds_until(send_time(day), now) < 11 * 3600:
        return False
    message = compose(day, items, now)
    if message[2] != "books":
        return False
    raw = http_request(f"{NTFY}/{channel}/json?poll=1&since=12h&scheduled=1")
    if any(m.get("sequence_id") == f"morning-{day}" for m in messages(raw)):
        return False
    publish(channel, f"morning-{day}", message, link)
    return True


def phone_connected(channel):
    """True once the channel holds a message this script didn't send: the test from the ntfy app."""
    raw = http_request(f"{NTFY}/{channel}/json?poll=1&since=12h")
    return any(not re.match(r"now$|morning-", m.get("sequence_id") or "") for m in messages(raw))


def point_to_new_channel(old, connected, waiting, upcoming, now, link):
    """The old channel is no longer private, so it only gets a nudge without any details: once
    right away, then each morning that has a reminder, until the phone is connected to the new
    channel. Returns the day of the latest nudge."""
    if connected:
        if waiting and waiting >= now.date().isoformat():
            http_request(f"{NTFY}/{old}/moved-{waiting}", method="DELETE")
        return None
    message = ("Your homework reminders have moved",
               "Open your dashboard and follow the 3 steps to connect your new private channel. "
               "Already done? Tap the three dots here, then Unsubscribe.", "bell", 4)
    if waiting is None and 8 <= now.hour < 22:
        publish(old, "moved-now", message, link)
        waiting = now.date().isoformat()
    if upcoming and seconds_until(upcoming, now) > 90:
        waiting = upcoming.date().isoformat()
        publish(old, f"moved-{waiting}", message, link, upcoming)
    return waiting


def private_name(purpose):
    """A channel name nobody can guess. It is always the same for the same Canvas link."""
    digest = hmac.new(feed_link().encode(), f"canvas-reminders/{purpose}".encode(), hashlib.sha256)
    return "hw-" + base64.b32encode(digest.digest()).decode().lower()[:16]


# ---------- The encrypted dashboard file ----------

def tidy_password(text):
    """Phones add capital letters, spaces and curly quotes on their own, so none of those count.
    The dashboard tidies what you type in exactly the same way."""
    text = unicodedata.normalize("NFKC", text)
    text = re.sub("[\u2018\u2019]", "'", text)
    text = re.sub("[\u201c\u201d]", '"', text)
    text = re.sub("[-\u2013\u2014]+", "-", text)
    return "".join(text.split()).lower()


def derive_key(password, salt, iterations):
    return PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt,
                      iterations=iterations).derive(password.encode("utf-8"))


def b64(data):
    return base64.b64encode(data).decode()


def open_file(password):
    """Return (last run's data, key, salt). The key stays the same from run to run, so the
    dashboard has to ask for the password only once."""
    try:
        with open(DATA_FILE, encoding="utf-8") as file:
            sealed = json.load(file)
        salt = base64.b64decode(sealed["salt"])
        key = derive_key(password, salt, int(sealed["iter"]))
        last = json.loads(AESGCM(key).decrypt(
            base64.b64decode(sealed["iv"]), base64.b64decode(sealed["data"]), None))
        if sealed.get("v") == 2 and sealed["iter"] == ITERATIONS:
            return last, key, salt
    except (OSError, KeyError, ValueError, TypeError, InvalidTag):
        last = {}  # first run, or the password was changed
    salt = os.urandom(16)
    return last, derive_key(password, salt, ITERATIONS), salt


def save_file(data, key, salt):
    iv = os.urandom(12)
    plain = json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    sealed = {"v": 2, "at": data["updated"], "iter": ITERATIONS, "salt": b64(salt), "iv": b64(iv),
              "data": b64(AESGCM(key).encrypt(iv, plain, None))}
    os.makedirs(os.path.dirname(DATA_FILE), exist_ok=True)
    with open(DATA_FILE + ".tmp", "w", encoding="utf-8") as file:
        json.dump(sealed, file)
    os.replace(DATA_FILE + ".tmp", DATA_FILE)


def note_changes(items, last, now):
    """Remember which items are new and which had their due date moved."""
    if last.get("v") != 2:
        return  # nothing to compare with yet
    before = {i["id"]: i for i in last.get("assignments", [])}
    for item in items:
        old = before.get(item["id"])
        if old is None:
            item["added"] = now.isoformat()
            continue
        for field in ("added", "was", "moved"):
            if field in old:
                item[field] = old[field]
        if old["due"] != item["due"]:
            item["was"], item["moved"] = old["due"], now.isoformat()


# ---------- One run ----------

def run(now):
    as_typed = os.environ.get("DASHBOARD_PASSWORD", "")
    password = tidy_password(as_typed)
    if not password or not (feed_link() or os.environ.get("ICS_FILE")):
        sys.exit("Add CANVAS_ICS_URL and DASHBOARD_PASSWORD under "
                 "Settings > Secrets and variables > Actions.")
    link = os.environ.get("DASHBOARD_URL", "")
    last, key, salt = open_file(password)
    if not last and as_typed != password:
        last = open_file(as_typed)[0]  # locked by an earlier version of this script
    if not last and os.path.exists(DATA_FILE):
        print("The password is new, so each device will ask for it once.")

    # 1. Canvas. If it is down, keep using the last list we got.
    checked, stale_since = now, None
    try:
        items = read_canvas(now)
        note_changes(items, last, now)
        print(f"Canvas answered: {len(items)} items.")
    except Unreachable as problem:
        print(f"::warning::Could not read the Canvas feed ({problem}). Using the last list.")
        if not last:
            sys.exit("There is no earlier list to fall back on. Check the CANVAS_ICS_URL secret.")
        checked = datetime.fromisoformat(last.get("checked") or last["updated"])
        items = [dict(i, kind=i.get("kind", "assignment"),
                      code=i.get("code") or short_course(i.get("course", "")))
                 for i in last.get("assignments", []) if when(i) > now - timedelta(days=KEEP_DAYS)]
        if now - checked > timedelta(hours=24):
            stale_since = checked

    # 2. Reminders.
    chosen = os.environ.get("NTFY_TOPIC", "").strip()
    retired = hashlib.sha256(chosen.encode()).hexdigest() in RETIRED_CHANNELS
    channel = chosen if chosen and not retired else last.get("topic") or private_name("reminders")
    upcoming, accepted = schedule_mornings(
        channel, items, now, link, stale_since, held=bool(last.get("reminder")))
    if upcoming:
        print("Next reminder is set.")
    elif accepted:
        print("Nothing is coming up, so no reminder is waiting.")
    elif last.get("reminder"):
        earlier = datetime.fromisoformat(last["reminder"])
        if seconds_until(earlier, now) > 0:
            upcoming = earlier  # ntfy still holds the one from an earlier run
    connected = bool(last.get("connected")) and last.get("topic") == channel
    waiting = last.get("nudge")
    try:
        if os.environ.get("SEND_NOW") == "true":
            publish(channel, "now", compose(now.date(), items, now, stale_since), link)
        elif catch_up(channel, items, now, link):
            print("This morning's reminder had not gone out, so it was sent now.")
        connected = connected or phone_connected(channel)
        if retired:
            waiting = point_to_new_channel(chosen, connected, waiting, upcoming, now, link)
    except Unreachable as problem:
        print(f"::warning::ntfy did not answer: {problem}")

    # 3. The dashboard.
    save_file({
        "v": 2,
        "updated": now.isoformat(),
        "checked": checked.isoformat(),
        "timezone": TZ.key,
        "hour": HOUR,
        "assignments": items,
        "topic": channel,
        "connected": connected,
        "moved": retired,
        "reminder": upcoming.isoformat() if upcoming else None,
        "nudge": waiting,
    }, key, salt)
    print("Saved the dashboard data.")


if __name__ == "__main__":
    run(datetime.now(TZ))
