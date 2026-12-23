"""Run with:  python -m unittest discover tests

Uses a stand-in for ntfy and for the clock, so nothing leaves this computer.
All course names are made up.
"""
import hashlib
import json
import os
import sys
import tempfile
import threading
import unittest
from datetime import date, datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import fetch_assignments as app  # noqa: E402

ET = ZoneInfo("America/New_York")
OLD = "old-public-channel"


def et(*args):
    return datetime(*args, tzinfo=ET)


class FakeNtfy:
    """Behaves like ntfy: holds delayed messages, replaces them by sequence ID, lists them."""

    def __init__(self):
        self.now, self.held, self.sent, self.fail, self.calls = 0, [], [], 0, 0
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, code, body=b"{}"):
                self.send_response(code)
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                fake.calls += 1
                body = self.rfile.read(int(self.headers["Content-Length"]))
                if fake.fail:
                    fake.fail -= 1
                    return self.reply(429)
                m = json.loads(body)
                at = int(m["delay"]) if "delay" in m else fake.now
                if "delay" in m and not 10 <= at - fake.now <= 3 * 86400:
                    return self.reply(400)
                if len(m["message"].encode()) > 4096:
                    return self.reply(413)
                m["time"] = at
                fake.held = [h for h in fake.held
                             if (h["topic"], h["sequence_id"]) != (m["topic"], m["sequence_id"])]
                (fake.held if "delay" in m else fake.sent).append(m)
                self.reply(200)

            def do_DELETE(self):
                _, topic, slot = self.path.split("/")
                fake.held = [h for h in fake.held if (h["topic"], h["sequence_id"]) != (topic, slot)]
                self.reply(200)

            def do_GET(self):
                url = urlparse(self.path)
                topic = url.path.split("/")[1]
                rows = [m for m in fake.sent if m["topic"] == topic and m["time"] > fake.now - 43200]
                if "scheduled" in parse_qs(url.query):
                    rows += [m for m in fake.held if m["topic"] == topic]
                self.reply(200, "\n".join(json.dumps(dict(m, event="message")) for m in rows).encode())

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True).start()

    def advance(self, moment):
        """Move the clock, delivering whatever comes due on the way."""
        self.now = moment.timestamp()
        due = sorted((m for m in self.held if m["time"] <= self.now), key=lambda m: m["time"])
        self.held = [m for m in self.held if m["time"] > self.now]
        self.sent += due


def feed(*events):
    """Build a Canvas-style calendar. Each event: (uid, start, title, extra lines)"""
    out = ["BEGIN:VCALENDAR", "VERSION:2.0"]
    for uid, start, title, *extra in events:
        out += ["BEGIN:VEVENT", f"UID:{uid}", start, f"SUMMARY:{title}", *extra, "END:VEVENT"]
    return ("\r\n".join(out + ["END:VCALENDAR"]) + "\r\n").encode()


def all_day(day):
    return f"DTSTART;VALUE=DATE;VALUE=DATE:{day:%Y%m%d}"


def timed(moment):
    return f"DTSTART:{moment.astimezone(timezone.utc):%Y%m%dT%H%M%SZ}"


BIO = "BIO 110 A - 2026 Undergraduate Fall Day"
ENG = "ENG 101 C - 2026 Undergraduate Fall Session D"


class Base(unittest.TestCase):
    def setUp(self):
        self.ntfy = FakeNtfy()
        self.dir = tempfile.TemporaryDirectory()
        self.ics = os.path.join(self.dir.name, "feed.ics")
        self.env = {"DASHBOARD_PASSWORD": "correct horse", "ICS_FILE": self.ics,
                    "CANVAS_ICS_URL": "https://school.example/feeds/calendars/user_abc.ics",
                    "DASHBOARD_URL": "https://someone.example/assignments/"}
        for key in ("NTFY_TOPIC", "SEND_NOW"):
            os.environ.pop(key, None)
        os.environ.update(self.env)
        app.NTFY, app.DATA_FILE = self.ntfy.url, os.path.join(self.dir.name, "docs", "data.json")
        app.ITERATIONS = 1000  # keep the tests quick
        app.RETIRED_CHANNELS = {hashlib.sha256(OLD.encode()).hexdigest()}
        self._sleep, app.time.sleep = app.time.sleep, lambda s: None
        self._print, app.print = print, lambda *a: None

    def tearDown(self):
        app.time.sleep = self._sleep
        self.ntfy.server.shutdown()
        self.ntfy.server.server_close()
        self.dir.cleanup()

    def write(self, *events):
        with open(self.ics, "wb") as file:
            file.write(feed(*events))

    def run_at(self, moment):
        self.ntfy.advance(moment)
        app.run(moment)
        return self.data()

    def data(self):
        return app.open_file("correcthorse")[0]  # the script tidies "correct horse" to this

    def send_phone_test(self, at):
        """What "Send test notification" in the ntfy app does. The app gives it no sequence ID."""
        self.ntfy.advance(at)
        self.ntfy.sent.append({"topic": self.data()["topic"], "time": at.timestamp(), "priority": 2,
                               "title": "Test: You can set a title if you like", "message": "This is a test"})

    def mornings(self, topic=None):
        topic = topic or self.data()["topic"]
        return [m for m in self.ntfy.sent
                if m["topic"] == topic and m.get("sequence_id", "").startswith("morning-")]


class Parsing(Base):
    def items(self, *events, now=et(2026, 12, 1, 12)):
        self.write(*events)
        return app.read_canvas(now)

    def test_eleven_fifty_nine_deadline(self):
        item, = self.items(("event-assignment-1", all_day(date(2026, 12, 10)), f"Essay [{ENG}]"))
        self.assertEqual(item["due"], "2026-12-10T23:59:00-05:00")
        self.assertTrue(item["allDay"])
        self.assertEqual((item["title"], item["code"], item["kind"]), ("Essay", "ENG 101", "assignment"))

    def test_timed_deadline_is_shown_in_eastern(self):
        item, = self.items(("event-assignment-1", "DTSTART:20261210T230000Z", f"Paper [{BIO}]"))
        self.assertEqual(item["due"], "2026-12-10T18:00:00-05:00")
        item, = self.items(("event-assignment-1", "DTSTART;VALUE=DATE-TIME:20261210T230000Z", "Paper"))
        self.assertEqual(item["due"], "2026-12-10T18:00:00-05:00")  # the old version read this as 11:59 PM
        item, = self.items(("event-assignment-1", "DTSTART;TZID=America/Chicago:20261210T080000", "Paper"))
        self.assertEqual(item["due"], "2026-12-10T09:00:00-05:00")

    def test_titles_with_brackets_commas_and_odd_spacing(self):
        for summary, title, course in [
            (r"Quiz\, Ch. 5 [part 2] [%s]" % BIO, "Quiz, Ch. 5 [part 2]", BIO),
            ("  Lab   report [BIO 110 [Honors] - 2026]", "Lab report", "BIO 110 [Honors] - 2026"),
            (r"Read A\;B \\n notes [%s]" % ENG, r"Read A;B \n notes", ENG),
            ("No course here", "No course here", ""),
            (f"[{BIO}]", "Untitled", BIO),
        ]:
            item, = self.items(("event-assignment-1", all_day(date(2026, 12, 10)), summary))
            self.assertEqual((item["title"], item["course"]), (title, course))

    def test_folded_lines_and_unusual_line_breaks(self):
        raw = feed(("event-assignment-1", all_day(date(2026, 12, 10)),
                    f"Caf\u00e9 na\u00efve [{BIO}]", "DESCRIPTION:one\u2028SUMMARY:not a title"))
        accent = raw.index("\u00e9".encode())
        raw = raw[:accent + 1] + b"\r\n " + raw[accent + 1:]  # folded in the middle of a letter
        with open(self.ics, "wb") as file:
            file.write(raw)
        item, = app.read_canvas(et(2026, 12, 1, 12))
        self.assertEqual(item["title"], "Caf\u00e9 na\u00efve")

    def test_links_go_straight_to_the_assignment(self):
        url = ("URL;VALUE=URI:https://school.example/calendar?include_contexts=course_77"
               "&month=12&year=2026#assignment_1234")
        item, = self.items(("event-assignment-1234", all_day(date(2026, 12, 10)), "Essay", url))
        self.assertEqual(item["url"], "https://school.example/courses/77/assignments/1234")
        self.assertEqual(app.direct_link("https://school.example/calendar?x=1#calendar_event_5"),
                         "https://school.example/calendar?x=1#calendar_event_5")
        self.assertEqual(app.direct_link("javascript:alert(1)"), "")

    def test_course_names(self):
        for name, code in [("MUS 205 A - 2026 Undergraduate Fall", "MUS 205"), ("CHEM-1010L Lab", "CHEM 1010L"),
                           ("Writing Center: Fall", "Writing Center"), ("", ""),
                           ("First-Year Seminar on Reading and Research", "First-Year Seminar on\u2026")]:
            self.assertEqual(app.short_course(name), code)
        items = self.items(
            ("event-assignment-1", all_day(date(2026, 12, 10)), "Lecture quiz [BIO 110 A - 2026 Fall]"),
            ("event-assignment-2", all_day(date(2026, 12, 11)), "Lab quiz [BIO 110 L - 2026 Fall]"))
        self.assertEqual([i["code"] for i in items], ["BIO 110 A", "BIO 110 L"])

    def test_description_preview(self):
        text = (r"DESCRIPTION:[photo.png] (https://x.example/1)\n\nWatch\, then answer. [Link to film]"
                r" (https://x.example/2)\n \n\nDone.")
        item, = self.items(("event-assignment-1", all_day(date(2026, 12, 10)), "Film", text))
        self.assertEqual(item["about"], "Watch, then answer. Link to film\nDone.")
        item, = self.items(("event-assignment-1", all_day(date(2026, 12, 10)), "Film", "DESCRIPTION:" + "word " * 200))
        self.assertLessEqual(len(item["about"]), 300)
        self.assertTrue(item["about"].endswith("word\u2026"))

    def test_calendar_events_and_broken_entries(self):
        items = self.items(
            ("event-calendar-event-9", all_day(date(2026, 12, 7)), f"Club meeting [{BIO}]"),
            ("event-assignment-3", "DTSTART:garbage", "Broken"),
            ("event-assignment-4", all_day(date(2026, 10, 1)), "Long gone"))
        self.assertEqual([(i["title"], i["kind"]) for i in items], [("Club meeting", "event")])

    def test_not_a_calendar(self):
        with open(self.ics, "wb") as file:
            file.write(b"<html>Sign in</html>")
        with self.assertRaises(app.Unreachable):
            app.read_canvas(et(2026, 12, 1))


class Wording(Base):
    def compose(self, day, *events, **more):
        self.write(*events)
        return app.compose(day, app.read_canvas(et(2026, 11, 20)), **more)

    essay = ("event-assignment-1", all_day(date(2026, 12, 10)), f"Essay 2 [{ENG}]")
    paper = ("event-assignment-2", timed(et(2026, 12, 10, 18)), f"Field paper [{BIO}]")
    exam = ("event-assignment-3", timed(et(2026, 12, 11, 9)), f"Lab exam [{BIO}]")
    later = ("event-assignment-4", all_day(date(2026, 12, 16)), f"Reading quiz [{ENG}]")

    def test_due_today_in_time_order(self):
        title, text, tag, priority = self.compose(date(2026, 12, 10), self.essay, self.paper, self.later)
        self.assertEqual(title, "2 assignments due today")
        self.assertEqual(text, "\u2022 Field paper (BIO 110), 6:00 PM\n\u2022 Essay 2 (ENG 101), 11:59 PM")
        self.assertEqual((tag, priority), ("books", 4))

    def test_morning_deadlines_are_announced_the_day_before(self):
        title, text, *_ = self.compose(date(2026, 12, 10), self.essay, self.exam)
        self.assertEqual(title, "1 assignment due today")
        self.assertIn("Due early tomorrow:\n\u2022 Lab exam (BIO 110), 9:00 AM", text)
        title, text, tag, _ = self.compose(date(2026, 12, 10), self.exam, self.later)
        self.assertEqual((title, tag), ("Due early tomorrow", "books"))
        self.assertIn("Next up: Reading quiz (ENG 101), Wed, Dec 16", text)

    def test_midnight_belongs_to_the_day_before(self):
        midnight = ("event-assignment-5", timed(et(2026, 12, 11, 0)), "Quiz")
        title, text, *_ = self.compose(date(2026, 12, 10), midnight)
        self.assertEqual((title, text), ("1 assignment due today", "\u2022 Quiz, midnight"))

    def test_nothing_due(self):
        self.assertEqual(self.compose(date(2026, 12, 9), self.essay)[:2],
                         ("Nothing due today", "Next up: Essay 2 (ENG 101), tomorrow"))
        self.assertEqual(self.compose(date(2026, 12, 20), self.essay)[:2],
                         ("Nothing due today", "Nothing else is on your Canvas calendar right now."))

    def test_events_are_not_counted_as_assignments(self):
        event = ("event-calendar-event-9", all_day(date(2026, 12, 10)), "Club meeting")
        self.assertEqual(self.compose(date(2026, 12, 10), event)[0], "Nothing due today")

    def test_very_long_lists_still_fit(self):
        many = [(f"event-assignment-{n}", all_day(date(2026, 12, 10)), "\u00e9" * 150 + f" [{BIO}]") for n in range(40)]
        title, text, *_ = self.compose(date(2026, 12, 10), *many)
        self.assertEqual(title, "40 assignments due today")
        self.assertTrue(text.endswith("and 28 more"))
        self.assertLess(len(text.encode()), 4096)


# When GitHub really ran the job (UTC), 26 Nov to 22 Dec 2026. It was asked for 9 AM Eastern.
REAL_RUNS = """1127 0326 2055 2144 2232|1128 0103 0946 2040 2136 2320|1129 0949 2103 2135 2340|1130 1100
1201 0323 0431 0819|1202 1129 1218 1453|1203 1526 1622 1919|1204 1054 2117 2151|1205 0037 1009 2102 2146 2348
1206 0951 2100 2139 2353|1207 1057|1208 0242 0323 0557 2351|1209 0034 0311|1210 0350 0456 0720
1211 0618 0700 0852|1212 0616 0658 0909|1213 0458 0531 0718|1214 0404 0452 0722|1215 1027 1114 1342
1216 0613 0655 0821 2128 2205 2344|1217 0801 1809 1851 2145|1218 0112 0743 1756 1841 2134
1219 0100 0726 1724 1809 2051|1220 0027 0734 1733 1811 2103|1221 0053 0822 2123 2157|1222 0001 0827 1945 2015 2243"""


def real_runs():
    for part in REAL_RUNS.replace("\n", "|").split("|"):
        day, *times = part.split()
        for t in times:
            yield datetime(2026, int(day[:2]), int(day[2:]), int(t[:2]), int(t[2:]),
                           tzinfo=timezone.utc).astimezone(ET)


class Reminders(Base):
    def test_every_morning_at_nine_despite_github_running_late(self):
        self.write(*[(f"event-assignment-{d}", all_day(date(2026, 12, d)), f"Task {d} [{BIO}]") for d in range(1, 19)])
        for moment in real_runs():
            self.run_at(moment)
        self.ntfy.advance(et(2026, 12, 23, 12))
        got = {datetime.fromtimestamp(m["time"], ET): m["title"] for m in self.mornings()}
        # 27 Nov to 18 Dec. After the last deadline it stays quiet.
        self.assertEqual(sorted(got), [et(2026, 11, 27, 9) + timedelta(days=n) for n in range(22)])
        for moment, title in got.items():
            self.assertEqual(title, "1 assignment due today" if moment.month == 12 else "Nothing due today")

    def test_quiet_while_nothing_is_coming_up(self):
        self.write(("event-assignment-1", all_day(date(2026, 12, 12)), "Essay"))
        self.run_at(et(2026, 12, 10, 10))
        waiting = lambda: sorted(m["sequence_id"] for m in self.ntfy.held)
        self.assertEqual(waiting(), ["morning-2026-12-11", "morning-2026-12-12"])
        self.write()
        self.assertIsNone(self.run_at(et(2026, 12, 10, 16))["reminder"])
        self.assertEqual(waiting(), [])  # taken off Canvas: the waiting reminders are taken back
        self.ntfy.advance(et(2026, 12, 20, 12))
        self.assertEqual(self.mornings(), [])
        self.write(("event-assignment-2", all_day(date(2027, 1, 14)), "Syllabus quiz"))
        self.assertEqual(self.run_at(et(2026, 12, 21, 3))["reminder"], "2026-12-21T09:00:00-05:00")
        self.ntfy.advance(et(2026, 12, 21, 9))
        self.assertEqual(self.mornings()[0]["message"], "Next up: Syllabus quiz, Thu, Jan 14")

    def test_late_changes_replace_the_waiting_message(self):
        self.write(("event-assignment-1", all_day(date(2026, 12, 11)), "Old title"))
        self.run_at(et(2026, 12, 10, 14))
        self.write(("event-assignment-1", all_day(date(2026, 12, 11)), "New title"),
                   ("event-assignment-2", all_day(date(2026, 12, 11)), "Added late"))
        self.run_at(et(2026, 12, 10, 22))
        self.ntfy.advance(et(2026, 12, 11, 9))
        message, = self.mornings()
        self.assertEqual(message["title"], "2 assignments due today")
        self.assertNotIn("Old title", message["message"])
        self.assertEqual(message["actions"],
                         [{"action": "view", "label": "Open my list", "url": "https://someone.example/assignments/"}])

    def test_clock_changes_keep_nine_oclock(self):
        self.write(("event-assignment-1", all_day(date(2027, 3, 20)), "Essay"))
        self.run_at(et(2027, 3, 12, 20))
        self.ntfy.advance(et(2027, 3, 15, 12))
        self.assertEqual([datetime.fromtimestamp(m["time"], ET).strftime("%d %H:%M") for m in self.mornings()],
                         ["13 09:00", "14 09:00", "15 09:00"])

    def test_catch_up_after_a_long_outage(self):
        self.write(("event-assignment-1", all_day(date(2026, 12, 11)), "Essay"))
        self.run_at(et(2026, 12, 11, 13))
        self.run_at(et(2026, 12, 11, 17))
        self.assertEqual(len(self.mornings()), 1)  # sent once, not on every run
        self.write()
        self.run_at(et(2026, 12, 20, 13))
        self.assertEqual(len([m for m in self.mornings() if m["sequence_id"] == "morning-2026-12-20"]), 0)

    def test_busy_ntfy_is_retried_and_never_blocks_the_dashboard(self):
        self.write(("event-assignment-1", all_day(date(2026, 12, 12)), "Essay"))
        self.ntfy.advance(et(2026, 12, 10, 10))
        self.ntfy.fail = 2
        self.assertIsNotNone(self.run_at(et(2026, 12, 10, 10))["reminder"])
        kept = self.data()["reminder"]
        self.ntfy.fail = 999
        self.assertEqual(self.run_at(et(2026, 12, 10, 12))["reminder"], kept)
        self.assertEqual(self.data()["updated"][:13], "2026-12-10T12")

    def test_send_now(self):
        self.write(("event-assignment-1", all_day(date(2026, 12, 10)), "Essay"))
        os.environ["SEND_NOW"] = "true"
        data = self.run_at(et(2026, 12, 10, 20))
        self.assertEqual([m["title"] for m in self.ntfy.sent if m["topic"] == data["topic"]], ["1 assignment due today"])

    def test_the_phone_counts_as_connected_after_its_own_test(self):
        self.write(("event-assignment-1", all_day(date(2026, 12, 20)), "Essay"))
        os.environ["SEND_NOW"] = "true"
        self.run_at(et(2026, 12, 10, 8))
        self.assertFalse(self.run_at(et(2026, 12, 10, 12))["connected"])  # our own messages don't count
        self.send_phone_test(et(2026, 12, 10, 13))
        self.assertTrue(self.run_at(et(2026, 12, 10, 22))["connected"])
        self.assertTrue(self.run_at(et(2026, 12, 14, 8))["connected"])  # long after ntfy forgot the test
        os.environ["NTFY_TOPIC"] = "a-different-channel"
        self.assertFalse(self.run_at(et(2026, 12, 14, 12))["connected"])


class CanvasTrouble(Base):
    def test_last_list_is_used_and_labelled(self):
        self.write(("event-assignment-1", all_day(date(2026, 12, 12)), "Essay"))
        self.run_at(et(2026, 12, 10, 8))
        os.remove(self.ics)
        os.environ.pop("ICS_FILE")
        os.environ["CANVAS_ICS_URL"] = self.ntfy.url + "/gone"  # answers, but not with a calendar
        data = self.run_at(et(2026, 12, 11, 20))
        self.assertEqual((data["checked"][:13], data["updated"][:13]), ("2026-12-10T08", "2026-12-11T20"))
        self.assertEqual(data["assignments"][0]["title"], "Essay")
        self.ntfy.advance(et(2026, 12, 12, 9))
        self.assertIn("Canvas hasn't answered since Thu, Dec 10", self.mornings()[-1]["message"])
        # A broken link is reported even when the last list has run out.
        self.run_at(et(2026, 12, 13, 20))
        self.ntfy.advance(et(2026, 12, 14, 9))
        self.assertEqual(self.mornings()[-1]["sequence_id"], "morning-2026-12-14")
        self.assertIn("Canvas hasn't answered since Thu, Dec 10", self.mornings()[-1]["message"])

    def test_first_run_without_canvas_stops_with_a_message(self):
        with open(self.ics, "wb") as file:
            file.write(b"nope")
        with self.assertRaises(SystemExit) as stop:
            self.run_at(et(2026, 12, 10, 8))
        self.assertIn("CANVAS_ICS_URL", str(stop.exception))

    def test_new_and_moved_assignments_are_marked(self):
        self.write(("event-assignment-1", all_day(date(2026, 12, 12)), "Essay"))
        self.assertNotIn("added", self.run_at(et(2026, 12, 9, 8))["assignments"][0])
        self.write(("event-assignment-1", all_day(date(2026, 12, 15)), "Essay"),
                   ("event-assignment-2", all_day(date(2026, 12, 16)), "Quiz"))
        self.run_at(et(2026, 12, 10, 8))
        essay, quiz = self.run_at(et(2026, 12, 10, 12))["assignments"]
        self.assertEqual((essay["was"][:10], essay["moved"][:13]), ("2026-12-12", "2026-12-10T08"))
        self.assertEqual(quiz["added"][:13], "2026-12-10T08")


class Privacy(Base):
    def test_wrong_password_reads_nothing_and_salt_is_stable(self):
        self.write(("event-assignment-1", all_day(date(2026, 12, 12)), "Secret essay"))
        self.run_at(et(2026, 12, 10, 8))
        with open(app.DATA_FILE) as file:
            first = json.load(file)
        self.run_at(et(2026, 12, 10, 12))
        with open(app.DATA_FILE) as file:
            text = file.read()
        second = json.loads(text)
        self.assertEqual(first["salt"], second["salt"])  # the dashboard keeps working without a new sign-in
        self.assertNotEqual(first["iv"], second["iv"])
        self.assertEqual(second["at"], "2026-12-10T12:00:00-05:00")  # lets the dashboard ignore an older copy
        self.assertEqual(sorted(second), ["at", "data", "iter", "iv", "salt", "v"])
        for private in ("Secret", "essay", "hw-", "school.example"):
            self.assertNotIn(private, text)
        self.assertEqual(app.open_file("wrong")[0], {})

    def test_password_forgives_what_a_phone_adds(self):
        for typed, plain in [("Blue Horse ", "bluehorse"), ("blue\u00a0horse\r\n", "bluehorse"),
                             ("Don\u2019t \u201cstop\u201d \u2014 now", "don't\"stop\"-now"), ("a--b", "a-b"),
                             ("CAF\u00c9 \ufb01ve\u2026", "caf\u00e9five..."), ("x!7#Q", "x!7#q"), ("  ", "")]:
            self.assertEqual(app.tidy_password(typed), plain)
        self.write(("event-assignment-1", all_day(date(2026, 12, 12)), "Essay"))
        salts = []
        for typed in ("Blue horse lamp", "blue horse lamp ", "BLUE HORSE LAMP\n", "blue horse lamb"):
            os.environ["DASHBOARD_PASSWORD"] = typed
            app.run(et(2026, 12, 10, 8))
            with open(app.DATA_FILE) as file:
                salts.append(json.load(file)["salt"])
        self.assertEqual(salts[0], salts[1])  # still the same password, so nobody has to sign in again
        self.assertEqual(salts[0], salts[2])
        self.assertNotEqual(salts[0], salts[3])

    def test_a_lock_from_before_is_still_read(self):
        self.write(("event-assignment-1", all_day(date(2026, 12, 20)), "Essay"))
        self.run_at(et(2026, 12, 10, 8))
        self.send_phone_test(et(2026, 12, 10, 9))
        data, salt = self.run_at(et(2026, 12, 10, 10)), os.urandom(16)
        os.environ["DASHBOARD_PASSWORD"] = "Blue Horse"
        app.save_file(data, app.derive_key("Blue Horse", salt, app.ITERATIONS), salt)  # exactly as typed
        self.ntfy.advance(et(2026, 12, 12, 8))
        app.run(et(2026, 12, 12, 8))
        self.assertTrue(app.open_file("bluehorse")[0]["connected"])  # nothing was forgotten

    def test_channel_is_private_and_survives_a_new_password_or_feed_link(self):
        self.write()
        first = self.run_at(et(2026, 12, 10, 8))
        self.assertRegex(first["topic"], r"^hw-[a-z2-7]{16}$")
        os.environ["CANVAS_ICS_URL"] = "https://school.example/feeds/calendars/user_new.ics"
        self.assertEqual(self.run_at(et(2026, 12, 10, 12))["topic"], first["topic"])
        os.environ.update(self.env, DASHBOARD_PASSWORD="another one")
        app.run(et(2026, 12, 10, 16))
        self.assertEqual(app.open_file("anotherone")[0]["topic"], first["topic"])

    def test_own_channel_name_is_respected(self):
        self.write()
        os.environ["NTFY_TOPIC"] = "my-own-channel"
        self.assertEqual(self.run_at(et(2026, 12, 10, 8))["topic"], "my-own-channel")
        self.assertEqual([m for m in self.ntfy.held if m["sequence_id"].startswith("moved")], [])

    def test_old_public_channel_only_gets_a_nudge(self):
        os.environ["NTFY_TOPIC"] = OLD
        self.write(("event-assignment-1", all_day(date(2026, 12, 20)), "Secret essay"))
        data = self.run_at(et(2026, 12, 10, 12))
        self.assertNotEqual(data["topic"], OLD)
        self.run_at(et(2026, 12, 11, 3))
        self.ntfy.advance(et(2026, 12, 11, 9))
        old = [m for m in self.ntfy.sent if m["topic"] == OLD]
        self.assertEqual([m["sequence_id"] for m in old], ["moved-now", "moved-2026-12-11"])
        self.assertNotIn("essay", json.dumps(old).lower())
        self.assertNotIn(data["topic"], json.dumps(old))
        self.run_at(et(2026, 12, 11, 12))
        self.assertEqual([m["sequence_id"] for m in self.ntfy.held if m["topic"] == OLD], ["moved-2026-12-12"])
        self.send_phone_test(et(2026, 12, 11, 13))  # the phone is on the new channel
        self.assertTrue(self.run_at(et(2026, 12, 11, 16))["moved"])
        self.ntfy.advance(et(2026, 12, 14, 12))
        self.assertEqual(len([m for m in self.ntfy.sent if m["topic"] == OLD]), 2)
        self.assertEqual(len(self.mornings()), 4)

    def test_upgrade_from_the_first_version(self):
        salt, iv = os.urandom(16), os.urandom(12)
        old = {"updated": "2026-12-22T17:43:30-05:00", "timezone": "America/New_York", "assignments": []}
        os.makedirs(os.path.dirname(app.DATA_FILE))
        with open(app.DATA_FILE, "w") as file:
            json.dump({"v": 1, "iter": 500, "salt": app.b64(salt), "iv": app.b64(iv), "data": app.b64(
                app.AESGCM(app.derive_key("correct horse", salt, 500)).encrypt(iv, json.dumps(old).encode(), None))}, file)
        self.write(("event-assignment-1", all_day(date(2027, 1, 14)), "Essay"))
        data = self.run_at(et(2026, 12, 22, 21))
        self.assertEqual(data["v"], 2)
        self.assertNotIn("added", data["assignments"][0])  # not everything is "new" after the upgrade


if __name__ == "__main__":
    unittest.main()
