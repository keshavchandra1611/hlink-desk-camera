// The page: asks for pictures through window.radio and draws whatever state the main process sends.
import type { AskResult, DeskReport, RadioApi, Shot, ShotStatus, State } from "../shared/types";
import { BATTERY_CORRECTION, BATTERY_EMPTY_MV, BATTERY_FULL_MV, STAMP_PICTURES } from "../shared/flags.js";

declare global { interface Window { radio: RadioApi; } }

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => el<HTMLInputElement>(id);

const WORDS: Record<ShotStatus, string> = {
  asked: "asked, waiting for the camera", receiving: "receiving", done: "received",
  incomplete: "incomplete", "no answer": "no answer", damaged: "damaged", stopped: "stopped",
};
const statusClass = (s: ShotStatus) => (s === "done" ? "done" : s === "asked" || s === "receiving" ? "busy" : "bad");
const fileUrl = (p: string) => encodeURI("file://" + p.replace(/\\/g, "/"));
const seconds = (ms: number) => (ms / 1000).toFixed(2) + " s";
const clock = (ms: number) => new Date(ms).toLocaleTimeString();
const clockMs = (ms: number) => { const d = new Date(ms), two = (n: number) => String(n).padStart(2, "0");
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`; };

let state: State | null = null;
let selected: string | null = null;     // "request:desk" shown in the big view
const id = (s: Shot) => `${s.run}:${s.desk}`;
let stripSig = "", gridSig = "";
let follow = true;                      // keep showing the newest picture
let timer: number | undefined;
let shownFile = "";
let resetting = false;               // Reset pressed, receiver board not back yet
let resetAt = 0;

// How the big picture is shown: quarter turns, mirror (left-right) and flip (top-bottom), remembered per desk on
// this computer. Only the view changes; the saved picture file stays as the camera sent it.
interface Turn { rot: number; mirror: boolean; flip: boolean }
let viewDesk = 1;
function turnOf(desk: number): Turn {
  try { const t = JSON.parse(localStorage.getItem(`turn:${desk}`) ?? "null") as Turn | null; if (t) return { rot: (Number(t.rot) || 0) % 360, mirror: !!t.mirror, flip: !!t.flip }; } catch { /* default below */ }
  return { rot: 0, mirror: false, flip: false };
}
function setTurn(change: (t: Turn) => Turn): void {
  localStorage.setItem(`turn:${viewDesk}`, JSON.stringify(change(turnOf(viewDesk))));
  shownFile = ""; render();
}
function turnButtons(): void {
  const t = turnOf(viewDesk);
  el("mirror").classList.toggle("on", t.mirror); el("flip").classList.toggle("on", t.flip);
  const words = [t.rot ? `turned ${t.rot}°` : "", t.mirror ? "mirrored" : "", t.flip ? "flipped" : ""].filter(Boolean);
  el("turnNote").textContent = `desk ${viewDesk}: ` + (words.length ? words.join(", ") : "as sent");
}
function picture(file: string, alt: string, t: Turn): HTMLElement {
  const img = document.createElement("img");
  img.alt = alt;
  if (t.rot || t.mirror || t.flip) img.onload = () => {
    const w = img.naturalWidth, h = img.naturalHeight, side = t.rot % 180 !== 0;
    const c = document.createElement("canvas");
    c.width = side ? h : w; c.height = side ? w : h;
    const g = c.getContext("2d");
    if (!g) return;
    g.translate(c.width / 2, c.height / 2);
    g.scale(t.mirror ? -1 : 1, t.flip ? -1 : 1);       // mirror and flip apply to the picture as it is seen
    g.rotate(t.rot * Math.PI / 180);
    g.drawImage(img, -w / 2, -h / 2);
    img.replaceWith(c);
  };
  img.src = fileUrl(file);
  return img;
}

async function ask(): Promise<void> {
  if (state?.shots.some(s => s.status === "asked" || s.status === "receiving")) return;   // one at a time
  el("message").textContent = "";
  const r = await window.radio.ask(Number(input("from").value), Number(input("to").value));
  if (r.error) el("message").textContent = r.error;
  else if (r.run !== undefined) follow = true;
}

function setAuto(): void {
  window.clearInterval(timer);
  window.setTimeout(render, 0);
  if (input("auto").checked) timer = window.setInterval(ask, Math.max(3, Number(input("every").value)) * 1000);
}

/** Temporary (flag STAMP_PICTURES): when the picture was clicked, shown over its right corner. */
function stamp(s: Shot): HTMLElement {
  const d = new Date(s.asked), two = (n: number) => String(n).padStart(2, "0");
  const box = document.createElement("div");
  box.className = "stamp";
  box.textContent = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}  ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`;
  box.title = "Time the picture was asked for (button press). The camera takes it within about a second after.";
  return box;
}

function cell(text: string, className?: string): HTMLTableCellElement {
  const td = document.createElement("td");
  if (className) { const span = document.createElement("span"); span.className = className; span.textContent = text; td.append(span); }
  else td.textContent = text;
  return td;
}

function details(s: Shot): void {
  const rows: [string, string, string?][] = [
    ["Status", WORDS[s.status], "status " + statusClass(s.status)],
    ["Total time", s.doneMs !== undefined ? seconds(s.doneMs) + " (button press to picture)"
      : s.status === "asked" || s.status === "receiving" ? seconds(Date.now() - s.asked) + " so far" : "no picture", "total"],
    ["Request", `#${s.run}, desk${s.to > s.from ? `s ${s.from} to ${s.to}` : ` ${s.from}`}`],
    ["Asked at", clockMs(s.asked)],
  ];
  if (s.doneMs !== undefined) rows.push(["Received at", clockMs(s.asked + s.doneMs)]);
  if (s.desk !== undefined) rows.push(["From desk", String(s.desk)]);
  if (s.bytes) rows.push(["Size", (s.bytes / 1024).toFixed(1) + " KB"]);
  if (s.total) rows.push(["Frames", `${s.got} of ${s.total}` + (s.copies ? ` (${s.copies} heard with repeats)` : "")]);
  if (s.firstMs !== undefined) rows.push(["Button press to first frame", seconds(s.firstMs)]);
  if (s.firstMs !== undefined && s.doneMs !== undefined) rows.push(["First frame to picture", seconds(s.doneMs - s.firstMs)]);
  if (s.airMs !== undefined) rows.push(["Time on air", seconds(s.airMs)]);
  if (s.rssi !== undefined) rows.push(["Signal", s.rssi + " dBm"]);
  if (s.dropped) rows.push(["Dropped in receiver", String(s.dropped)]);
  if (s.retries) rows.push(["Asked again", s.retries + (s.retries === 1 ? " time" : " times")]);
  if (s.file) rows.push(["File", s.file.split("/").slice(-2).join("/")]);
  const body = document.createElement("tbody");
  for (const [k, v, c] of rows) { const tr = document.createElement("tr"); tr.append(cell(k), cell(v, c)); body.append(tr); }
  el("info").replaceChildren(body);
}

// Where the time of one picture went: the camera reports its own step times with the picture, the rest is measured here.
function steps(s: Shot): void {
  const body = document.createElement("tbody");
  const line = (name: string, note: string, ms: number | undefined, total: number, text?: string) => {
    const tr = document.createElement("tr"), a = document.createElement("td"), b = document.createElement("td");
    const n = document.createElement("div"); n.textContent = name;
    const small = document.createElement("div"); small.className = "hint"; small.textContent = note;
    a.append(n, small);
    if (ms !== undefined && total > 0) {
      const bar = document.createElement("div"); bar.className = "bar";
      bar.style.width = Math.max(2, Math.min(100, Math.round(100 * ms / total))) + "%"; a.append(bar);
    }
    b.textContent = text ?? (ms !== undefined ? seconds(ms) : "–"); b.className = "time";
    tr.append(a, b); body.append(tr);
  };
  const c = s.cam, done = s.doneMs, first = s.firstMs;
  if (done === undefined || first === undefined) {
    line(s.status === "asked" || s.status === "receiving" ? "Waiting for the picture" : "No picture for this request", "", undefined, 0,
         s.status === "asked" || s.status === "receiving" ? seconds(Date.now() - s.asked) : "");
  } else if (!c || c.tx === undefined) {
    line("Button press to first frame", "the camera sent no step times with this picture", first, done);
    line("Picture sent", "first frame to complete picture", done - first, done);
    line("Total", "", done, 0);
  } else {
    const warm = c.bus === undefined;                       // the radio was still on from the picture before
    line("Request reaches the camera", "dashboard, receiver, Bluetooth, desk board, wire", Math.max(0, first - c.tx), done);
    line("Wi-Fi module powers up", warm ? "radio was already on" : "until it shows on USB", warm ? undefined : c.bus, done, warm ? "0" : undefined);
    line("Driver loads", "", warm || c.drv === undefined ? undefined : c.drv - c.bus!, done, warm ? "0" : undefined);
    const from = c.drv ?? 0;
    line("Radio joins the link", "scan one channel, join, see the receiver", c.seen !== undefined ? Math.max(0, c.seen - from) : undefined, done);
    line("Start sending", c.pic !== undefined ? `picture was ready at ${seconds(c.pic)}` : "", c.seen !== undefined ? Math.max(0, c.tx - c.seen) : undefined, done);
    line("Picture sent", "first frame to complete picture", done - first, done);
    line("Total", "button press to picture", done, 0);
  }
  el("steps").replaceChildren(body);
}

function strip(all: Shot[], current: Shot | undefined): void {
  // single requests always; of a many-desk request only the desks that have a picture
  const shots = all.filter(s => s.file || s.to === s.from).slice(0, 40);
  const sig = shots.map(s => id(s) + s.status).join() + "|" + (current ? id(current) : "");
  if (sig === stripSig) return;
  stripSig = sig;
  el("strip").replaceChildren(...shots.map(s => {
    const fig = document.createElement("figure");
    if (current && id(s) === id(current)) fig.className = "selected";
    if (s.file) { const img = document.createElement("img"); img.src = fileUrl(s.file); img.alt = ""; fig.append(img); }
    else { const ph = document.createElement("div"); ph.className = "placeholder"; ph.textContent = WORDS[s.status]; fig.append(ph); }
    const cap = document.createElement("figcaption");
    cap.textContent = `${clock(s.asked)} · desk ${s.desk ?? (s.to > s.from ? `${s.from}–${s.to}` : s.from)}` + (s.doneMs !== undefined ? ` · ${seconds(s.doneMs)}` : "");
    fig.append(cap);
    fig.onclick = () => { selected = id(s); follow = false; render(); };
    return fig;
  }));
}

/** One tile per desk of the newest many-desk request. */
function grid(all: Shot[], current: Shot | undefined): void {
  const first = all[0], panel = el("desks");
  const group = first && first.to > first.from ? all.filter(s => s.run === first.run) : [];
  panel.hidden = !group.length;
  if (!group.length) { gridSig = ""; return; }
  const done = group.filter(s => s.status === "done"), busy = group.some(s => s.status === "asked" || s.status === "receiving");
  const failed = group.filter(s => s.status !== "done" && s.status !== "asked" && s.status !== "receiving").length;
  const took = busy ? Date.now() - first.asked : Math.max(0, ...done.map(s => s.doneMs ?? 0));
  const bytes = done.reduce((n, s) => n + (s.bytes ?? 0), 0), again = group.reduce((n, s) => n + (s.retries ?? 0), 0);
  el("deskSummary").textContent = `Request #${first.run}: ${done.length} of ${group.length} pictures received` +
    (failed ? `, ${failed} failed` : "") + ` · ${seconds(took)}${busy ? " so far" : " in total"} · ${(bytes / 1e6).toFixed(2)} MB` +
    (again ? ` · asked again ${again} times` : "");
  const sig = group.map(s => s.status + (s.retries ?? 0)).join() + "|" + (current ? id(current) : "");
  if (sig === gridSig) return;
  gridSig = sig;
  el("deskGrid").replaceChildren(...group.slice().sort((a, b) => (a.desk ?? 0) - (b.desk ?? 0)).map(s => {
    const b = document.createElement("button");
    b.className = "tile " + statusClass(s.status) + (s.status === "asked" ? " idle" : "") + (current && id(s) === id(current) ? " selected" : "");
    b.textContent = String(s.desk);
    b.title = `desk ${s.desk}: ${WORDS[s.status]}` + (s.doneMs !== undefined ? `, ${seconds(s.doneMs)}` : "") + (s.retries ? `, asked again ${s.retries}x` : "");
    b.onclick = () => { selected = id(s); follow = false; render(); };
    return b;
  }));
}

// ---- desk boards: camera supply, RGB light, battery ----
const percent = (mv: number) => Math.max(0, Math.min(100, Math.round((mv - BATTERY_EMPTY_MV) * 100 / (BATTERY_FULL_MV - BATTERY_EMPTY_MV))));
const REPORT_OLD_MS = 20000;            // a board reports every 5 s; older than this is shown as stale
let lastColour: number[] | null = null;
let batterySig = "";

async function deskAsk(what: Promise<AskResult>): Promise<void> {
  const r = await what;
  el("deskMessage").textContent = r.error ?? "";
}
const range = (): [number, number] => [Number(input("from").value), Number(input("to").value)];
function askLight(rgb: number[] | null): void {
  lastColour = rgb;
  const k = Number(input("bright").value) / 100;
  const c = rgb ? rgb.map(v => (v ? Math.max(1, Math.round(v * k)) : 0)) : [0, 0, 0];
  void deskAsk(window.radio.light(c[0], c[1], c[2], ...range()));
}
el("powerOn").onclick = () => void deskAsk(window.radio.power(true, ...range()));
el("powerOff").onclick = () => void deskAsk(window.radio.power(false, ...range()));
document.querySelectorAll<HTMLButtonElement>("button.colour").forEach(b => { b.onclick = () => askLight(b.dataset.rgb!.split(",").map(Number)); });
el("lightOff").onclick = () => askLight(null);
el("lightAuto").onclick = () => { lastColour = null; void deskAsk(window.radio.lightAuto(...range())); };
input("pick").onchange = () => { const h = input("pick").value; askLight([1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16))); };
input("bright").oninput = () => { el("brightVal").textContent = input("bright").value + "%"; };
input("bright").onchange = () => { if (lastColour) askLight(lastColour); };   // on release: one request is broadcast for 1.5 s

function battery(reported: DeskReport[]): void {
  const now = Date.now();
  const desks = reported.map(d => ({ ...d, millivolts: Math.round(d.millivolts * BATTERY_CORRECTION),
    loadedMillivolts: d.loadedMillivolts === undefined ? undefined : Math.round(d.loadedMillivolts * BATTERY_CORRECTION) }));
  const lowest = desks.filter(d => now - d.at < REPORT_OLD_MS).sort((a, b) => a.millivolts - b.millivolts)[0];
  el("dotBattery").className = "dot " + (!lowest ? "" : percent(lowest.millivolts) > 20 ? "ok" : percent(lowest.millivolts) > 5 ? "warn" : "bad");
  el("textBattery").textContent = !desks.length ? "battery: no report yet" : !lowest ? "battery: no recent report"
    : `battery: ${(lowest.millivolts / 1000).toFixed(2)} V, ${percent(lowest.millivolts)} %` + (desks.length > 1 ? ` (lowest, desk ${lowest.desk})` : "");
  const sig = desks.map(d => `${d.desk}:${d.millivolts}:${d.loadedMillivolts}:${d.power}:${d.listener}:${d.rssi}:${Math.floor((now - d.at) / 1000)}`).join("|");
  if (sig === batterySig || !desks.length) return;
  batterySig = sig;
  const head = document.createElement("tr");
  for (const h of ["Desk", "Battery", "Voltage", "Camera supply", "Camera listener", "Signal", "Last report", "Board"]) { const th = document.createElement("th"); th.textContent = h; head.append(th); }
  const body = document.createElement("tbody");
  body.append(head);
  for (const d of desks) {
    const p = percent(d.millivolts), age = Math.floor((now - d.at) / 1000), tr = document.createElement("tr");
    const meter = document.createElement("span"), fill = document.createElement("i"), bat = document.createElement("td");
    meter.className = "meter" + (p <= 5 ? " empty" : p <= 20 ? " low" : ""); fill.style.width = p + "%"; meter.append(fill);
    bat.append(meter, `${p} %`);
    const when = cell(age < 2 ? "just now" : `${age} s ago`); if (now - d.at >= REPORT_OLD_MS) when.className = "old";
    tr.append(cell(String(d.desk)), bat, cell((d.millivolts / 1000).toFixed(2) + " V" + (d.loadedMillivolts === undefined ? "" : ` (${(d.loadedMillivolts / 1000).toFixed(2)} V under load)`)), cell(d.power ? "ON" : "OFF"), cell(d.listener ? "running" : "not running"),
              cell(`${d.rssi} dBm`), when, cell(d.mac));
    body.append(tr);
  }
  el("battery").replaceChildren(body);
}

const NEEDS = ["step-times", "desk-boards"];      // what this page expects from the main process

function render(): void {
  if (!state) return;
  el("stale").hidden = NEEDS.every(f => state!.features?.includes(f));
  const r = state.receiver, ok = r.connected && r.ready && r.alive;
  el("dotReceiver").className = "dot " + (ok ? "ok" : "bad");
  el("textReceiver").textContent = "receiver: " + (ok ? "connected" : r.connected ? "port open, no answer" : "not connected");
  el("dotNetwork").className = "dot " + (ok && r.network ? "ok" : "warn");
  el("textNetwork").textContent = "camera network: " + (ok && r.network ? "seen" : "not seen yet");
  el("textBoard").textContent = r.mac ? `${r.chip ?? "ESP32"} ${r.mac}, channel ${r.channel}` + (r.badPackets ? `, ${r.badPackets} damaged serial packets` : "") : r.error ?? "no receiver";
  // buttons follow what is happening right now
  const waiting = state.shots.find(s => s.status === "asked" || s.status === "receiving");
  const repeating = input("auto").checked;
  const take = el<HTMLButtonElement>("take"), stop = el<HTMLButtonElement>("stop"), reset = el<HTMLButtonElement>("reset");
  take.disabled = !ok || !!waiting || resetting;
  take.classList.toggle("busy", !!waiting);
  const group = waiting ? state.shots.filter(s => s.run === waiting.run) : [];
  take.textContent = resetting ? "Take picture" : !waiting ? "Take picture"
    : group.length > 1 ? `Receiving… ${group.filter(s => s.status === "done").length}/${group.length} desks`
    : waiting.status === "asked" ? "Asking camera…"
    : waiting.retries ? `Asking again… ${waiting.got ?? 0}/${waiting.total ?? "?"}`
    : `Receiving… ${waiting.got ?? 0}/${waiting.total ?? "?"}`;
  stop.disabled = !waiting && !repeating;
  stop.classList.toggle("active", !stop.disabled);
  stop.textContent = repeating ? "Stop repeating" : "Stop";
  reset.disabled = resetting;
  reset.textContent = resetting ? "Resetting…" : "Reset";
  if (resetting && ok && Date.now() - resetAt > 800) { resetting = false; render(); return; }
  el("repeatNote").textContent = repeating ? `repeating every ${Math.max(3, Number(input("every").value))} s` : "";

  const shots = state.shots;
  if (follow && shots.length) {                           // newest finished picture of the newest request
    const newest = shots.filter(s => s.run === shots[0].run && s.file).sort((a, b) => (b.doneMs ?? 0) - (a.doneMs ?? 0))[0];
    selected = id(newest ?? shots.find(s => s.file) ?? shots[0]);
  }
  const current = shots.find(s => id(s) === selected) ?? shots[0];
  strip(shots, current);
  grid(shots, current);
  if (current) {
    details(current);
    steps(current);
    if (current.file && current.file !== shownFile) {
      viewDesk = current.desk ?? viewDesk;
      el("view").replaceChildren(picture(current.file, `picture from desk ${current.desk}`, turnOf(viewDesk)));
      turnButtons();
      if (STAMP_PICTURES) el("view").append(stamp(current));
      shownFile = current.file;
    }
  }
  battery(state.desks ?? []);
  el("askedPower").textContent = state.askedPower ? "Asked: " + state.askedPower : "nothing asked yet";
  el("askedLight").textContent = state.askedLight ? "Asked: " + state.askedLight : "nothing asked yet";
  document.querySelectorAll<HTMLButtonElement>("#powerOn, #powerOff, button.colour, #lightOff, #lightAuto").forEach(b => { b.disabled = !ok; });
  input("pick").disabled = !ok; input("bright").disabled = !ok;
  const log = el("log"), atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 8;
  log.textContent = state.log.map(l => `${l.time}  ${l.text}`).join("\n");
  if (atEnd) log.scrollTop = log.scrollHeight;
}

el("take").onclick = () => void ask();

function stopRepeat(): void { input("auto").checked = false; setAuto(); el("message").textContent = ""; }
function flash(id: string): void { const b = el(id); b.classList.add("pressed"); window.setTimeout(() => b.classList.remove("pressed"), 250); }
el("stop").onclick = () => { flash("stop"); stopRepeat(); void window.radio.stop(); };
el("reset").onclick = () => {
  flash("reset"); resetting = true; resetAt = Date.now();
  window.setTimeout(() => { if (resetting) { resetting = false; render(); } }, 6000);   // never stuck on "Resetting…"
  stopRepeat(); selected = null; follow = true; shownFile = ""; stripSig = ""; gridSig = "";
  const empty = document.createElement("div"); empty.className = "empty"; empty.textContent = 'No picture yet. Press "Take picture".';
  el("view").replaceChildren(empty);
  const body = document.createElement("tbody"), tr = document.createElement("tr");
  tr.append(cell("Status"), cell("nothing asked yet")); body.append(tr); el("info").replaceChildren(body);
  void window.radio.reset();
};
el("rotLeft").onclick = () => setTurn(t => ({ ...t, rot: (t.rot + 270) % 360 }));
el("rotRight").onclick = () => setTurn(t => ({ ...t, rot: (t.rot + 90) % 360 }));
el("mirror").onclick = () => setTurn(t => ({ ...t, mirror: !t.mirror }));
el("flip").onclick = () => setTurn(t => ({ ...t, flip: !t.flip }));
el("straight").onclick = () => setTurn(() => ({ rot: 0, mirror: false, flip: false }));
turnButtons();
const tellRange = () => window.radio.setRange(...range());           // the app switches these desks' cameras off when it closes
input("from").addEventListener("input", tellRange); input("to").addEventListener("input", tellRange);
tellRange();
input("auto").onchange = setAuto;
input("every").onchange = setAuto;
window.radio.onState(s => { state = s; render(); });
window.setInterval(() => { if (state?.desks?.length) battery(state.desks); }, 1000);   // "last report" keeps counting
window.setInterval(() => { if (resetting || state?.shots.some(s => s.status === "asked" || s.status === "receiving")) render(); }, 100);   // running clock
void window.radio.getState().then(s => { state = s; render(); });
