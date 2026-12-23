// My assignments. GitHub saves an encrypted list in data.json; this page unlocks and shows it.
// The password and your checkmarks never leave this device.
"use strict";
(() => {

const NTFY = "https://ntfy.sh";
const DAY = 864e5;
const PAST_DAYS = 7;   // how long unfinished work stays in "Did you turn these in?"

const $ = id => document.getElementById(id);
const android = /Android/i.test(navigator.userAgent);
const iphone = /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const fullScreen = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
const calm = matchMedia("(prefers-reduced-motion: reduce)");

let key = null;          // unlocks the list
let salt = "";           // which password the key belongs to
let data = null;         // the unlocked list
let items = [];
let done = {};           // what you checked off: id -> when, in seconds. Only on this device.
let filter = null;       // class code, or null for all
let offline = false;
let lastLoad = 0;
let phone = "";          // "setup" when asked for in Settings, "connected" once the test arrived
const opened = new Set();     // rows showing their details
const keepShown = new Set();  // checked off just now, so they stay where they are

/* ---------- Small helpers ---------- */

const store = {
  get(name, fallback = null) {
    try { return JSON.parse(localStorage.getItem("due." + name)) ?? fallback; } catch { return fallback; }
  },
  set(name, value) {
    try { localStorage.setItem("due." + name, JSON.stringify(value)); } catch { /* storage is off or full */ }
  },
  drop(name) {
    try { localStorage.removeItem("due." + name); } catch { /* storage is off */ }
  },
};

// The first version kept these two.
const first = {
  read(name) { try { return localStorage.getItem(name); } catch { return null; } },
  drop(name) { try { localStorage.removeItem(name); } catch { /* storage is off */ } },
};

/** Build an element. Text always goes in as text, never as HTML. */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
    else if (name === "class") el.className = value;
    else if (name in el && !name.includes("-")) el[name] = value;
    else el.setAttribute(name, value);
  }
  el.append(...children.flat(Infinity).filter(child => child != null && child !== false && child !== ""));
  return el;
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", "#i-" + name);
  svg.append(use);
  return svg;
}

const pause = ms => new Promise(done => setTimeout(done, ms));
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const clip = (text, max) => text.length <= max ? text : text.slice(0, max - 1).replace(/\s+\S*$/, "") + "\u2026";

let toastTimer;
function toast(text, label, action) {
  const box = $("toast");
  box.replaceChildren(h("span", null, text),
    label ? h("button", { type: "button", onclick: () => { hideToast(); action(); } }, label) : "");
  box.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, label ? 7000 : Math.max(3200, text.length * 80));
}
function hideToast() { $("toast").classList.remove("show"); }

/* ---------- Dates, always in the school's time zone ---------- */

const formats = {};
function format(options, zone) {
  const name = zone + JSON.stringify(options);
  formats[name] = formats[name] || new Intl.DateTimeFormat("en-US", { timeZone: zone, ...options });
  return formats[name];
}
const zone = () => (data && data.timezone) || "America/New_York";

/** "2026-12-22" */
function dayOf(moment) {
  const part = {};
  for (const { type, value } of format({ year: "numeric", month: "2-digit", day: "2-digit" }, zone()).formatToParts(moment)) part[type] = value;
  return `${part.year}-${part.month}-${part.day}`;
}
const today = () => dayOf(new Date());
const noon = day => new Date(day + "T12:00:00Z");
const shift = (day, n) => new Date(noon(day).getTime() + n * DAY).toISOString().slice(0, 10);
const daysUntil = day => Math.round((noon(day) - noon(today())) / DAY);
const sayDay = (day, options = { weekday: "short", month: "short", day: "numeric" }) => format(options, "UTC").format(noon(day));
const longDay = day => sayDay(day, { weekday: "long", month: "long", day: "numeric" });

function sayTime(moment) {
  const text = format({ hour: "numeric", minute: "2-digit" }, zone()).format(moment).replace(/\s/g, "\u00a0");
  return text === "12:00\u00a0AM" ? "midnight" : text;
}
function relativeDay(day) {
  return { "0": "today", "1": "tomorrow", "-1": "yesterday" }[daysUntil(day)] || sayDay(day);
}
/** "in 40 minutes", "in 3 hours", or "" when it is not soon */
function soon(moment) {
  const minutes = Math.round((moment - Date.now()) / 6e4);
  if (minutes < 1 || minutes >= 720) return "";
  return "in " + (minutes < 60 ? plural(minutes, "minute") : plural(Math.floor(minutes / 60), "hour"));
}
function ago(moment) {
  const minutes = Math.max(0, Math.round((Date.now() - moment) / 6e4));
  if (minutes < 2) return "just now";
  if (minutes < 60) return `${minutes} minutes ago`;
  if (minutes < 1440) return plural(Math.round(minutes / 60), "hour") + " ago";
  return `${relativeDay(dayOf(moment))} at ${sayTime(moment)}`;
}
const checkedAt = () => new Date(data.checked || data.updated);
const reminderHour = () => data.hour ?? 9;
const hourText = hour => `${hour % 12 || 12}:00\u00a0${hour % 24 < 12 ? "AM" : "PM"}`;

/* ---------- Locking and unlocking ---------- */

const toBytes = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
function toText(buffer) {
  let text = "";
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
  return btoa(text);
}

async function keyBits(password, sealed) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: toBytes(sealed.salt), iterations: sealed.iter }, base, 256);
}
const makeKey = bits => crypto.subtle.importKey("raw", bits, "AES-GCM", false, ["decrypt"]);

async function unseal(withKey, iv, body) {
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, withKey, body)));
}
async function download() {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 15000);
  try {
    const answer = await fetch("data.json?t=" + Date.now(), { cache: "no-store", signal: stop.signal });
    if (!answer.ok) throw Object.assign(new Error("no list"), { status: answer.status });
    return await answer.json();
  } finally { clearTimeout(timer); }
}

/** Unlock with a key we already have. Throws if the key is wrong. */
async function openWith(withKey, sealed) {
  const list = await unseal(withKey, toBytes(sealed.iv), toBytes(sealed.data));
  key = withKey;
  salt = sealed.salt;
  data = list;
  store.set("copy", sealed);
  takeIn();
}

/** Unlock with a password and remember it. Returns false if the password is wrong. */
async function openWithPassword(password, sealed) {
  const bits = await keyBits(password, sealed);
  try { await openWith(await makeKey(bits), sealed); } catch { return false; }
  if (sealed.v >= 2) {
    // The key works for every later list, so the password itself is not kept.
    store.set("key", { salt: sealed.salt, bits: toText(bits) });
    first.drop("canvasDashPw");
  } else {
    try { localStorage.setItem("canvasDashPw", password); } catch { /* storage is off */ }
  }
  return true;
}

/* ---------- Checkmarks ---------- */

const isDone = item => item.id in done;

function setDone(id, on) {
  done = store.get("done", done);   // another tab may have changed it
  if (on) done[id] = Math.floor(Date.now() / 1000);
  else delete done[id];
  store.set("done", done);
}

/* ---------- Loading ---------- */

/** Prepare a freshly unlocked list. */
function takeIn() {
  items = (data.assignments || []).map(raw => ({
    ...raw,
    kind: raw.kind || "assignment",
    code: raw.code || (raw.course || "").split(" - ")[0],
    at: new Date(raw.due),
    day: dayOf(new Date(Date.parse(raw.due) - 6e4)),   // midnight counts as the end of the day before
  })).sort((a, b) => a.at - b.at);

  const now = Math.floor(Date.now() / 1000);
  done = store.get("done", done);
  try {   // checkmarks from the first version
    for (const id of JSON.parse(first.read("canvasDashDone")) || []) done[id] = done[id] || now;
  } catch { /* unreadable */ }
  first.drop("canvasDashDone");
  const known = new Set(items.map(item => item.id));
  for (const id of Object.keys(done)) if (!known.has(id) && done[id] < now - 60 * 86400) delete done[id];
  store.set("done", done);
}

let refreshing = null;
function refresh(tell) {
  refreshing = refreshing || loadNewest().finally(() => { refreshing = null; });
  return refreshing.then(result => {
    if (!tell || !data) return;
    if (result === "offline") toast("Couldn't refresh. Check your connection.");
    else toast(`${result === "new" ? "Updated" : "Up to date"}. Canvas was checked ${ago(checkedAt())}.`);
  });
}

async function loadNewest() {
  const before = data && data.updated;
  $("refresh").classList.add("spin");
  const longEnoughToSee = pause(500);
  try {
    const sealed = await download();
    if (sealed.salt === salt) {
      await openWith(key, sealed);
    } else if (!(first.read("canvasDashPw") && await openWithPassword(first.read("canvasDashPw"), sealed))) {
      lock("Your password was changed. Enter the new one.");
      return "locked";
    }
    offline = false;
    lastLoad = Date.now();
    keepShown.clear();
  } catch {
    offline = true;
  } finally {
    await longEnoughToSee;
    $("refresh").classList.remove("spin");
  }
  render();
  if (offline) return "offline";
  return data.updated === before ? "same" : "new";
}

/* ---------- Drawing the page ---------- */

function show(view) {
  $("signin").hidden = view !== "signin";
  $("app").hidden = view !== "app";
}

function render() {
  if (!data) return;
  const focused = document.activeElement && document.activeElement.id;
  show("app");
  drawTop();
  drawNotice();
  drawClasses();
  drawList();
  drawFoot();
  if (focused && $(focused) && document.activeElement !== $(focused)) $(focused).focus({ preventScroll: true });
}

const work = () => items.filter(item => item.kind === "assignment");
const stillDue = item => !isDone(item) && item.at > Date.now();

function drawTop() {
  const day = today();
  const todays = work().filter(item => item.day === day);
  const left = todays.filter(stillDue).length;
  const missed = todays.some(item => !isDone(item) && !stillDue(item));
  const next = work().find(stillDue);

  $("date").textContent = longDay(day);
  $("headline").textContent = left ? `${left} due today`
    : missed ? "Nothing more due today"
    : todays.length ? "All done for today" : "Nothing due today";
  $("next").hidden = !next && !items.some(item => item.day >= day);   // the empty picture says it instead
  $("next").textContent = next
    ? `Next: ${clip(next.title, 70)}, ${next.day === day ? "" : relativeDay(next.day) + " at "}${sayTime(next.at)}`
    : "Nothing else is coming up.";

  const days = Array.from({ length: 7 }, (_, n) => shift(day, n));
  const byDay = days.map(d => work().filter(item => item.day === d));
  $("week").hidden = !byDay.some(list => list.length);
  $("week").replaceChildren(...days.map((d, n) => {
    const due = byDay[n].filter(stillDue).length;
    const finished = byDay[n].length > 0 && byDay[n].every(isDone);
    const label = `${longDay(d)}: ${due ? due + " due" : finished ? "all done" : "nothing due"}`;
    const inside = [h("span", null, sayDay(d, { weekday: "short" })), h("b", null, String(Number(d.slice(8)))),
      due ? h("i", null, String(due)) : finished ? h("i", { class: "clear" }, icon("check")) : ""];
    return byDay[n].length
      ? h("button", { type: "button", id: "week-" + d, class: n ? "" : "now", "aria-label": label, onclick: () => jumpTo(d) }, inside)
      : h("div", { class: n ? "" : "now", role: "img", "aria-label": label }, inside);
  }));
}

function jumpTo(day) {
  if (filter) { filter = null; render(); }
  const group = $("day-" + day);
  if (!group) return;
  group.scrollIntoView({ behavior: calm.matches ? "auto" : "smooth", block: "start" });
  group.querySelector("h2").focus({ preventScroll: true });
}

function drawClasses() {
  const codes = [...new Set(work().filter(item => item.day >= today() && item.code).map(item => item.code))].sort();
  if (!codes.includes(filter)) filter = null;
  const box = $("classes");
  box.hidden = codes.length < 2;
  const choose = code => () => { filter = code; render(); };
  box.replaceChildren(...[null, ...codes].map(code => h("button", {
    type: "button", id: "class-" + (code || "all"), "aria-pressed": String(filter === code), onclick: choose(code),
  }, code || "All classes")));
}

/** Each class keeps one highlighter colour. */
function colour(code) {
  const codes = [...new Set(items.map(item => item.code))].sort();
  return "tag c" + (codes.indexOf(code) % 8);
}

const inFilter = () => items.filter(item => !filter || item.code === filter);

/** Work from the last days that isn't checked off (or was checked off just now). */
function recentWork() {
  const day = today();
  return inFilter().filter(item => item.kind === "assignment" && item.day < day && item.day >= shift(day, -PAST_DAYS)
    && (!isDone(item) || keepShown.has(item.id))).reverse();
}

function drawList() {
  const day = today();
  const shown = inFilter();
  const recent = recentWork();
  const past = shown.filter(item => item.kind === "assignment" && item.day < day && !recent.includes(item)).reverse();
  const ahead = shown.filter(item => item.day >= day);
  const days = [...new Set(ahead.map(item => item.day))];

  // The next two weeks are laid out in full (and always at least 10 items). The rest waits under "Later".
  const cut = days.findIndex(d => daysUntil(d) > 14 && ahead.filter(item => item.day < d).length >= 10
    && ahead.filter(item => item.day >= d).length > 3);
  const near = cut < 0 ? days : days.slice(0, cut);
  const later = cut < 0 ? [] : days.slice(cut);
  const group = d => dayGroup(d, ahead.filter(item => item.day === d));

  const parts = near.map(group);
  if (recent.length) parts.splice(near.filter(d => daysUntil(d) <= 1).length, 0, turnedIn(recent));   // after today and tomorrow
  if (!days.length) {
    const empty = $("empty").content.cloneNode(true);
    if (recent.some(item => !isDone(item))) empty.querySelector("h2").textContent = "Nothing coming up";
    parts.push(empty);
  }
  if (later.length) parts.push(fold("later-days", `Later (${ahead.filter(item => item.day >= later[0]).length})`, later.map(group)));
  if (past.length) parts.push(fold("past", `Past assignments (${past.length})`, h("ul", null, past.map(item => row(item, true)))));
  $("list").replaceChildren(...parts);
}

function dayGroup(day, list) {
  const name = { "0": "Today", "1": "Tomorrow" }[daysUntil(day)] || longDay(day);
  return h("section", { class: "group" + (day === today() ? " today" : ""), id: "day-" + day },
    h("header", null, h("h2", { tabIndex: -1 }, name), h("span", { id: "note-" + day }, dayNote(day))),
    h("ul", null, list.map(item => row(item))));
}

function dayNote(day) {
  const list = work().filter(item => item.day === day && (!filter || item.code === filter));
  const finished = list.filter(isDone).length;
  if (finished) return finished === list.length ? "All done" : `${finished} of ${list.length} done`;
  const n = daysUntil(day);
  return n === 1 ? sayDay(day) : n > 1 ? `in ${n < 14 ? plural(n, "day") : plural(Math.round(n / 7), "week")}` : "";
}

function turnedIn(list) {
  const open = () => list.filter(item => !isDone(item));
  const all = opened.has("recent") || list.length <= 4;
  return h("section", { class: "group", id: "recent" },
    h("header", null, h("h2", { tabIndex: -1 }, "Did you turn these in?")),
    h("p", null, "Canvas doesn't share what you've submitted. Check off what's finished."),
    h("ul", null, (all ? list : list.slice(0, 3)).map(item => row(item, true))),
    h("div", { class: "row" }, !all && h("button", {
      type: "button", class: "btn quiet", id: "show-all",
      onclick() { opened.add("recent"); render(); },
    }, `Show ${list.length - 3} more`), open().length > 1 && h("button", {
      type: "button", class: "btn quiet", id: "all-done",
      onclick() {
        const changed = open();
        for (const item of changed) { keepShown.add(item.id); setDone(item.id, true); }
        render();
        toast(`${changed.length} marked done.`, "Undo", () => {
          for (const item of changed) setDone(item.id, false);
          render();
        });
      },
    }, `Mark all ${open().length} done`)));
}

function fold(id, title, ...content) {
  return h("details", { class: "fold", id, open: opened.has(id), ontoggle: remember(id) },
    h("summary", null, h("div", null, title, icon("down"))), content);
}

const remember = id => event => {
  if (event.target !== event.currentTarget) return;
  if (event.target.open) opened.add(id); else opened.delete(id);
};

function timeText(item, withDay) {
  if (item.kind === "event") return item.allDay ? "All day" : sayTime(item.at);
  if (withDay) return `${sayDay(item.day)}, ${sayTime(item.at)}`;
  if (item.day !== today()) return sayTime(item.at);
  if (item.at <= Date.now()) return (isDone(item) ? "" : "was due ") + sayTime(item.at);
  const wait = isDone(item) ? "" : soon(item.at);
  return sayTime(item.at) + (wait ? `, ${wait}` : "");
}

const fresh = item => Boolean(item.added) && Date.now() - Date.parse(item.added) < 2 * DAY;

function row(item, withDay) {
  const event = item.kind === "event";
  const missed = !event && item.day === today() && item.at <= Date.now();
  const isNew = fresh(item) && items.filter(fresh).length <= 8;
  const moved = item.moved && item.was && Date.now() - Date.parse(item.moved) < 3 * DAY;
  const wasDay = moved && dayOf(new Date(Date.parse(item.was) - 6e4));
  const li = h("li", { class: "item" + (isDone(item) ? " done" : "") });
  li.append(
    event ? h("span", { class: "dot" }, icon("calendar"))
      : h("input", {
        type: "checkbox", class: "tick", id: "tick-" + item.id, checked: isDone(item), "aria-label": `Done: ${item.title}`,
        onchange(change) {
          keepShown.add(item.id);
          setDone(item.id, change.target.checked);
          li.classList.toggle("done", isDone(item));
          refreshText();
        },
      }),
    h("details", { open: opened.has(item.id), ontoggle: remember(item.id) },
      h("summary", { id: "row-" + item.id }, h("div", { class: "line" },
        h("h3", null, item.title),
        h("div", { class: "meta" },
          item.code && h("span", { class: colour(item.code) }, item.code),
          h("span", { class: missed ? "late" : "", "data-time": withDay ? "" : item.id }, timeText(item, withDay)),
          event && h("span", null, "Calendar event"),
          !isDone(item) && (moved && wasDay !== item.day ? h("span", { class: "flag" }, `Moved from ${sayDay(wasDay)}`)
            : isNew && h("span", { class: "flag" }, "New"))),
        icon("down"))),
      h("div", { class: "more" },
        item.about && h("p", { class: "about" }, item.about),
        h("p", null, [item.course, `${event ? "" : "Due "}${longDay(item.day)}${event && item.allDay ? "" : ` at ${sayTime(item.at)}`}`].filter(Boolean).join("\n")),
        /^https:\/\//.test(item.url || "") && h("a", { class: "btn", href: item.url, target: "_blank", rel: "noopener" }, "Open in Canvas"))));
  return li;
}

/** Update counts and times without rebuilding the list. */
function refreshText() {
  drawTop();
  drawFoot();
  for (const note of document.querySelectorAll('[id^="note-"]')) note.textContent = dayNote(note.id.slice(5));
  const open = recentWork().filter(item => !isDone(item)).length;
  if ($("all-done")) {
    $("all-done").textContent = `Mark all ${open} done`;
    $("all-done").hidden = open < 2;
  }
  for (const span of document.querySelectorAll('[data-time]:not([data-time=""])')) {
    const item = items.find(one => one.id === span.dataset.time);
    if (!item) continue;
    span.textContent = timeText(item);
    span.className = item.kind === "assignment" && item.day === today() && item.at <= Date.now() ? "late" : "";
  }
}

function drawFoot() {
  const local = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format();
  const school = format({ hour: "numeric", minute: "2-digit" }, zone()).format();
  const name = format({ timeZoneName: "long" }, zone()).formatToParts().find(part => part.type === "timeZoneName");
  $("foot").textContent = [
    offline ? "You're offline. " : "",
    `Canvas checked ${ago(checkedAt())}.`,
    local !== school && name ? ` Times are in ${name.value}.` : "",
  ].join("");
}

/* ---------- Notices: one at a time, most important first ---------- */

const repo = (() => {
  const owner = /^([\w-]+)\.github\.io$/.exec(location.hostname);
  const name = location.pathname.split("/")[1];
  return owner && name ? `https://github.com/${owner[1]}/${name}` : null;
})();
const runPage = repo && repo + "/actions/workflows/daily.yml";

function drawNotice() {
  const quiet = Date.now() - checkedAt() > 1.5 * DAY;
  const canvasDown = quiet && Date.parse(data.updated) - checkedAt() > DAY;
  const connected = data.connected || store.get("phone") === data.topic;
  const kind = phone || (canvasDown ? "canvas" : quiet && !offline ? "quiet"
    : data.topic && !connected && !(store.get("later", 0) > Date.now()) ? "setup"
    : iphone && !fullScreen && data.topic && !store.get("home") ? "home" : "");
  const box = $("notice");
  if (box.dataset.kind === kind) return;   // leave a half-finished setup alone
  box.dataset.kind = kind;
  const make = { setup: setupCard, connected: connectedCard, canvas: canvasCard, quiet: quietCard, home: homeCard }[kind];
  box.replaceChildren(make ? make() : "");
}

const card = (look, ...children) => h("section", { class: "note " + look }, h("div", { class: "wrap" }, children));

function canvasCard() {
  return card("trouble", h("h2", null, "Canvas isn't answering"),
    h("p", null, `This list is from ${longDay(dayOf(checkedAt()))}. It often fixes itself. If it doesn't, your Canvas calendar link may have changed.`),
    repo && h("div", { class: "row" }, h("a", { class: "btn", href: repo + "#if-canvas-stops-answering", target: "_blank", rel: "noopener" }, "How to fix it")));
}

function quietCard() {
  return card("trouble", h("h2", null, "This list may be out of date"),
    h("p", null, `Canvas was last checked ${ago(checkedAt())}. Open the check page, tap Run workflow, then the green button. Wait a minute, then refresh here.`),
    runPage && h("div", { class: "row" }, h("a", { class: "btn", href: runPage, target: "_blank", rel: "noopener" }, "Open the check page")));
}

function homeCard() {
  return card("plainnote", h("h2", null, "Put this on your Home Screen"),
    h("p", null, homeHelp()),
    h("div", { class: "row" }, h("button", { type: "button", class: "btn", id: "home-ok", onclick() { store.set("home", 1); drawNotice(); } }, "Got it")));
}
const homeHelp = () => iphone
  ? "In Safari, tap Share, then Add to Home Screen. If you don't see Share, tap the \u2022\u2022\u2022 button first. You'll enter your password once more there, and checkmarks made in Safari don't move along."
  : "Open your browser's menu and choose Add to Home screen or Install.";

/* ---------- Connecting a phone ---------- */

// ntfy doesn't take messages from web pages, but pages may listen. So the ntfy app sends the
// test, and this page (and later GitHub) sees it arrive on the channel.
let earlierTests = Promise.resolve([]);
let looking = null;
let watchUntil = 0;

/** The messages on the channel that GitHub didn't send. */
async function phoneTests(topic) {
  const answer = await fetch(`${NTFY}/${topic}/json?poll=1&since=12h`, { cache: "no-store" });
  if (!answer.ok) throw new Error("no answer");
  return (await answer.text()).split("\n").filter(Boolean).map(line => JSON.parse(line))
    .filter(message => message.event === "message" && !/^(now$|morning-)/.test(message.sequence_id || ""))
    .map(message => message.id);
}

/** Has the test arrived? Resolves to "yes", "no" or "offline". */
function lookForTest() {
  if (!data) return Promise.resolve("");
  const topic = data.topic;
  looking = looking || (async () => {
    try {
      const before = await earlierTests;
      if (!(await phoneTests(topic)).some(id => !before.includes(id))) return "no";
    } catch { return "offline"; }
    store.set("phone", topic);
    if (data) {   // not locked in the meantime
      phone = "connected";
      drawNotice();
    }
    return "yes";
  })().finally(() => { looking = null; });
  return looking;
}

const waitingForTest = () => Boolean(data) && !document.hidden && $("notice").dataset.kind === "setup";
function watchForTest() {   // for three minutes after the steps appear or you come back to the page
  watchUntil = Date.now() + 3 * 6e4;
  if (waitingForTest()) lookForTest();
}
setInterval(() => { if (waitingForTest() && Date.now() < watchUntil) lookForTest(); }, 5000);

function setupCard() {
  // When you ask for the steps again, only a new test counts.
  earlierTests = phone === "setup" ? phoneTests(data.topic).catch(() => []) : Promise.resolve([]);
  setTimeout(watchForTest);
  const code = h("code", null, data.topic);
  const app = android ? "https://play.google.com/store/apps/details?id=io.heckel.ntfy" : "https://apps.apple.com/us/app/ntfy/id1625396347";

  return card("mark",
    h("h2", null, `Turn on your ${hourText(reminderHour())} reminder`),
    h("p", null, data.moved ? "The old channel name was public, so your reminders moved to a private one. "
      : "Reminders come through the free ntfy app. ",
      iphone || android ? "Connect your phone once:" : "This is easiest if you open this page on your phone. Connect it once:"),
    h("ol", { class: "steps" },
      h("li", null, h("p", null, "Open the ", h("a", { href: app, target: "_blank", rel: "noopener" }, "ntfy app"), " and tap the + button.")),
      h("li", null, h("p", null, "Paste this as the topic name, then tap Subscribe."),
        h("div", { class: "copy" }, code,
          h("button", { type: "button", class: "btn quiet", id: "setup-copy", onclick: () => copy(data.topic, code) }, "Copy"),
          android && h("a", { class: "btn quiet", href: `ntfy://ntfy.sh/${data.topic}?display=Assignments` }, "Subscribe for me"))),
      h("li", null, h("p", null, "Try it: open the new topic in ntfy, tap the three dots at the top, then Send test notification. Then come back here."),
        h("div", { class: "row" }, h("button", {
          type: "button", class: "btn", id: "sent-it",
          async onclick(event) {
            const button = event.currentTarget;
            button.disabled = true;
            button.textContent = "Looking\u2026";
            let arrived = await lookForTest();
            for (let n = 0; n < 2 && arrived === "no"; n++) {   // ntfy needs a few seconds to pass it on
              await pause(2500);
              arrived = await lookForTest();
            }
            button.disabled = false;
            button.textContent = "I sent the test";
            if (arrived === "no") toast("No test has arrived yet. Check that the name in ntfy matches this one, then send it again.");
            if (arrived === "offline") toast("Couldn't check just now. Try again in a minute.");
          },
        }, "I sent the test")))),
    h("button", {
      type: "button", class: "plain", id: "later",
      onclick() { phone = ""; store.set("later", Date.now() + DAY); drawNotice(); },
    }, "Do this later"));
}

function connectedCard() {
  return card("mark",
    h("h2", null, "Your phone is connected"),
    h("p", null, work().some(stillDue) ? `Your reminder comes every day at ${hourText(reminderHour())}.`
      : `Nothing is coming up, so it's quiet for now. Your ${hourText(reminderHour())} reminders start when something new is posted.`,
      data.moved ? " To remove the old channel, open it in ntfy, tap the three dots, then Unsubscribe." : ""),
    h("p", null, "Didn't see the test pop up? Send one more. If that doesn't show either, open your phone's Settings, tap Notifications, then ntfy, and turn on Allow Notifications."),
    h("div", { class: "row" }, h("button", {
      type: "button", class: "btn", id: "got-it", onclick() { phone = ""; drawNotice(); },
    }, "Got it")));
}

async function copy(text, shownIn) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied.");
  } catch {
    getSelection().selectAllChildren(shownIn);
    toast("Press and hold the name to copy it.");
  }
}

/* ---------- Settings ---------- */

function openSettings() {
  $("set-reminder").hidden = !data.topic;
  $("channel").textContent = data.topic || "";
  const next = data.reminder && new Date(data.reminder);
  $("when").textContent = `Every day at ${hourText(reminderHour())}.` + (work().some(stillDue)
    ? next && next > Date.now() ? ` The next one comes ${relativeDay(dayOf(next))}.` : ""
    : " Nothing is coming up right now, so it stays quiet until something new is posted.");
  $("checked").textContent = `Last checked ${ago(checkedAt())}. It's checked about 4 times a day.`;
  $("run").hidden = !runPage;
  $("early").textContent = hourText(reminderHour() + 1);
  $("set-home").hidden = fullScreen;
  $("how").textContent = homeHelp();
  $("settings").showModal();
}

function lock(reason) {
  store.drop("key");
  store.drop("copy");
  first.drop("canvasDashPw");
  key = data = null;
  salt = phone = "";
  if ($("settings").open) $("settings").close();
  $("notice").dataset.kind = "";
  $("notice").replaceChildren();
  $("hello").textContent = reason || "Enter your dashboard password. This device will remember it.";
  $("problem").textContent = "";
  $("password").value = "";
  show("signin");
}

async function signIn(event) {
  event.preventDefault();
  const button = $("enter");
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = "Opening\u2026";
  $("problem").textContent = "";
  try {
    if (await openWithPassword($("password").value, await download())) {
      $("password").value = "";
      $("password").blur();
      offline = false;
      lastLoad = Date.now();
      render();
      scrollTo(0, 0);
    } else {
      $("problem").textContent = "That password didn't work. Try again.";
      $("password").select();
    }
  } catch (error) {
    $("problem").textContent = error.status === 404
      ? "Your list isn't ready yet. On GitHub, run Canvas reminders once, then try again."
      : "Can't reach your list. Check your connection and try again.";
  } finally {
    button.disabled = false;
    button.textContent = "Open my list";
  }
}

/* ---------- Pull down to refresh ---------- */

const FAR_ENOUGH = 64;
let start = null, pulled = 0;

function setPull(distance, state, text) {
  $("app").style.transform = distance ? `translateY(${distance}px)` : "";
  $("app").classList.toggle("pulling", state === "pulling" || state === "ready");
  $("pull").className = state;
  $("pull").querySelector("span").textContent = text;
  $("pull").querySelector("use").setAttribute("href", state === "busy" ? "#i-refresh" : "#i-down");
}

addEventListener("touchstart", event => {
  const touch = event.touches[0];
  start = data && !refreshing && event.touches.length === 1 && scrollY <= 0 && !$("settings").open
    ? { x: touch.clientX, y: touch.clientY, ours: false } : null;
  pulled = 0;
}, { passive: true });

addEventListener("touchmove", event => {
  if (!start) return;
  const down = event.touches[0].clientY - start.y;
  const across = Math.abs(event.touches[0].clientX - start.x);
  if (!start.ours) {
    if (down < 0 || across > Math.max(8, down)) { start = null; return; }   // scrolling, not pulling
    if (down <= across) return;   // not clear yet
    start.ours = down > 6;
  }
  if (event.cancelable) event.preventDefault();
  if (!start.ours) return;
  pulled = Math.min(Math.max(0, down - 6) * 0.5, 104);
  const ready = pulled >= FAR_ENOUGH;
  setPull(pulled, ready ? "ready" : "pulling", ready ? "Let go to refresh" : "Pull to refresh");
}, { passive: false });

async function endPull() {
  if (!start || !start.ours) { start = null; return; }
  start = null;
  if (pulled < FAR_ENOUGH) return setPull(0, "", "Pull to refresh");
  setPull(56, "busy", "Refreshing");
  await refresh(true);
  setPull(0, "", "Pull to refresh");
}
addEventListener("touchend", endPull);
addEventListener("touchcancel", () => { pulled = 0; endPull(); });

/* ---------- Buttons and timing ---------- */

$("form").addEventListener("submit", signIn);
$("reveal").addEventListener("click", () => {
  const hidden = $("password").type === "password";
  $("password").type = hidden ? "text" : "password";
  $("reveal").textContent = hidden ? "Hide" : "Show";
  $("reveal").setAttribute("aria-pressed", String(hidden));
  $("password").focus();
});
$("refresh").addEventListener("click", () => refresh(true));
$("gear").addEventListener("click", openSettings);
$("close").addEventListener("click", () => $("settings").close());
$("settings").addEventListener("click", event => {   // a tap outside closes it
  const box = $("settings").getBoundingClientRect();
  if (event.target === $("settings") && (event.clientY < box.top || event.clientY > box.bottom
      || event.clientX < box.left || event.clientX > box.right)) $("settings").close();
});
$("copy").addEventListener("click", () => copy(data.topic, $("channel")));
$("again").addEventListener("click", () => {
  phone = "setup";
  $("notice").dataset.kind = "";   // start over, even if the steps are already showing
  $("settings").close();
  drawNotice();
  scrollTo(0, 0);
});
$("lock").addEventListener("click", () => lock());
if (runPage) $("run").href = runPage;
for (const link of document.querySelectorAll("a.repo")) if (repo) link.href = repo;

let shownDay = "";
function keepCurrent() {
  if (document.hidden || !data) return;
  const day = today();
  if (shownDay && shownDay !== day) { keepShown.clear(); render(); refresh(); } else refreshText();
  shownDay = day;
}
setInterval(keepCurrent, 30000);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  keepCurrent();
  watchForTest();
  if (data && Date.now() - lastLoad > 5 * 6e4) refresh();
});
addEventListener("online", () => { if (data) refresh(); });
addEventListener("storage", event => {   // checked off in another tab
  if (event.key === "due.done" && data) { done = store.get("done", {}); render(); }
});

/* ---------- Start ---------- */

async function begin() {
  const saved = store.get("key");
  const kept = store.get("copy");
  if (saved && kept && saved.salt === kept.salt) {
    try {   // show the last list at once, then look for a newer one
      await openWith(await makeKey(toBytes(saved.bits)), kept);
      render();
      shownDay = today();
      refresh();
      return;
    } catch { data = null; }
  }
  const password = first.read("canvasDashPw");
  if (!password && !saved) return show("signin");
  try {
    const sealed = await download();
    if (saved && saved.salt === sealed.salt) await openWith(await makeKey(toBytes(saved.bits)), sealed);
    else if (!password || !(await openWithPassword(password, sealed))) return lock(saved ? "Your password was changed. Enter the new one." : "");
    lastLoad = Date.now();
    render();
    shownDay = today();
  } catch {
    show("signin");
    $("problem").textContent = "Can't reach your list. Check your connection and try again.";
  }
}
begin();

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => { /* works without it */ });

})();
