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
  if (live) return;                                         // the live view has the camera: no single pictures meanwhile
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
  window.setTimeout(sendPhoto, 0);                          // repeating or not decides whether the camera stays awake between pictures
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
    line("Camera wakes and takes a new picture", "button press until the camera starts answering with it", first, done);
    line("Picture download", "over Wi-Fi", done - first, done);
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
  void deskAsk(window.radio.light(c[0], c[1], c[2], ...deskRange()));
}
el("powerOn").onclick = () => void deskAsk(window.radio.power(true, ...deskRange()));
el("powerOff").onclick = () => void deskAsk(window.radio.power(false, ...deskRange()));
el("wifiOn").onclick = () => void deskAsk(window.radio.camWifi(true, ...deskRange()));
el("wifiOff").onclick = () => void deskAsk(window.radio.camWifi(false, ...deskRange()));
document.querySelectorAll<HTMLButtonElement>("button.colour").forEach(b => { b.onclick = () => askLight(b.dataset.rgb!.split(",").map(Number)); });
el("lightOff").onclick = () => askLight(null);
el("lightAuto").onclick = () => { lastColour = null; void deskAsk(window.radio.lightAuto(...deskRange())); };
input("pick").onchange = () => { const h = input("pick").value; askLight([1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16))); };
input("bright").oninput = () => { el("brightVal").textContent = input("bright").value + "%"; };
input("bright").onchange = () => { if (lastColour) askLight(lastColour); };   // on release: one request is broadcast for 1.5 s

// ---- the classroom: one tile per desk, six to a row; a click opens that desk's data and controls ----
const ACTIVE_MS = 12000;                // a board reports every 5 s: not heard for this long = not active
type Chosen = { desk: number } | "all" | null;
let chosen: Chosen = null;
let roomSig = "";
const roomSize = () => Math.max(6, Math.min(252, Math.ceil((Number(input("roomDesks").value) || 30) / 6) * 6));
const deskRange = (): [number, number] => chosen && chosen !== "all" ? [chosen.desk, chosen.desk] : [1, roomSize()];
// Three colours: green = the board is heard, has its Wi-Fi login and its camera is on Wi-Fi; orange = heard, but the
// camera is not connected or the board is not configured (the tile says which); red = the board is not heard.
const stateOf = (d: DeskReport | undefined, now: number) =>
  !d ? "none" : now - d.at >= ACTIVE_MS ? "offline" : d.power && d.listener && d.ip && d.login ? "ok" : "warn";
const cameraWord = (d: DeskReport) => !d.power ? "off" : !d.listener ? "starting…" : !d.ip ? "not on Wi-Fi" : "connected";
function boardOf(desk: number): DeskReport | undefined {
  const cls = (document.getElementById("roomClass") as HTMLSelectElement).value;
  return (state?.desks ?? []).filter(d => d.desk === desk && d.className === cls).sort((a, b) => b.at - a.at)[0];
}
let noCamera = false;                   // no desk in "Desks from … to" has a camera on Wi-Fi: Take picture is off
function topTake(now: number): void {
  const a = Number(input("from").value), b = Number(input("to").value);
  const none = !(state?.desks ?? []).some(d => d.desk >= a && d.desk <= b && now - d.at < ACTIVE_MS && d.power && d.listener && d.ip);
  if (none !== noCamera) { noCamera = none; render(); }
}
function room(): void {
  topTake(Date.now());
  const now = Date.now(), all = state?.desks ?? [], sel = document.getElementById("roomClass") as HTMLSelectElement;
  const classes = [...new Set(all.map(d => d.className))].sort();
  if (classes.join("|") !== Array.from(sel.options, o => o.value).join("|")) {
    const keep = sel.value;
    sel.replaceChildren(...classes.map(v => { const o = document.createElement("option"); o.value = v; o.textContent = v || "(no class)"; return o; }));
    if (classes.includes(keep)) sel.value = keep;
  }
  const size = Math.max(roomSize(), Math.ceil(Math.max(0, ...all.filter(d => d.className === sel.value).map(d => d.desk)) / 6) * 6);
  const boards = Array.from({ length: size }, (_, i) => boardOf(i + 1));
  const active = boards.filter(d => d && now - d.at < ACTIVE_MS).length, joined = boards.filter(d => d && now - d.at < ACTIVE_MS && d.power && d.listener && d.ip).length;
  el("roomSummary").textContent = !all.length ? "No desk board heard yet. A board reports every 5 seconds."
    : `${active} of ${size} desks online, ${joined} camera${joined === 1 ? "" : "s"} connected`;
  const sig = sel.value + "/" + JSON.stringify(chosen) + "/" + boards.map(d => !d ? "-" : `${stateOf(d, now)}:${cameraWord(d)}:${d.login}:${percent(Math.round(d.millivolts * BATTERY_CORRECTION))}:${stateOf(d, now) === "offline" ? Math.floor((now - d.at) / 5000) : ""}`).join("|");
  if (sig !== roomSig) {
    roomSig = sig;
    el("room").replaceChildren(...boards.map((d, i) => {
      const st = stateOf(d, now), t = document.createElement("div"), num = document.createElement("div"), what = document.createElement("div"), small = document.createElement("div");
      t.className = `tile ${st}` + (chosen && chosen !== "all" && chosen.desk === i + 1 ? " selected" : "");
      num.className = "num"; num.textContent = String(i + 1);
      // one line for the desk board (CH592F), one for the camera, then the battery
      const offline = st === "offline", board = document.createElement("div");
      board.className = "what"; what.className = "what"; small.className = "small";
      if (!d) what.textContent = "no board";
      else {
        board.textContent = "Board: " + (offline ? `offline, ${Math.floor((now - d.at) / 1000)} s` : d.login ? "online, configured" : "online, NOT configured");
        what.textContent = "Camera: " + (offline ? "unknown" : cameraWord(d));
        small.textContent = `battery ${percent(Math.round(d.millivolts * BATTERY_CORRECTION))} %`;
        t.append(num, board, what, small);
      }
      if (!d)       t.append(num, what, small);
      if (d) t.onclick = () => { chosen = chosen && chosen !== "all" && chosen.desk === i + 1 ? null : { desk: i + 1 }; roomSig = ""; room(); };
      return t;
    }));
  }
  deskPanel(now);
}
let wifiNote: { mac: string; at: number; error?: string } | null = null;   // the last click on "Send to this desk"
let setupShown = "";                   // the board whose login form is on screen
function deskPanel(now: number): void {
  el("deskPanel").hidden = !chosen;
  const rx = !!state?.receiver.ready;                       // every desk request goes out through the receiver
  (el("wifiSend") as HTMLButtonElement).disabled = !rx;
  if (!chosen) return;
  const one = chosen !== "all", d = one ? boardOf((chosen as { desk: number }).desk) : undefined;
  const cls = (document.getElementById("roomClass") as HTMLSelectElement).value;
  el("deskTitle").textContent = one ? `Class ${cls || "–"}, desk ${(chosen as { desk: number }).desk}` : `Whole class ${cls || ""}: desks 1 to ${deskRange()[1]}`;
  // a picture needs the camera on Wi-Fi: without it the button is off and says why
  const onWifi = (x: DeskReport | undefined) => !!x && now - x.at < ACTIVE_MS && x.power && x.listener && !!x.ip;
  const can = one ? onWifi(d) : Array.from({ length: deskRange()[1] }, (_, i) => boardOf(i + 1)).some(onWifi);
  const shot = el("deskShot") as HTMLButtonElement;
  shot.hidden = false; shot.disabled = !can || !!live;
  shot.title = can ? "" : one ? "The camera of this desk is not on Wi-Fi, so it cannot send a picture" : "No camera of this class is on Wi-Fi";
  el("deskShotWhy").textContent = can ? "" : !one ? "no camera on Wi-Fi" : !d || now - d.at >= ACTIVE_MS ? "board offline" : !d.power ? "camera is off" : !d.listener ? "camera is starting" : "camera not on Wi-Fi";
  // every control follows the desk's state: what cannot work now is switched off, with the reason as its tooltip
  const online = !!d && now - d.at < ACTIVE_MS, running = online && d!.power && d!.listener;
  const set = (sel: string, on: boolean, why: string) => document.querySelectorAll<HTMLButtonElement | HTMLInputElement>(sel).forEach(b => { b.disabled = !on; b.title = on ? "" : why; });
  const base = !rx ? "The receiver is not connected" : one && !online ? "This desk's board is offline" : "";
  const up = !base;
  set("#powerOn", up && !(one && d!.power), base || "The camera supply is already on");
  set("#powerOff", up && !(one && !d!.power), base || "The camera supply is already off");
  set("#wifiOn", up && (!one || (running && !d!.ip)), base || (running ? "The camera is already on Wi-Fi" : "The camera is not running"));
  set("#wifiOff", up && (!one || running), base || "The camera is not running");
  set("button.colour, #lightOff, #lightAuto, #pick, #bright", up, base);
  set("#deskLogs", up, base);
  el("deskLogs").hidden = !one || !d;
  el("deskLive").hidden = !(one && d && d.ip && d.listener && now - d.at < ACTIVE_MS);
  el("deskListen").hidden = !(one && d && d.ip && d.listener && now - d.at < ACTIVE_MS);
  if (listening && (!one || (chosen as { desk: number }).desk !== listening.desk)) stopListening();   // one desk at a time; closing the desk closes the sound
  el("listenBar").hidden = !listening;
  // the login form starts clean every time it appears (after a reset, for another desk, or once the board has confirmed)
  const showSetup = !!(one && d && !d.login && now - d.at < ACTIVE_MS), setupFor = showSetup ? d!.mac : "";
  if (setupFor !== setupShown) {
    setupShown = setupFor;
    wifiNote = null;
    input("deskWifiPass").value = ""; input("deskWifiPass").type = "password"; el("deskWifiShow").textContent = "Show";
  }
  el("deskSetup").hidden = !showSetup;
  if (showSetup) {
    // the line under the fields and the comment follow what the board itself reports, not what was last clicked
    const st = d!.loginSent, fresh = wifiNote && wifiNote.mac === d!.mac && now - wifiNote.at < 7000;
    const [text, cls] = wifiNote?.error && wifiNote.mac === d!.mac ? [wifiNote.error, "bad"]
      : st === "sending" || (fresh && !st) ? ["Sending to the board… waiting for it to confirm", "busy"]
      : st === "not confirmed" ? ["The board did not confirm the login. Send it again.", "bad"] : ["", ""];
    el("deskWifiState").textContent = text; el("deskWifiState").className = "setupstate " + cls;
    (el("deskWifiSend") as HTMLButtonElement).disabled = !rx || st === "sending" || !!(fresh && !st);
    el("deskWifiHint").textContent = "Sent sealed over Bluetooth to this board only; the board keeps it. " +
      (!d!.power ? "The camera is off now: it gets the login when you turn the camera supply on."
        : !d!.listener ? "The camera is starting: it gets the login as soon as it asks, then joins the network (about half a minute)."
        : d!.ip ? "The camera is still on Wi-Fi with a login of its own; hold its reset button for 3 seconds if it should take this one."
        : "The camera is waiting for it and joins the network about half a minute after the board has it.");
  }
  const rows: [string, string][] = [];
  if (one && d) {
    const mv = Math.round(d.millivolts * BATTERY_CORRECTION), age = Math.floor((now - d.at) / 1000);
    rows.push(["Board", (now - d.at < ACTIVE_MS ? "online" : "OFFLINE") + `, last report ${age < 2 ? "just now" : age + " s ago"}`],
      ["Camera", !d.power ? "supply off" : !d.listener ? "supply on, starting" : d.ip ? `on Wi-Fi at ${d.ip}` : "started, not on Wi-Fi"],
      ["Configured", d.loginSent === "sending" ? "Wi-Fi login on its way…" : d.login ? "yes, Wi-Fi login stored in the board" : "NO: no Wi-Fi login in the board (send it in the box above)"],
      ["Battery", `${percent(mv)} %, ${(mv / 1000).toFixed(2)} V` + (d.loadedMillivolts === undefined ? "" : ` (${(Math.round(d.loadedMillivolts * BATTERY_CORRECTION) / 1000).toFixed(2)} V under load)`)],
      ["Bluetooth signal", `${d.rssi} dBm`], ["Board (MAC)", d.mac]);
  } else if (one) rows.push(["Status", "no board heard for this desk"]);
  el("deskFacts").replaceChildren(...rows.map(([k, v]) => { const tr = document.createElement("tr"); tr.append(cell(k), cell(v)); return tr; }));
}
el("roomAll").onclick = () => { chosen = chosen === "all" ? null : "all"; roomSig = ""; room(); };
el("deskClose").onclick = () => { chosen = null; roomSig = ""; room(); };
el("deskShot").onclick = () => { const [a, b] = deskRange(); input("from").value = String(a); input("to").value = String(b); tellRange(); void ask(); };
// ---- live view of one camera, over Wi-Fi ----
// The camera sends one endless stream of JPEG pictures (GET /live.mjpg) while this window is open; its sensor keeps
// running for that time and it sleeps again when the window closes. The stream is read here picture by picture and
// drawn on a canvas: always the newest one, older ones that are still waiting are thrown away, and the last picture
// stays on screen during a gap, so nothing blinks.
type Live = { base: string; q: string; desk: number; stop: AbortController; got: number; shown: number; bytes: number; fails: number; w: number; h: number };
let live: Live | null = null;
const liveImg = document.getElementById("liveImg") as HTMLCanvasElement;
const LIVE_KB: Record<string, number> = { "1280": 120, "1920": 220, "2560": 320 };
function liveStop(): void {
  if (!live) return;
  live.stop.abort(); live = null; el("liveModal").hidden = true; render();          // closing the connection stops the camera
}
async function liveRun(me: Live): Promise<void> {
  const size = (document.getElementById("liveSize") as HTMLSelectElement).value;
  let pending: Uint8Array | null = null, drawing = false;
  const draw = async () => {
    if (drawing) return;
    drawing = true;
    while (pending && live === me) {
      const bytes = pending; pending = null;
      try {
        const bmp = await createImageBitmap(new Blob([bytes as unknown as BlobPart], { type: "image/jpeg" }));
        if (liveImg.width !== bmp.width || liveImg.height !== bmp.height) { liveImg.width = bmp.width; liveImg.height = bmp.height; }
        liveImg.getContext("2d")!.drawImage(bmp, 0, 0); me.w = bmp.width; me.h = bmp.height; bmp.close(); me.shown++;
      } catch { /* a damaged picture: the next one replaces it */ }
    }
    drawing = false;
  };
  try {
    const r = await fetch(`${me.base}/live.mjpg?${me.q}&w=${size}&kb=${LIVE_KB[size] ?? 120}&t=${Date.now()}`, { signal: me.stop.signal, cache: "no-store" });
    if (!r.ok || !r.body) {
      if (live === me) el("liveNote").textContent = r.status === 404 ? "This camera's firmware has no live stream." : r.status === 403 ? "The camera refused: wrong class." : `The camera answered ${r.status}.`;
      return;
    }
    const reader = r.body.getReader(), text = new TextDecoder();
    let buf = new Uint8Array(0), need = -1;
    for (;;) {
      const { done, value } = await reader.read();
      if (done || live !== me) break;
      const joined = new Uint8Array(buf.length + value.length); joined.set(buf); joined.set(value, buf.length); buf = joined;
      for (;;) {
        if (need < 0) {
          let end = -1;
          for (let i = 0; i + 3 < buf.length && i < 400; i++) if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) { end = i; break; }
          if (end < 0) break;
          const m = /Content-Length: (\d+)/i.exec(text.decode(buf.subarray(0, end)));
          buf = buf.subarray(end + 4);
          if (!m) continue;
          need = Number(m[1]);
        }
        if (buf.length < need + 2) break;
        pending = buf.slice(0, need); me.got++; me.bytes += need; me.fails = 0;
        buf = buf.subarray(need + 2); need = -1;
        void draw();
      }
    }
  } catch { /* closed, or the link dropped: handled below */ }
  if (live !== me) return;
  if (++me.fails > 5) { el("liveNote").textContent = "The camera does not answer. Close and try again."; return; }
  window.setTimeout(() => { if (live === me) void liveRun(me); }, 700);                 // the last picture stays on screen meanwhile
}
window.setInterval(() => {                                                              // what is really arriving, once a second
  if (!live) return;
  const l = live, got = l.got, shown = l.shown, bytes = l.bytes; l.got = l.shown = l.bytes = 0;
  el("liveRate").textContent = got ? `${shown} pictures a second · ${l.w}×${l.h} · ${Math.round(bytes / got / 1024)} KB each` : "waiting for the camera…";
}, 1000);
// the picture can be turned and mirrored in the window (kept per desk); the camera is not involved
type LiveTurn = { rot: number; mirror: boolean; flip: boolean };
const liveTurnOf = (desk: number): LiveTurn => { try { const t = JSON.parse(localStorage.getItem(`liveTurn:${desk}`) ?? localStorage.getItem(`turn:${desk}`) ?? "null") as LiveTurn | null; if (t) return { rot: (Number(t.rot) || 0) % 360, mirror: !!t.mirror, flip: !!t.flip }; } catch { /* default */ } return { rot: 0, mirror: false, flip: false }; };
function liveFit(): void {
  if (!live) return;
  const t = liveTurnOf(live.desk), box = el("liveBox"), side = t.rot % 180 !== 0;
  liveImg.style.width = (side ? box.clientHeight : box.clientWidth) + "px";
  liveImg.style.height = (side ? box.clientWidth : box.clientHeight) + "px";
  liveImg.style.transform = `translate(-50%, -50%) rotate(${t.rot}deg) scale(${t.mirror ? -1 : 1}, ${t.flip ? -1 : 1})`;
  el("liveMirror").classList.toggle("active", t.mirror); el("liveFlip").classList.toggle("active", t.flip);
}
function liveTurn(change: (t: LiveTurn) => void): void {
  if (!live) return;
  const t = liveTurnOf(live.desk); change(t); localStorage.setItem(`liveTurn:${live.desk}`, JSON.stringify(t)); liveFit();
}
el("liveLeft").onclick = () => liveTurn(t => { t.rot = (t.rot + 270) % 360; });
el("liveRight").onclick = () => liveTurn(t => { t.rot = (t.rot + 90) % 360; });
el("liveMirror").onclick = () => liveTurn(t => { t.mirror = !t.mirror; });
el("liveFlip").onclick = () => liveTurn(t => { t.flip = !t.flip; });
window.addEventListener("resize", liveFit);
function liveStart(d: DeskReport): void {
  live?.stop.abort();
  const me: Live = { base: `http://${d.ip}:8081`, q: `classroomId=${encodeURIComponent(d.className || "CLASSROOM-101")}`, desk: d.desk, stop: new AbortController(), got: 0, shown: 0, bytes: 0, fails: 0, w: 0, h: 0 };
  live = me;
  el("liveTitle").textContent = `Live view: ${d.className ? `class ${d.className}, ` : ""}desk ${d.desk} (${d.ip})`;
  el("liveRate").textContent = "connecting…";
  el("liveNote").textContent = "Live over Wi-Fi. The camera stays awake while this window is open and sleeps again when it is closed.";
  el("liveModal").hidden = false;
  liveFit(); render();
  void liveRun(me);
}
el("deskLive").onclick = () => {
  const d = chosen && chosen !== "all" ? boardOf(chosen.desk) : undefined;
  if (!d?.ip) return;
  // the live view takes the camera over: the repeat loop and any picture still waiting are stopped (sound may go on)
  if (input("auto").checked) { input("auto").checked = false; setAuto(); }
  void window.radio.stop();
  liveStart(d);
};
(document.getElementById("liveSize") as HTMLSelectElement).value = localStorage.getItem("liveSize") ?? "1280";
(document.getElementById("liveSize") as HTMLSelectElement).onchange = e => {
  localStorage.setItem("liveSize", (e.target as HTMLSelectElement).value);
  const d = live ? boardOf(live.desk) : undefined;
  if (d?.ip) liveStart(d);                                   // connect again at the new size
};
el("liveClose").onclick = liveStop;
el("liveListen").onclick = () => el("deskListen").click();     // same switch as in the desk panel: sound runs beside the live view
window.addEventListener("beforeunload", liveStop);

// ---- live microphone of one camera (over Wi-Fi only; Bluetooth is not involved) ----
// The camera switches its microphone on for the first listener and off when the connection closes. The sound comes
// in as raw samples in pieces of 20 ms and is played as it arrives; if more than a quarter of a second ever piles up
// (a hiccup on the link), the pile is thrown away so the sound stays live instead of running behind.
let listening: { desk: number; ctx: AudioContext; next: number; skip: number; odd: number | null; heard: boolean } | null = null;
const MIC_RATE = 16000, MIC_LEAD = 0.08, MIC_MAX_LAG = 0.22;
function stopListening(): void {
  if (!listening) return;
  void window.radio.micStop();                              // drops the connection: the camera's microphone goes off
  void listening.ctx.close(); listening = null;
  el("listenBar").hidden = true; el("deskListen").textContent = "Listen"; el("liveListen").textContent = "Listen";
}
window.radio.onMic(data => {
  const l = listening;
  if (!l) return;
  let d = data;
  if (l.skip) { const n = Math.min(l.skip, d.length); l.skip -= n; d = d.subarray(n); }       // the WAV header
  if (!d.length) return;
  const bytes = new Uint8Array((l.odd === null ? 0 : 1) + d.length);                           // a sample cut in two by the network
  if (l.odd !== null) { bytes[0] = l.odd; bytes.set(d, 1); } else bytes.set(d);
  l.odd = bytes.length % 2 ? bytes[bytes.length - 1] : null;
  const n = bytes.length >> 1;
  if (!n) return;
  const buf = l.ctx.createBuffer(1, n, MIC_RATE), out = buf.getChannelData(0), view = new DataView(bytes.buffer);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  const now = l.ctx.currentTime;
  if (l.next < now + 0.01 || l.next > now + MIC_MAX_LAG) l.next = now + MIC_LEAD;               // start, a gap, or too far behind
  const src = l.ctx.createBufferSource(); src.buffer = buf; src.connect(l.ctx.destination); src.start(l.next);
  l.next += n / MIC_RATE;
  if (!l.heard) { l.heard = true; el("listenText").textContent = `Listening to desk ${l.desk} (live microphone, over Wi-Fi)`; }
});
window.radio.onMicEnd(why => { if (listening) { const n = listening.desk; stopListening(); el("deskMessage").textContent = `Desk ${n}: no sound, ${why}.`; } });
el("deskListen").onclick = async () => {
  const d = chosen && chosen !== "all" ? boardOf(chosen.desk) : undefined;
  if (listening) { stopListening(); return; }
  if (!d?.ip) return;
  listening = { desk: d.desk, ctx: new AudioContext({ sampleRate: MIC_RATE, latencyHint: "interactive" }), next: 0, skip: 44, odd: null, heard: false };
  el("listenText").textContent = `Connecting to the microphone of desk ${d.desk}…`;
  el("listenBar").hidden = false; el("deskListen").textContent = "Stop listening"; el("liveListen").textContent = "Stop listening";
  const r = await window.radio.micStart(d.ip, d.className || "CLASSROOM-101");
  if (r.error) { stopListening(); el("deskMessage").textContent = r.error; }
};
el("listenStop").onclick = stopListening;
window.addEventListener("beforeunload", stopListening);

el("deskWifiSend").onclick = async () => {
  const d = chosen && chosen !== "all" ? boardOf(chosen.desk) : undefined;
  if (!d) return;
  const name = input("deskWifiName").value.trim(), pass = input("deskWifiPass").value;
  if (!name) { wifiNote = { mac: d.mac, at: Date.now(), error: "Type the network name first." }; input("deskWifiName").focus(); deskPanel(Date.now()); return; }
  localStorage.setItem("wifiName", name);
  wifiNote = { mac: d.mac, at: Date.now() }; deskPanel(Date.now());
  const r = await window.radio.sendLogin(name, pass, [d.mac]);
  wifiNote = { mac: d.mac, at: Date.now(), error: r.error };
  if (!r.error) input("deskWifiPass").value = "";
  deskPanel(Date.now());
};
el("deskWifiShow").onclick = () => { const p = input("deskWifiPass"), show = p.type === "password"; p.type = show ? "text" : "password"; el("deskWifiShow").textContent = show ? "Hide" : "Show"; };
for (const id of ["deskWifiName", "deskWifiPass"]) input(id).addEventListener("keydown", e => { if (e.key === "Enter") el("deskWifiSend").click(); });
input("deskWifiName").value = localStorage.getItem("wifiName") ?? "";
el("deskLogs").onclick = () => { const d = chosen && chosen !== "all" ? boardOf(chosen.desk) : undefined; if (d) openLogs(d); };
(document.getElementById("roomClass") as HTMLSelectElement).onchange = () => { chosen = null; roomSig = ""; room(); };
input("roomDesks").value = localStorage.getItem("roomDesks") ?? "30";
input("roomDesks").onchange = () => { localStorage.setItem("roomDesks", String(roomSize())); input("roomDesks").value = String(roomSize()); roomSig = ""; room(); };

// ---- the list of desk boards, with its two filters ----
const select = (id: string) => el<HTMLSelectElement>(id);
function options(sel: HTMLSelectElement, values: string[]): void {
  const want = ["", ...values], have = Array.from(sel.options, o => o.value);
  if (want.join("|") === have.join("|")) return;
  const keep = sel.value;
  sel.replaceChildren(...want.map(v => { const o = document.createElement("option"); o.value = v; o.textContent = v || "all"; return o; }));
  sel.value = want.includes(keep) ? keep : "";
}
let shownBoards: DeskReport[] = [];     // after the filters: the boards a Wi-Fi login is sent to
function battery(reported: DeskReport[]): void {
  const now = Date.now();
  const all = reported.map(d => ({ ...d, millivolts: Math.round(d.millivolts * BATTERY_CORRECTION),
    loadedMillivolts: d.loadedMillivolts === undefined ? undefined : Math.round(d.loadedMillivolts * BATTERY_CORRECTION) }));
  const lowest = all.filter(d => now - d.at < REPORT_OLD_MS).sort((a, b) => a.millivolts - b.millivolts)[0];
  el("dotBattery").className = "dot " + (!lowest ? "" : percent(lowest.millivolts) > 20 ? "ok" : percent(lowest.millivolts) > 5 ? "warn" : "bad");
  el("textBattery").textContent = !all.length ? "battery: no report yet" : !lowest ? "battery: no recent report"
    : `battery: ${(lowest.millivolts / 1000).toFixed(2)} V, ${percent(lowest.millivolts)} %` + (all.length > 1 ? ` (lowest, desk ${lowest.desk})` : "");
  options(select("filterClass"), [...new Set(all.map(d => d.className))].filter(Boolean).sort());
  options(select("filterRoll"), [...new Set(all.map(d => d.desk))].sort((a, b) => a - b).map(String));
  const fc = select("filterClass").value, fr = select("filterRoll").value;
  const desks = all.filter(d => (!fc || d.className === fc) && (!fr || String(d.desk) === fr));
  shownBoards = desks;
  el("boardCount").textContent = !all.length ? "" : desks.length === all.length ? `${all.length} board${all.length === 1 ? "" : "s"}` : `${desks.length} of ${all.length} boards`;
  const sig = fc + "/" + fr + "/" + desks.map(d => `${d.mac}:${d.desk}:${d.className}:${d.millivolts}:${d.loadedMillivolts}:${d.power}:${d.listener}:${d.login}:${d.loginSent}:${d.ip}:${d.rssi}:${Math.floor((now - d.at) / 1000)}`).join("|");
  if (sig === batterySig || !all.length) return;
  batterySig = sig;
  const head = document.createElement("tr");
  for (const h of ["Class", "Roll", "Board (MAC)", "Battery", "Voltage", "Camera supply", "Camera", "Wi-Fi login", "Camera Wi-Fi address", "Signal", "Last report", ""]) { const th = document.createElement("th"); th.textContent = h; head.append(th); }
  const body = document.createElement("tbody");
  body.append(head);
  for (const d of desks) {
    const p = percent(d.millivolts), age = Math.floor((now - d.at) / 1000), tr = document.createElement("tr");
    const meter = document.createElement("span"), fill = document.createElement("i"), bat = document.createElement("td");
    meter.className = "meter" + (p <= 5 ? " empty" : p <= 20 ? " low" : ""); fill.style.width = p + "%"; meter.append(fill);
    bat.append(meter, `${p} %`);
    const when = cell(age < 2 ? "just now" : `${age} s ago`); if (now - d.at >= REPORT_OLD_MS) when.className = "old";
    const login = d.loginSent === "sending" ? "sending…" : d.loginSent === "stored" ? "stored (just sent)" : d.login ? (d.loginSent === "not confirmed" ? "stored (older one; new one not confirmed)" : "stored") : d.loginSent === "not confirmed" ? "none (not confirmed)" : "none";
    const logs = document.createElement("td"), b = document.createElement("button");
    b.textContent = "Logs"; b.className = "plain small"; b.onclick = () => openLogs(d); logs.append(b);
    tr.append(cell(d.className || "–"), cell(String(d.desk)), cell(d.mac), bat, cell((d.millivolts / 1000).toFixed(2) + " V" + (d.loadedMillivolts === undefined ? "" : ` (${(d.loadedMillivolts / 1000).toFixed(2)} V under load)`)), cell(d.power ? "ON" : "OFF"), cell(d.listener ? "started" : d.power ? "starting" : "off"),
              cell(login), cell(d.ip ?? (d.listener ? "not joined" : "")), cell(`${d.rssi} dBm`), when, logs);
    body.append(tr);
  }
  if (!desks.length) { const tr = document.createElement("tr"); tr.append(cell("No board matches the filters.")); body.append(tr); }
  el("battery").replaceChildren(body);
}
select("filterClass").onchange = select("filterRoll").onchange = () => { if (state) battery(state.desks ?? []); };

// ---- Wi-Fi login for the boards listed ----
el("wifiSend").onclick = async () => {
  const r = await window.radio.sendLogin(input("wifiName").value, input("wifiPass").value, shownBoards.map(d => d.mac));
  el("deskMessage").textContent = r.error ?? "";
  if (!r.error) input("wifiPass").value = "";
};

// ---- live log of one board, terminal style ----
let logMac = "";
const logTexts = new Map<string, string>();
function openLogs(d: DeskReport): void {
  logMac = d.mac;
  el("logTitle").textContent = `Desk board log: class ${d.className || "–"}, roll ${d.desk}, ${d.mac}`;
  el("logText").textContent = logTexts.get(d.mac) ?? "";
  el("logModal").hidden = false;
  void window.radio.boardLogs(d.mac, true).then(r => { if (r.error) el("logText").textContent += `\n[${r.error}]\n`; });
}
function closeLogs(): void {
  if (logMac) void window.radio.boardLogs(logMac, false);
  logMac = ""; el("logModal").hidden = true;
}
el("logClose").onclick = closeLogs;
el("logClear").onclick = () => { logTexts.set(logMac, ""); el("logText").textContent = ""; };
el("logModal").onclick = e => { if (e.target === el("logModal")) closeLogs(); };
window.addEventListener("keydown", e => { if (e.key === "Escape" && logMac) closeLogs(); });
// ---- the reset button on a desk camera: a popup at once, the seconds held, then "reset" or "cancelled" ----
let btnTimer = 0, btnHide = 0, btnDesk = 0, btnClass = "";
function btnShow(kind: "hold" | "done" | "cancel", big: string, note: string, held: number): void {
  el("btnBox").className = "btnbox " + kind; el("btnBig").textContent = big; el("btnNote").textContent = note;
  ["btnS1", "btnS2", "btnS3"].forEach((id, i) => el(id).classList.toggle("on", held > i));
  el("btnOpen").hidden = kind !== "done"; el("btnModal").hidden = false;
}
const btnStop = () => { window.clearInterval(btnTimer); window.clearTimeout(btnHide); };
window.radio.onButton(b => {
  btnStop();
  btnDesk = b.desk; btnClass = b.className;
  el("btnWho").textContent = `${b.className ? `Class ${b.className}, ` : ""}desk ${b.desk} · ${b.mac}`;
  if (b.state === 1) {
    const t0 = Date.now();
    const tick = () => {
      const s = Math.floor((Date.now() - t0) / 1000);
      if (s >= 8) { btnStop(); btnShow("cancel", "No answer from the desk", "The result was not heard over Bluetooth. Look at the desk tile to see whether it is still configured.", 3); }
      else btnShow("hold", "Reset button pressed", s >= 3 ? "Held 3 seconds: resetting…" : s ? `Held ${s} second${s > 1 ? "s" : ""}… keep holding until 3 to reset` : "Keep holding for 3 seconds to reset", Math.min(s, 3));
    };
    tick(); btnTimer = window.setInterval(tick, 100);
  } else if (b.state === 3) { setupShown = ""; btnShow("done", "Reset successful", "The camera and its desk board have forgotten the Wi-Fi login. Configure this desk again.", 3); }
  else { btnShow("cancel", "Cancelled", "The button was let go before 3 seconds. Nothing was changed.", 0); btnHide = window.setTimeout(() => { el("btnModal").hidden = true; }, 4000); }
});
el("btnClose").onclick = () => { btnStop(); el("btnModal").hidden = true; };
el("btnOpen").onclick = () => {
  btnStop(); el("btnModal").hidden = true;
  const sel = document.getElementById("roomClass") as HTMLSelectElement;
  if (Array.from(sel.options, o => o.value).includes(btnClass)) sel.value = btnClass;
  chosen = { desk: btnDesk }; roomSig = ""; room(); el("deskPanel").scrollIntoView({ behavior: "smooth", block: "center" });
};

window.radio.onBoardLog((mac, text) => {
  const all = ((logTexts.get(mac) ?? "") + text).slice(-40000);
  logTexts.set(mac, all);
  if (mac !== logMac) return;
  const pre = el("logText"), atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
  pre.textContent = all;
  if (atEnd) pre.scrollTop = pre.scrollHeight;
});

const NEEDS = ["step-times", "desk-boards", "wifi", "boards", "button", "mic", "photo"];      // what this page expects from the main process

function render(): void {
  if (!state) return;
  el("stale").hidden = NEEDS.every(f => state!.features?.includes(f));
  const r = state.receiver, ok = r.connected && r.ready && r.alive;
  el("dotReceiver").className = "dot " + (ok ? "ok" : "bad");
  el("textReceiver").textContent = "receiver: " + (ok ? "connected" : r.connected ? "port open, no answer" : "not connected");
  const boards = (state.desks ?? []).filter(d => Date.now() - d.at < REPORT_OLD_MS), joined = boards.filter(d => d.ip);
  el("dotNetwork").className = "dot " + (joined.length ? "ok" : "warn");
  el("textNetwork").textContent = "cameras on Wi-Fi: " + (!boards.length ? "no desk board heard" : joined.length === 1 && boards.length === 1 ? joined[0].ip! : `${joined.length} of ${boards.length}`);
  el("textBoard").textContent = r.mac ? `${r.chip ?? "ESP32"} ${r.mac}, channel ${r.channel}` + (r.badPackets ? `, ${r.badPackets} damaged serial packets` : "") : r.error ?? "no receiver";
  // buttons follow what is happening right now
  const waiting = state.shots.find(s => s.status === "asked" || s.status === "receiving");
  const repeating = input("auto").checked;
  const take = el<HTMLButtonElement>("take"), stop = el<HTMLButtonElement>("stop"), reset = el<HTMLButtonElement>("reset");
  take.disabled = !!waiting || resetting || noCamera || !!live; take.title = noCamera ? "No camera on Wi-Fi among these desks" : "";               // pictures come over Wi-Fi: the receiver is only needed to learn the cameras' addresses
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
  room();
  el("askedPower").textContent = state.askedPower ? "Asked: " + state.askedPower : "nothing asked yet";
  el("askedWifi").textContent = state.askedWifi ? "Asked: " + state.askedWifi : "nothing asked yet";
  el("askedLogin").textContent = state.askedLogin ? "Sent: " + state.askedLogin : "nothing sent yet";
  el("askedLight").textContent = state.askedLight ? "Asked: " + state.askedLight : "nothing asked yet";
  deskPanel(Date.now());
  const log = el("log"), atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 8;
  log.textContent = state.log.map(l => `${l.time}  ${l.text}`).join("\n");
  if (atEnd) log.scrollTop = log.scrollHeight;
}

// size and largest file of the pictures asked: chosen here, kept between starts, applied by the camera itself
for (const id of ["photoW", "photoKb"]) {
  const sel = document.getElementById(id) as HTMLSelectElement;
  sel.value = localStorage.getItem(id) ?? "0"; if (sel.selectedIndex < 0) sel.value = "0";
  sel.onchange = () => { localStorage.setItem(id, sel.value); sendPhoto(); };
}
function sendPhoto(): void { void window.radio.photo(Number((document.getElementById("photoW") as HTMLSelectElement).value), Number((document.getElementById("photoKb") as HTMLSelectElement).value),
  input("auto").checked ? Math.max(3, Number(input("every").value)) + 3 : 0); }   // repeating: the camera stays awake between pictures
sendPhoto();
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
function tellRange(): void { window.radio.setRange(...range()); topTake(Date.now()); }           // the app switches these desks' cameras off when it closes
input("from").addEventListener("input", tellRange); input("to").addEventListener("input", tellRange);
tellRange();
input("auto").onchange = setAuto;
input("every").onchange = setAuto;
window.radio.onState(s => { state = s; render(); });
window.setInterval(() => { if (state?.desks?.length) { battery(state.desks); room(); } }, 1000);   // "last report" keeps counting
window.setInterval(() => { if (resetting || state?.shots.some(s => s.status === "asked" || s.status === "receiving")) render(); }, 100);   // running clock
void window.radio.getState().then(s => { state = s; render(); });

// ---- an open popup takes every event: the page behind cannot be clicked, scrolled, tabbed into or typed in ----
{
  const modals = Array.from(document.querySelectorAll<HTMLElement>(".modal")), back = Array.from(document.querySelectorAll<HTMLElement>("header, main"));
  const sync = () => {
    const open = modals.filter(m => !m.hidden);
    back.forEach(b => { b.inert = open.length > 0; });
    document.body.classList.toggle("modal-open", open.length > 0);
    const top = open[open.length - 1];
    if (top && !top.contains(document.activeElement)) (top.querySelector<HTMLElement>("button:not([hidden])") ?? top).focus();
  };
  modals.forEach(m => { m.tabIndex = -1; new MutationObserver(sync).observe(m, { attributes: true, attributeFilter: ["hidden"] }); });
  // the wheel over the dimmed area does nothing; inside the popup it scrolls only the popup
  modals.forEach(m => m.addEventListener("wheel", e => { if (e.target === m) e.preventDefault(); }, { passive: false }));
  sync();
}
