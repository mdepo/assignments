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
let relocked = false;    // the password was changed on GitHub, so this device can't open newer lists
let stamp = 0;           // when GitHub saved the list we have
let asking = false;      // the password screen is open on purpose, so leave it there
let lastLoad = 0;
let arrived = false;     // the list has made its entrance
let phone = "";          // "setup" when asked for in Settings, "connected" once the test arrived
const opened = new Set();     // folded parts that are open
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

/** The same for drawings. */
function s(tag, props, ...children) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(props || {})) if (value != null) el.setAttribute(name, value);
  el.append(...children.flat(Infinity).filter(child => child != null && child !== false && child !== ""));
  return el;
}
const icon = name => s("svg", { class: "icon", "aria-hidden": "true" }, s("use", { href: "#i-" + name }));

/** Run something that redraws the page, then put the focus back where it was. */
function keepFocus(draw) {
  const id = document.activeElement && document.activeElement.id;
  draw();
  if (id && $(id) && document.activeElement !== $(id)) $(id).focus({ preventScroll: true });
}

const pause = ms => new Promise(done => setTimeout(done, ms));
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const clip = (text, max) => text.length <= max ? text : text.slice(0, max - 1).replace(/\s+\S*$/, "") + "\u2026";

const toastBox = $("toast");
let toastTimer;
function toast(text, label, action) {
  const box = toastBox;
  (document.querySelector("dialog[open]") || document.body).append(box);   // an open panel would cover it
  box.replaceChildren(h("span", null, text),
    label ? h("button", { type: "button", onclick: () => { hideToast(); action(); } }, label) : "");
  box.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, label ? 7000 : Math.max(3200, text.length * 80));
}
function hideToast() { toastBox.classList.remove("show"); }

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
/** The time of day as a number: 14.5 is 2:30 PM */
function hourOf(moment) {
  const part = {};
  for (const { type, value } of format({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }, zone()).formatToParts(moment)) part[type] = Number(value);
  return part.hour + part.minute / 60;
}
const reminderHour = () => data.hour ?? 9;
const hourText = hour => `${hour % 12 || 12}:00\u00a0${hour % 24 < 12 ? "AM" : "PM"}`;

/* ---------- Locking and unlocking ---------- */

const toBytes = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
function toText(buffer) {
  let text = "";
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
  return btoa(text);
}

/** Phones add capital letters, spaces and curly quotes on their own, so none of those count.
 *  The script on GitHub tidies the password in exactly the same way. */
function tidy(password) {
  return password.normalize("NFKC").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
    .replace(/[-\u2013\u2014]+/g, "-").replace(/\s+/g, "").toLowerCase();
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
  stamp = Date.parse(sealed.at) || 0;
  relocked = false;
  data = list;
  store.set("copy", sealed);
  takeIn();
}

/** Unlock with a password and remember it. Returns false if the password is wrong. */
async function openWithPassword(password, sealed) {
  let bits = await keyBits(tidy(password), sealed);
  try { await openWith(await makeKey(bits), sealed); } catch {
    if (tidy(password) === password) return false;
    bits = await keyBits(password, sealed);   // lists from before capital letters stopped counting
    try { await openWith(await makeKey(bits), sealed); } catch { return false; }
  }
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

let marks = [];   // when things are due today
let refreshing = null;
function refresh(tell) {
  refreshing = refreshing || loadNewest().finally(() => { refreshing = null; });
  return refreshing.then(result => {
    if (!tell || !data || result === "relocked") return;   // the notice says it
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
    if (Date.parse(sealed.at) < stamp) {
      // The website is still catching up. Ours is newer.
    } else if (sealed.salt === salt) {
      await openWith(key, sealed);
    } else if (!(first.read("canvasDashPw") && await openWithPassword(first.read("canvasDashPw"), sealed))) {
      relocked = true;   // keep showing the list we can open, and offer to enter the new password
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
  if (relocked) return "relocked";
  return data.updated === before ? "same" : "new";
}

/* ---------- Drawing the page ---------- */

function show(view) {
  $("signin").hidden = view !== "signin";
  $("app").hidden = view !== "app";
  fitSky();
}

function render() {
  if (!data || asking) return;
  show("app");
  $("list").classList.toggle("arrive", !arrived);
  arrived = true;
  keepFocus(() => {
    drawTop();
    drawNotice();
    drawClasses();
    drawList();
    drawFoot();
  });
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
  $("next").textContent = next
    ? `Next: ${clip(next.title, 46)}, ${next.day === day ? "" : relativeDay(next.day) + " at "}${sayTime(next.at)}`
    : (recentWork().some(item => !isDone(item)) ? "Nothing is coming up." : "You're all caught up.")
      + " New work from Canvas appears here on its own.";

  const days = Array.from({ length: 7 }, (_, n) => shift(day, n));
  const byDay = days.map(d => work().filter(item => item.day === d));
  $("week").hidden = !byDay.some(list => list.length);
  $("week").replaceChildren(...days.map((d, n) => {
    const due = byDay[n].filter(stillDue).length;
    const finished = byDay[n].length > 0 && byDay[n].every(isDone);
    const label = `${longDay(d)}: ${due ? due + " due" : finished ? "all done" : "nothing due"}`;
    const inside = [h("span", null, sayDay(d, { weekday: "short" })), h("b", null, String(Number(d.slice(8)))),
      h("em", null, due > 3 ? String(due) : due ? Array.from({ length: due }, () => h("i")) : finished ? icon("check") : "")];
    return byDay[n].length
      ? h("button", { type: "button", id: "week-" + d, class: n ? "" : "now", "aria-label": label, onclick: () => jumpTo(d) }, inside)
      : h("div", { class: n ? "" : "now", role: "img", "aria-label": label }, inside);
  }));

  // One mark on the sky for each time something is due today.
  const times = new Map();
  for (const item of todays) times.set(+item.at, [...(times.get(+item.at) || []), item]);
  marks = [...times].map(([at, list]) => ({
    hour: hourOf(at) || 24, label: sayTime(at).replace(":00", ""),
    state: list.every(isDone) ? "done" : at > Date.now() ? "due" : "missed",
  }));
  $("sky").classList.toggle("calm", !marks.length);
  $("app").classList.toggle("empty", !items.length);
  drawSky($("sky"), marks);
}

/* ---------- The sky: what time it is, and when things are due ---------- */

// hour, then five colours: top of the sky, behind the words, at the horizon, water, deep water
const SKY = [
  [0, 0x050a1c, 0x0c1a40, 0x2b4684, 0x0f2048, 0x060d24],
  [5, 0x070e26, 0x13234f, 0x3a5796, 0x14284f, 0x080f28],
  [6.2, 0x1b3a7c, 0x55588f, 0xffb58c, 0x3f5a94, 0x182a58],
  [7.5, 0x0f50b4, 0x2466c4, 0xffe3bd, 0x2a6dba, 0x10448c],
  [10, 0x0a50c0, 0x1668d8, 0xa6e0ff, 0x146ac8, 0x0a4796],
  [15.5, 0x0a50c0, 0x1668d8, 0xa6e0ff, 0x146ac8, 0x0a4796],
  [17, 0x174a9e, 0x3a68b4, 0xffd596, 0x2c5f9f, 0x153c74],
  [18, 0x262f74, 0x99456f, 0xffa565, 0x5b3d73, 0x241f4c],
  [19.2, 0x121b49, 0x363a78, 0xc56f80, 0x262b5e, 0x0f1439],
  [20.5, 0x070e28, 0x12234f, 0x35528f, 0x10204a, 0x070f28],
  [24, 0x050a1c, 0x0c1a40, 0x2b4684, 0x0f2048, 0x060d24],
];
// left and down in percent, size. The first ones sit beside the words, the others below them.
const STARS = [[[57, 9, 1], [63, 31, .8], [69, 5, .9], [97, 6, .8], [92, 80, 1.1], [96, 95, .8], [87, 97, .9]],
  [[7, 18, 1], [15, 58, .8], [27, 30, 1.2], [38, 64, .7], [46, 14, .9], [55, 46, 1.1], [63, 70, .8], [70, 20, 1], [93, 34, .9], [88, 74, .7]]];

const blend = (a, b, t) => "#" + [16, 8, 0].map(bit =>
  Math.round((a >> bit & 255) * (1 - t) + (b >> bit & 255) * t).toString(16).padStart(2, "0")).join("");

function skyAt(hour) {
  const n = Math.max(1, SKY.findIndex(row => row[0] > hour));
  const from = SKY[n - 1], to = SKY[n];
  return from.slice(1).map((colour, i) => blend(colour, to[i + 1], (hour - from[0]) / (to[0] - from[0])));
}

/** The sun climbs from 6 AM, crosses the horizon at 6 PM and is deepest at midnight. */
function drawSky(box, due = []) {
  const scene = box.querySelector(".scene"), view = box.querySelector(".view");
  const w = box.clientWidth, tall = box.clientHeight, top = view.offsetTop, room = view.offsetHeight;
  if (!w) return;
  const hour = hourOf(new Date());
  const sign = [w, tall, top, room, Math.floor(hour * 30), JSON.stringify(due)].join();
  if (scene.dataset.sign === sign) return;   // still the same picture
  scene.dataset.sign = sign;

  const [high, middle, low, water, deep] = skyAt(hour);
  const clock = $("strip").offsetHeight;   // the part of the sky under the phone's own clock
  const day = hour >= 6 && hour < 18.4;
  const dark = Math.min(1, Math.max(0, (Math.abs(hour - 12) - 6.6) / 1.4));   // 0 by day, 1 at night
  const sea = Math.round(top + room * (due.length ? .58 : .7));
  const rise = Math.min(sea - top - (due.length ? 38 : 30), 130), dip = Math.min(top + room - sea - 14, rise);
  const place = at => {
    const t = Math.max(6, at), height = Math.sin(Math.PI * (t - 6) / 12);
    return [28 + (w - 60) * (t - 6) / 18, sea - height * (height > 0 ? rise : dip)];
  };
  const id = name => (box.id || "in") + "-" + name, paint = name => `url(#${id(name)})`;
  const stops = (...list) => list.map(([offset, colour, opacity]) => s("stop", { offset, "stop-color": colour, "stop-opacity": opacity }));

  const [x, y] = place(hour);
  const lamp = day ? [x, y] : [w * .77, top + 24];   // the sun, or the moon
  const warm = day ? Math.min(1, Math.max(0, (sea - y) / 70)) : 0;
  const sun = blend(0xffb14f, 0xfff0ad, warm);
  const boat = lamp[0] < w / 2 ? w * .74 : w * .27;
  const glints = [[9, 40], [18, 26], [28, 34], [39, 16], [50, 22]].filter(([down]) => sea + down < tall - 6);

  const path = [];
  for (let t = 6; t <= 24; t += .25) path.push([t, ...place(t)]);
  const line = points => "M" + points.map(point => `${point[1].toFixed(1)} ${point[2].toFixed(1)}`).join("L");
  const now = [hour, x, y];

  scene.setAttribute("viewBox", `0 0 ${w} ${tall}`);
  scene.replaceChildren(s("g", null,
    s("defs", null,
      s("linearGradient", { id: id("air"), gradientUnits: "userSpaceOnUse", x1: 0, y1: 0, x2: 0, y2: sea },
        stops([0, high], [clock / sea, high], [Math.min(.85, Math.max(.45, (top + 6) / sea)), middle], [1, low])),
      s("linearGradient", { id: id("water"), gradientUnits: "userSpaceOnUse", x1: 0, y1: sea, x2: 0, y2: Math.max(tall, sea + 60) },
        stops([0, water], [1, deep])),
      s("radialGradient", { id: id("glow") }, stops([0, day ? sun : "#dfe8ff", day ? .75 : .35], [.35, day ? sun : "#dfe8ff", day ? .22 : .12], [1, day ? sun : "#dfe8ff", 0]))),
    s("rect", { width: w, height: sea + 1, fill: paint("air") }),
    dark > 0 && s("g", { fill: "#fff", opacity: (dark * .9).toFixed(2) }, STARS.map((group, below) => group.map(([left, down, r]) =>
      s("circle", { cx: w * left / 100, cy: below ? top + (sea - top) * down / 100 : top * down / 100, r })))),
    (day || !due.length) && s("circle", { cx: lamp[0], cy: lamp[1], r: 52, fill: paint("glow") }),
    day ? s("circle", { cx: x, cy: y, r: 17, fill: sun })
      : !due.length && s("path", { d: "M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z", transform: `translate(${lamp[0] - 21} ${lamp[1] - 21}) scale(1.75)`, fill: "#fdf6da" }),
    dark < 1 && s("g", { fill: "#fff", opacity: ((1 - dark) * .62).toFixed(2) },
      [[.84, .34, .66], [.1, .46, .84]].slice(0, due.length ? 1 : 2).map(([left, up, size]) => s("path", {
        d: "M8 24a9 9 0 0 1 1-18 14 14 0 0 1 27-3 11 11 0 0 1 16 8 7 7 0 0 1 0 13z",
        transform: `translate(${w * left} ${sea - 26 - (sea - top) * up}) scale(${size})`,
      }))),
    s("rect", { y: sea, width: w, height: Math.max(0, tall - sea), fill: paint("water") }),
    (day || !due.length) && s("g", { fill: day ? sun : "#e9efff", opacity: day ? .55 : .4 },
      glints.map(([down, wide], n) => s("rect", { x: lamp[0] - wide / 2 + (n % 2 ? 5 : -4), y: sea + down, width: wide, height: 3, rx: 1.5 }))),
    [22, 50, 86].map((down, n) => sea + down < tall && s("path", {
      d: `M0 ${sea + down}q${w / 8} ${n % 2 ? 7 : -7} ${w / 4} 0t${w / 4} 0 ${w / 4} 0 ${w / 4} 0V${tall}H0z`, fill: deep, opacity: .34 })),
    !due.length && s("g", { transform: `translate(${boat} ${sea + 7})` }, s("g", { class: "boat" },
      s("path", { d: "M2-6V-50Q23-27 26-6z", fill: blend(0xffffff, 0xaebbe0, dark) }),
      s("path", { d: "M-3-6V-42Q-17-21-20-6z", fill: blend(0xd7e6ff, 0x8393c4, dark) }),
      s("path", { d: "M-25-2H29Q24 9 14 10H-11Q-21 9-25-2z", fill: blend(0xffffff, 0xc9d3ee, dark) }),
      s("path", { d: "M-22 4H26Q22 9 14 10H-11Q-19 9-22 4z", fill: "#ffd84d" }))),
    due.length > 0 && [
      s("path", { d: line([now, ...path.filter(point => point[0] > hour)]), fill: "none", stroke: "#fff", "stroke-width": 3, "stroke-linecap": "round", "stroke-dasharray": "0 8", opacity: .8 }),
      hour > 6 && s("path", { d: line([...path.filter(point => point[0] < hour), now]), fill: "none", stroke: "#fff", "stroke-width": 3, "stroke-linecap": "round" }),
      day ? s("circle", { cx: x, cy: y, r: 17, fill: sun, stroke: "#fff", "stroke-width": 3 })
        : [s("circle", { cx: x, cy: y, r: 17, fill: "#fff", opacity: .25 }), s("circle", { cx: x, cy: y, r: 9, fill: "#fff" })],
      dueMarks(due, place, w, [x, y], top - 4, top + room)]));
  $("strip").style.background = high;
}

// The sky fits the screen, and runs under the clock when the phone lets it.
function fitSky() {
  document.documentElement.classList.toggle("under", $("strip").offsetHeight > 0);
  if (!$("app").hidden) drawSky($("sky"), marks);
  if (!$("signin").hidden) drawSky(document.querySelector("#signin .sky"));
}

/** A dot on the curve for each deadline, with its time where there is room. */
function dueMarks(due, place, w, [nowX, nowY], ceiling, floor) {
  const taken = [[nowX - 20, nowX + 20, nowY - 20, nowY + 20]];
  const spots = due.map(mark => place(mark.hour));
  for (const [x, y] of spots) taken.push([x - 10, x + 10, y - 10, y + 10]);
  return due.map((mark, n) => {
    const [x, y] = spots[n], wide = mark.label.length * 7.3 + 18;
    const middle = Math.min(w - 10 - wide / 2, Math.max(10 + wide / 2, x));
    const label = [y - 38, y + 15, nowY - 48].map(up => [middle - wide / 2, middle + wide / 2, up, up + 24])
      .find(box => box[2] >= ceiling && box[3] <= floor && !taken.some(other => box[0] < other[1] && box[1] > other[0] && box[2] < other[3] && box[3] > other[2]));
    if (label) taken.push(label);
    return [
      s("circle", { cx: x, cy: y, r: 8.5, fill: mark.state === "due" ? "#ffd84d" : "#fff", stroke: mark.state === "due" ? "#fff" : "#1a5bdc", "stroke-width": mark.state === "due" ? 3 : 0, opacity: mark.state === "missed" ? .6 : 1 }),
      mark.state === "done" && s("path", { d: `M${x - 3.8} ${y + .3}l2.7 2.8 5-5.6`, fill: "none", stroke: "#1a5bdc", "stroke-width": 2.4, "stroke-linecap": "round", "stroke-linejoin": "round" }),
      label && s("rect", { x: label[0], y: label[2], width: wide, height: 24, rx: 12, fill: "#04102e", opacity: .55 }),
      label && s("text", { x: middle, y: label[2] + 16.6, "text-anchor": "middle" }, mark.label)];
  });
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
  }, code && h("i", { class: tone(code) }), code || "All classes")));
}

/** Each class keeps one colour. */
function tone(code) {
  const codes = [...new Set(items.map(item => item.code))].sort();
  return "c" + (codes.indexOf(code) % 8);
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
  return h("li", { class: `item ${tone(item.code)}${isDone(item) ? " done" : ""}`, id: "item-" + item.id },
    event ? h("span", { class: "dot" }, icon("calendar"))
      : h("input", {
        type: "checkbox", class: "tick", id: "tick-" + item.id, checked: isDone(item), "aria-label": `Done: ${item.title}`,
        onchange: change => check(item, change.target.checked),
      }),
    h("button", { type: "button", class: "open", id: "open-" + item.id, "aria-haspopup": "dialog", onclick: () => openDetail(item) },
      h("span", { class: "title" }, item.title),
      h("span", { class: "meta" },
        item.code && h("span", { class: "code" }, item.code),
        h("span", { class: missed ? "late" : "", "data-time": withDay ? "" : item.id }, timeText(item, withDay)),
        event && h("span", null, "Calendar event"),
        !isDone(item) && (moved && wasDay !== item.day ? h("span", { class: "flag" }, `Moved from ${sayDay(wasDay)}`)
          : isNew && h("span", { class: "flag" }, "New"))),
      icon("more")));
}

/** Check something off, or undo it. The row stays where it is until the next refresh. */
function check(item, on) {
  keepShown.add(item.id);
  setDone(item.id, on);
  const li = $("item-" + item.id);
  if (li) {
    li.classList.toggle("done", on);
    li.querySelector(".tick").checked = on;
  }
  refreshText();
}

/* ---------- Panels ---------- */

function openDetail(item) {
  const event = item.kind === "event", panel = $("detail");
  const wait = !event && !isDone(item) && item.day === today() ? soon(item.at) : "";
  panel.className = tone(item.code);
  panel.replaceChildren(
    h("div", { class: "top" }, h("span", { class: "tag" }, item.code || "Canvas"),
      h("button", { type: "button", class: "round", "aria-label": "Close", onclick: () => closePanel(panel) }, icon("close"))),
    h("h2", { id: "detail-title", tabIndex: -1, autofocus: true }, item.title),
    h("ul", { class: "facts" },
      h("li", null, icon(event ? "calendar" : "clock"), h("p", null,
        `${event ? "" : "Due "}${longDay(item.day)}${event && item.allDay ? "" : `, ${sayTime(item.at)}`}`, wait && h("small", null, wait))),
      item.course && h("li", null, icon("class"), h("p", null, item.course))),
    item.about && h("p", { class: "about" }, item.about),
    h("div", { class: "row" },
      /^https:\/\//.test(item.url || "") && h("a", { class: "btn", href: item.url, target: "_blank", rel: "noopener" }, "Open in Canvas"),
      !event && h("button", {
        type: "button", class: "btn quiet", id: "detail-done",
        onclick() { check(item, !isDone(item)); closePanel(panel); },
      }, isDone(item) ? "Mark not done" : "Mark done")));
  panel.showModal();
  panel.scrollTop = 0;
}

function closePanel(panel) {
  if (calm.matches || panel.classList.contains("closing")) return panel.close();
  panel.classList.add("closing");
  panel.style.transform = "";
  setTimeout(() => { panel.classList.remove("closing"); panel.close(); }, 200);
}

/** On a phone, a panel can also be pulled down to close it. */
function letItSlide(panel) {
  let start = null, moved = 0;
  panel.addEventListener("touchstart", event => {
    const touch = event.touches[0];
    start = innerWidth <= 600 && event.touches.length === 1 && panel.scrollTop <= 0 ? { x: touch.clientX, y: touch.clientY } : null;
    moved = 0;
  }, { passive: true });
  panel.addEventListener("touchmove", event => {
    if (!start) return;
    const down = event.touches[0].clientY - start.y;
    if (!moved && (down < 0 || Math.abs(event.touches[0].clientX - start.x) > Math.max(8, down))) { start = null; return; }
    if (down < 6 && !moved) return;
    if (event.cancelable) event.preventDefault();
    moved = Math.max(1, down);
    panel.style.transform = `translateY(${moved}px)`;
  }, { passive: false });
  const letGo = () => {
    if (!start) return;
    start = null;
    if (moved > 110) closePanel(panel); else panel.style.transform = "";
  };
  panel.addEventListener("touchend", letGo);
  panel.addEventListener("touchcancel", () => { moved = 0; letGo(); });
  panel.addEventListener("click", event => {   // a tap outside closes it
    const box = panel.getBoundingClientRect();
    if (event.target === panel && (event.clientY < box.top || event.clientY > box.bottom
        || event.clientX < box.left || event.clientX > box.right)) closePanel(panel);
  });
}

/** Update counts and times without rebuilding the list. */
function refreshText() {
  keepFocus(drawTop);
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
  const kind = phone || (relocked ? "relocked" : canvasDown ? "canvas" : quiet && !offline ? "quiet"
    : data.topic && !connected && !(store.get("later", 0) > Date.now()) ? "setup"
    : iphone && !fullScreen && data.topic && !store.get("home") ? "home" : "");
  const box = $("notice");
  if (box.dataset.kind === kind) return;   // leave a half-finished setup alone
  box.dataset.kind = kind;
  const make = { relocked: relockedCard, setup: setupCard, connected: connectedCard, canvas: canvasCard, quiet: quietCard, home: homeCard }[kind];
  box.replaceChildren(make ? make() : "");
}

const card = (look, ...children) => h("section", { class: "note " + look }, children);

function relockedCard() {
  return card("mark", h("h2", null, "Your password was changed"),
    h("p", null, "This is the last list this device could open. Enter the new password to keep it up to date."),
    h("div", { class: "row" }, h("button", {
      type: "button", class: "btn", id: "enter-new", onclick: () => askPassword("Enter your new password. This device will remember it."),
    }, "Enter the new password")));
}

function canvasCard() {
  return card("", h("h2", null, "Canvas isn't answering"),
    h("p", null, `This list is from ${longDay(dayOf(checkedAt()))}. It often fixes itself. If it doesn't, your Canvas calendar link may have changed.`),
    repo && h("div", { class: "row" }, h("a", { class: "btn", href: repo + "#if-canvas-stops-answering", target: "_blank", rel: "noopener" }, "How to fix it")));
}

function quietCard() {
  return card("", h("h2", null, "This list may be out of date"),
    h("p", null, `Canvas was last checked ${ago(checkedAt())}. Open the check page, tap Run workflow, then the green button. Wait a minute, then refresh here.`),
    runPage && h("div", { class: "row" }, h("a", { class: "btn", href: runPage, target: "_blank", rel: "noopener" }, "Open the check page")));
}

function homeCard() {
  return card("", h("h2", null, "Put this on your Home Screen"),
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
          h("button", { type: "button", class: "btn quiet", id: "setup-copy", onclick: event => copy(data.topic, code, event.currentTarget) }, "Copy"),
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

async function copy(text, shownIn, button) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
    setTimeout(() => { button.textContent = "Copy"; }, 2000);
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

/** What went wrong with the password, and what the page is doing about it. */
function say(problem, busy) {
  $("problem").replaceChildren(...[problem, busy && h("span", null, icon("refresh"), h("b", null, busy))].filter(Boolean));
  fitSky();   // the message makes room for itself
}

/** Show the password screen. While there is still a list to go back to, it says so. */
function askPassword(reason) {
  $("hello").textContent = reason || "Enter your dashboard password. This device will remember it.";
  say();
  $("password").value = "";
  $("back").hidden = !data;
  asking = true;
  attempt++;
  show("signin");
  scrollTo(0, 0);
}

function lock(reason) {
  store.drop("key");
  store.drop("copy");
  first.drop("canvasDashPw");
  key = data = null;
  salt = phone = "";
  stamp = 0;
  relocked = arrived = false;
  for (const panel of document.querySelectorAll("dialog[open]")) panel.close();
  $("notice").dataset.kind = "";
  $("notice").replaceChildren();
  askPassword(reason);
}

let attempt = 0;   // a new try makes an older one give up

async function signIn(event) {
  event.preventDefault();
  const button = $("enter"), typed = $("password").value;
  if (button.disabled) return;
  const mine = ++attempt;
  button.disabled = true;
  button.textContent = "Opening\u2026";
  say();
  try {
    const sealed = await download();
    if (await openWithPassword(typed, sealed)) return welcome();
    say("That password doesn't open your list.",
      "Just changed it? Leave this page open. It opens by itself when GitHub is done, usually within 2 minutes.");
    $("password").select();
    keepTrying(typed, sealed.iv, mine);
  } catch (error) {
    say(error.status === 404 ? "Your list isn't ready yet. On GitHub, run Canvas reminders once, then try again."
      : "Can't reach your list. Check your connection and try again.");
  } finally {
    button.disabled = false;
    button.textContent = "Open my list";
  }
}

function welcome() {
  attempt++;
  asking = false;
  $("password").value = "";
  $("password").blur();
  offline = false;
  lastLoad = Date.now();
  render();
  scrollTo(0, 0);
}

/** A new password works once GitHub has saved the list with it. Watch for that for 5 minutes. */
async function keepTrying(typed, seen, mine) {
  const end = Date.now() + 5 * 6e4;
  const stopped = () => mine !== attempt || $("signin").hidden;
  do {
    await pause(6000);
    if (stopped()) return;
    try {
      const sealed = await download();
      if (sealed.iv === seen || stopped()) continue;
      seen = sealed.iv;
      if (await openWithPassword(typed, sealed)) return welcome();
    } catch { /* no connection: try again */ }
  } while (Date.now() < end);
  if (!stopped()) say("It still doesn't open. Check the password, or make a new one with the steps below.");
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
  start = data && !refreshing && event.touches.length === 1 && scrollY <= 0 && !document.querySelector("dialog[open]")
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
document.querySelector("#signin details").addEventListener("toggle", fitSky);
$("reveal").addEventListener("click", () => {
  const hidden = $("password").type === "password";
  $("password").type = hidden ? "text" : "password";
  $("reveal").textContent = hidden ? "Hide" : "Show";
  $("reveal").setAttribute("aria-pressed", String(hidden));
  $("password").focus();
});
$("refresh").addEventListener("click", () => refresh(true));
$("gear").addEventListener("click", openSettings);
$("close").addEventListener("click", () => closePanel($("settings")));
document.querySelectorAll("dialog").forEach(letItSlide);
$("copy").addEventListener("click", () => copy(data.topic, $("channel"), $("copy")));
$("again").addEventListener("click", () => {
  phone = "setup";
  $("notice").dataset.kind = "";   // start over, even if the steps are already showing
  $("settings").close();
  drawNotice();
  scrollTo(0, 0);
});
$("lock").addEventListener("click", () => lock());
$("back").addEventListener("click", () => { attempt++; asking = false; render(); });
if (runPage) $("run").href = runPage;
for (const link of document.querySelectorAll("a[data-page]")) if (repo) link.href = repo + link.dataset.page;

addEventListener("resize", fitSky);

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
    say("Can't reach your list. Check your connection and try again.");
  }
}
begin();

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => { /* works without it */ });

})();
