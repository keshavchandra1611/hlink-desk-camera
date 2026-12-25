// The serial link to the PC-side receiver ESP32, and everything the page shows.
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { SerialPort } from "serialport";
import { PacketParser, parseFrame, parseText, splitTimes } from "./protocol";
import type { AskResult, LogLine, Receiver, Shot, State, DeskReport } from "../shared/types";
import { CAMERA_PORT, CLASSROOM_ID } from "../shared/flags";

const BAUD = 921600;
const SHOT_TIMEOUT_MS = 20000;      // Wi-Fi version: wake-up, a new picture and its download
const BATTERY_READINGS = 13;       // about one minute of reports (one every 5 s); the middle value is shown
const BATTERY_DROP_MV = 35;        // voltage drop with the camera supply on, until it has been measured on this desk
const BATTERY_SETTLE_MS = 6000;    // after a picture the battery needs a moment to come back up
const MAX_RETRIES = 2;             // times the missing frames of one picture are asked for again
const QUIET_MS = 2500;             // no frame for this long while frames are missing: ask again
const ESPRESSIF_VENDOR = "303a";   // ESP32-S3 connected by its own USB port
const CP2102_VENDOR = "10c4";      // the receiver board's USB chip; the camera's debug adapter is never opened

export class Link extends EventEmitter {
  private port: SerialPort | null = null;
  private receiver: Receiver = { connected: false, ready: false, alive: false, network: false, heard: 0, cameraFrames: 0, badPackets: 0 };
  private shots: Shot[] = [];
  private parts = new Map<string, Map<number, Buffer>>();   // "desk:run" -> frame number -> data
  private log: LogLine[] = [];
  private desks = new Map<string, DeskReport>();           // desk board address -> its last report
  private askedPower?: string;
  private battery = new Map<string, { seen: number[]; on: boolean; drop: number; rest?: number; learned: boolean }>();   // per desk, see "BAT"
  private busyUntil = 0;                                   // battery readings are left out until then
  private askedLight?: string;
  private askedWifi?: string;
  private askedLogin?: string;
  /** Size (width, 0 = full) and largest file (KB, 0 = no limit) asked for single pictures; chosen on the page. */
  photo = { w: 0, kb: 0, stay: 0 };
  private oldCamera = new Set<string>();                   // addresses of cameras whose firmware has no /shot.jpg
  private loginQueue: { mac: string; line: string }[] = [];   // logins waiting to go out, one board at a time
  private loginBusy?: { mac: string; until: number };
  private loginSent = new Map<string, { id?: number; at: number }>();   // board -> number of the login message sent to it
  private logWanted = new Map<string, { next?: number; asked: number }>();   // boards whose log window is open
  private nextRun = (Math.floor(Date.now() / 1000) % 60000) + 1;
  private lastHeard = 0;
  private deadline = new Map<number, number>();            // request -> give up at (ms)
  private lastFrame = new Map<string, number>();           // "desk:run" -> last frame at (ms)
  private runFrame = new Map<number, number>();            // request -> last frame from any desk at (ms)
  private queue: Shot[] = [];                              // pictures waiting to be asked for again, one at a time
  private retrying: Shot | null = null;
  private retryAt = 0;
  private summed = new Set<number>();                      // requests whose summary line is written

  constructor(private readonly pictureDir: string, private readonly portPath?: string) {
    super();
    fs.mkdirSync(pictureDir, { recursive: true });
    setInterval(() => this.tick(), 500);
    void this.connect();
  }

  state(): State {
    return { receiver: { ...this.receiver }, shots: this.shots.slice(0, 400).map(s => ({ ...s })), log: this.log.slice(-60), features: ["step-times", "desk-boards", "wifi", "boards", "button", "mic", "photo"],
             desks: [...this.desks.values()].sort((a, b) => a.className.localeCompare(b.className) || a.desk - b.desk || a.mac.localeCompare(b.mac)), askedPower: this.askedPower, askedLight: this.askedLight, askedWifi: this.askedWifi, askedLogin: this.askedLogin };
  }

  private range(first: number, last: number): string | undefined {
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last > 255 || first > last)
      return "Desk numbers must be 1 to 255, with 'from' not above 'to'.";
    if (!this.port || !this.receiver.ready) return "The receiver is not connected.";
    return undefined;
  }
  private desksWord(first: number, last: number): string { return first === last ? `desk ${first}` : `desks ${first} to ${last}`; }

  /** Camera supply on or off, through the desk boards. The boards do not answer; their next report shows the state. */
  power(on: boolean, first: number, last: number): AskResult {
    const error = this.range(first, last);
    if (error) return { error };
    this.port!.write(`POWER ${on ? "on" : "off"} ${first} ${last}\n`);
    this.askedPower = `${on ? "ON" : "OFF"}, ${this.desksWord(first, last)}, ${new Date().toLocaleTimeString()}`;
    this.changed();
    return {};
  }

  /** The camera's Wi-Fi radio on or off: the desk boards type "wifi on" / "wifi off" to their camera. Off unpowers the
   *  radio module (lowest idle current, camera not reachable); on powers it and joins with the saved login. */
  camWifi(on: boolean, first: number, last: number): AskResult {
    const error = this.range(first, last);
    if (error) return { error };
    this.port!.write(`WIFI ${on ? "on" : "off"} ${first} ${last}\n`);
    this.askedWifi = `${on ? "ON" : "OFF"}, ${this.desksWord(first, last)}, ${new Date().toLocaleTimeString()}`;
    this.changed();
    return {};
  }

  private target(mac: string): string { return mac.replace(/:/g, "").slice(-6).toLowerCase(); }

  /** Wi-Fi login for desk boards. The receiver seals it and broadcasts it to one board at a time (about 8 s each);
   *  a board's next report says whether it stored exactly this login. The password is kept nowhere here. */
  sendLogin(name: string, password: string, macs: string[]): AskResult {
    if (!this.port || !this.receiver.ready) return { error: "The receiver is not connected." };
    const n = Buffer.from(name, "utf8"), p = Buffer.from(password, "utf8");
    if (n.length < 1 || n.length > 32) return { error: "The Wi-Fi name must be 1 to 32 characters." };
    if (p.length > 63 || (p.length > 0 && p.length < 8)) return { error: "The Wi-Fi password must be 8 to 63 characters (or empty for an open network)." };
    const boards = macs.filter(m => this.desks.has(m));
    if (!boards.length) return { error: "No desk board chosen." };
    for (const mac of boards) {
      this.loginQueue = this.loginQueue.filter(q => q.mac !== mac);
      this.loginQueue.push({ mac, line: `CFG ${this.target(mac)} ${n.toString("hex")} ${p.length ? p.toString("hex") : "-"}\n` });
      this.loginSent.set(mac, { at: Date.now() });
    }
    this.askedLogin = `network "${name}" to ${boards.length} board${boards.length === 1 ? "" : "s"}, ${new Date().toLocaleTimeString()}`;
    this.note(`Wi-Fi login for network "${name}": sending to ${boards.length} desk board${boards.length === 1 ? "" : "s"}`);
    return {};
  }

  /** Live log of one desk board: asked for now and again every 30 s while wanted (the board stops by itself after 60 s). */
  boardLogs(mac: string, on: boolean): AskResult {
    if (!this.port || !this.receiver.ready) return { error: "The receiver is not connected." };
    if (on) this.logWanted.set(mac, { asked: Date.now() }); else this.logWanted.delete(mac);
    this.port.write(`LOGS ${on ? "on" : "off"} ${this.target(mac)}\n`);
    return {};
  }

  /** Hand the RGB light back to the desk boards: red = camera off, orange blinking = starting, green = ready.
   *  Goes out as the colour 1 1 1, which the desk boards read as "automatic". */
  lightAuto(first: number, last: number): AskResult {
    const error = this.range(first, last);
    if (error) return { error };
    this.port!.write(`LIGHT 1 1 1 ${first} ${last}\n`);
    this.askedLight = `automatic (camera status), ${this.desksWord(first, last)}, ${new Date().toLocaleTimeString()}`;
    this.changed();
    return {};
  }

  /** RGB light of the desk boards, each colour 0..255. */
  light(red: number, green: number, blue: number, first: number, last: number): AskResult {
    const error = this.range(first, last);
    if (error) return { error };
    const c = [red, green, blue].map(v => Math.max(0, Math.min(255, Math.round(v) || 0)));
    if (c.join() === "1,1,1") c.fill(2);                      // 1 1 1 is kept for "automatic" (lightAuto below)
    this.port!.write(`LIGHT ${c[0]} ${c[1]} ${c[2]} ${first} ${last}\n`);
    this.askedLight = `${c.some(v => v) ? `red ${c[0]}, green ${c[1]}, blue ${c[2]}` : "off"}, ${this.desksWord(first, last)}, ${new Date().toLocaleTimeString()}`;
    this.changed();
    return {};
  }

  /** Ask desks first..last for a picture. Wi-Fi version: each camera is asked directly over Wi-Fi, at the address
   *  its desk board reported: wake up and capture (/start), the next new picture (/next.jpg), back to sleep (/stop). */
  ask(first: number, last: number): AskResult {
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last > 255 || first > last)
      return { error: "Desk numbers must be 1 to 255, with 'from' not above 'to'." };
    // only desks whose board is heard now and whose camera is on Wi-Fi are asked; the others are left out
    const now = Date.now(), fresh: Shot[] = [];
    const ready = new Set([...this.desks.values()].filter(d => now - d.at < 12000 && d.power && d.listener && d.ip).map(d => d.desk));
    const asked = [...ready].filter(n => n >= first && n <= last);
    if (!asked.length) return { error: first === last ? `Desk ${first}: its camera is not on Wi-Fi, nothing asked.` : `No camera on Wi-Fi among desks ${first} to ${last}, nothing asked.` };
    const run = this.nextRun;
    this.nextRun = (this.nextRun % 60000) + 1;
    for (let desk = first; desk <= last; desk++) if (ready.has(desk)) fresh.push({ run, from: first, to: last, desk, asked: now, status: "asked" });
    this.shots.unshift(...fresh);                           // one entry per desk asked
    this.deadline.set(run, now + SHOT_TIMEOUT_MS);
    if (last > first) this.note(`asked desks ${first} to ${last} (request ${run}): ${asked.length} with a camera on Wi-Fi`);
    if (this.port && this.receiver.ready) this.port.write(`SHOT ${run} ${first} ${last}\n`);   // desk boards switch a sleeping camera's radio on
    for (const s of fresh) void this.fetchPicture(s);
    this.changed();
    return { run };
  }

  private async fetchPicture(s: Shot): Promise<void> {
    const waiting = () => s.status === "asked" || s.status === "receiving";
    const fail = (why: string) => { if (waiting()) { s.status = "no answer"; this.note(`desk ${s.desk}, picture ${s.run}: ${why}`); } };
    const boards = [...this.desks.values()].filter(d => d.desk === s.desk).sort((x, y) => y.at - x.at);
    const board = boards.find(d => d.ip) ?? boards[0], ip = board?.ip;
    if (!ip) return fail(board ? "the camera has not joined Wi-Fi (its desk board reports no address)" : "no report from this desk's board yet, so the camera's address is not known");
    const url = (what: string) => `http://${ip}:${CAMERA_PORT}/${what}?classroomId=${encodeURIComponent(board.className || CLASSROOM_ID)}`;
    const get = (what: string, ms: number) => fetch(url(what), { signal: AbortSignal.timeout(ms), cache: "no-store" });
    try {
      // One request: the camera wakes, takes one picture, sends it and goes back to sleep by itself (GET /shot.jpg).
      // A camera with older firmware does not know it; that one is asked the old way (start, next.jpg, stop).
      let picture: Buffer | undefined;
      if (!this.oldCamera.has(ip)) {
        for (let attempt = 0; attempt < 2 && waiting() && !picture; attempt++) {
          const r = await fetch(url("shot.jpg") + (this.photo.w ? `&w=${this.photo.w}` : "") + (this.photo.kb ? `&kb=${this.photo.kb}` : "") + (this.photo.stay ? `&stay=${this.photo.stay}` : ""), { signal: AbortSignal.timeout(12000), cache: "no-store" });
          if (r.status === 204) continue;                   // no new picture in time: ask once more
          if (!r.ok || !(r.headers.get("content-type") ?? "").startsWith("image/jpeg")) {
            if (r.status === 403) return fail(`the camera at ${ip} refused the request (${(await r.text()).trim().slice(0, 120)})`);
            this.oldCamera.add(ip); this.note(`desk ${s.desk}: the camera at ${ip} has older firmware, asking with three requests`);
            break;
          }
          if (s.status === "asked") { s.status = "receiving"; s.firstMs = Date.now() - s.asked; this.changed(); }
          picture = Buffer.from(await r.arrayBuffer());
        }
      }
      if (this.oldCamera.has(ip)) {
        try {
          const started = await get("start", 5000);
          if (!started.ok) return fail(`the camera at ${ip} refused the request (${started.status} ${(await started.text()).trim().slice(0, 120)})`);
          for (let attempt = 0; attempt < 3 && waiting() && !picture; attempt++) {
            const r = await get("next.jpg", 12000);
            if (r.status === 204) continue;
            if (!r.ok) return fail(`the camera at ${ip} answered ${r.status} for the picture`);
            if (s.status === "asked") { s.status = "receiving"; s.firstMs = Date.now() - s.asked; this.changed(); }
            picture = Buffer.from(await r.arrayBuffer());
          }
        } finally { get("stop", 4000).catch(() => undefined); }   // back to the deep-sleep clock, whatever happened
      }
      if (!picture) return fail(`the camera at ${ip} is awake but gave no new picture`);
      if (waiting()) { this.save(s, picture); if (s.to === s.from) this.note(`picture ${s.run} from desk ${s.desk} (${ip}): ${picture.length} bytes in ${s.doneMs} ms`); }
    } catch (e) {
      const m = e instanceof Error ? (e.name === "TimeoutError" ? "no answer in time" : (e.cause instanceof Error ? e.cause.message : e.message)) : String(e);
      fail(`the camera at ${ip} could not be reached over Wi-Fi (${m})`);
    } finally {
      this.changed();
    }
  }

  private save(s: Shot, picture: Buffer, times?: Shot["cam"]): void {
    const d = new Date(), two = (n: number) => String(n).padStart(2, "0");               // local time
    const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
    const file = path.join(this.pictureDir, `${stamp}_desk${s.desk}_${s.run}.jpg`);
    fs.writeFileSync(file, picture);
    const jpeg = picture.length > 4 && picture[0] === 0xff && picture[1] === 0xd8 &&
                 picture[picture.length - 2] === 0xff && picture[picture.length - 1] === 0xd9;
    Object.assign(s, { status: jpeg ? "done" : "damaged", file, doneMs: Date.now() - s.asked, bytes: picture.length, cam: times });
  }

  /** Give up on every request still waiting; frames that arrive later for them are ignored. */
  stop(): void {
    let n = 0;
    for (const s of this.shots) if (s.status === "asked" || s.status === "receiving") { s.status = "stopped"; n++; }
    this.parts.clear(); this.queue = []; this.retrying = null;
    this.note(n ? `stopped: gave up on ${n} waiting request${n === 1 ? "" : "s"}` : "stopped: nothing was waiting");
  }

  /** Stop, forget the list and the log, and restart the receiver board. Saved picture files stay on disk. */
  reset(): void {
    this.shots = []; this.parts.clear(); this.deadline.clear(); this.lastFrame.clear(); this.runFrame.clear(); this.queue = []; this.retrying = null; this.summed.clear(); this.log = [];
    this.receiver = { ...this.receiver, ready: false, heard: 0, cameraFrames: 0, network: false };
    if (this.port) this.restartBoard(this.port);
    this.note("reset: list cleared, receiver board restarting");
  }

  /** RTS low pulse with DTR released restarts the board. Linux refuses it on the ESP32-S3's own USB port (serialport
   *  clears "break" first, which that port does not support); harmless, the board is asked for its ID instead. */
  private restartBoard(port: SerialPort): void {
    port.set({ dtr: false, rts: true }, e => {
      if (e) return this.note(`board restart not possible on this port: ${e.message}`);
      setTimeout(() => port.set({ dtr: false, rts: false }, () => undefined), 100);
    });
  }

  private note(text: string): void {
    this.log.push({ time: new Date().toLocaleTimeString(), text });
    if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
    this.changed();
  }

  private changed(): void { this.emit("state"); }

  private async findPort(): Promise<string | undefined> {
    if (this.portPath) return this.portPath;
    const ports = await SerialPort.list();
    // an ESP32-S3 on its own USB port first (fast), then a board behind a CP2102 serial chip
    for (const vendor of [ESPRESSIF_VENDOR, CP2102_VENDOR]) {
      const found = ports.filter(p => p.vendorId?.toLowerCase() === vendor);
      const port = found.find(p => p.path.includes("/cu.")) ?? found[0];
      if (port) return port.path;
    }
    return undefined;
  }

  private async connect(): Promise<void> {
    let where: string | undefined;
    try {
      where = await this.findPort();
      if (!where) throw new Error("no receiver board found on USB (looking for an ESP32-S3 on USB, or a CP2102 serial chip)");
      const port = new SerialPort({ path: where, baudRate: BAUD, autoOpen: false });
      await new Promise<void>((ok, fail) => port.open(e => (e ? fail(e) : ok())));
      this.port = port;
      this.receiver = { ...this.receiver, connected: true, ready: false, port: where, error: undefined };
      this.note(`serial port ${where} open, waiting for the receiver`);
      const parser = new PacketParser();
      port.on("data", (chunk: Buffer) => {
        for (const p of parser.feed(chunk)) this.packet(p.type, p.data);
        this.receiver.badPackets = parser.bad;
      });
      // only the port in use reports a loss: "error" then "close" would start two reconnects that fight over the port
      port.on("close", () => { if (this.port === port) this.lost("serial port closed"); });
      port.on("error", e => { if (this.port === port) this.lost(e.message); });
      this.restartBoard(port);   // so it reports who it is
    } catch (e) {
      this.lost(e instanceof Error ? e.message : String(e));
    }
  }

  private lost(why: string): void {
    const was = this.receiver.error;
    if (this.port?.isOpen) this.port.close(() => undefined);
    this.port = null;
    this.receiver = { ...this.receiver, connected: false, ready: false, alive: false, error: why };
    if (was !== why) this.note(`receiver not reachable: ${why}`);
    setTimeout(() => { if (!this.port) void this.connect(); }, 2000);
  }

  private shot(run: number, desk: number): Shot | undefined { return this.shots.find(s => s.run === run && s.desk === desk); }

  private packet(type: string, data: Buffer): void {
    this.lastHeard = Date.now();
    if (type === "T") return this.text(data.toString("utf8"));
    if (type !== "F") return;
    const f = parseFrame(data);
    if (!f) return;
    const { header: h, payload } = f;
    const key = `${h.desk}:${h.run}`;
    let part = this.parts.get(key);
    if (!part) this.parts.set(key, (part = new Map()));
    part.set(h.seq, Buffer.from(payload));
    this.lastFrame.set(key, Date.now()); this.runFrame.set(h.run, Date.now());
    let s = this.shot(h.run, h.desk);
    if (!s) {                                  // a picture nobody here asked for
      s = { run: h.run, from: h.desk, to: h.desk, desk: h.desk, asked: Date.now(), status: "receiving" };
      this.shots.unshift(s);
    }
    if (s.status === "done" || s.status === "damaged" || s.status === "stopped") return;
    if (s.status !== "receiving") { s.status = "receiving"; s.firstMs = Date.now() - s.asked; }
    Object.assign(s, { got: part.size, total: h.total, bytes: h.size });
    if (part.size === h.total) this.finish(s, key, part, h.total, h.size);
    this.changed();
  }

  private finish(s: Shot, key: string, part: Map<number, Buffer>, total: number, size: number): void {
    const pieces: Buffer[] = [];
    for (let i = 0; i < total; i++) pieces.push(part.get(i) ?? Buffer.alloc(0));
    const { picture, times } = splitTimes(Buffer.concat(pieces).subarray(0, size));   // step times from the camera, if any
    this.parts.delete(key);
    this.save(s, picture, times);
    if (s.to === s.from) this.note(`picture ${s.run} from desk ${s.desk}: ${size} bytes in ${s.doneMs} ms`);
  }

  private text(text: string): void {
    const { kind, values: v } = parseText(text);
    if (kind === "READY") {
      Object.assign(this.receiver, { ready: true, alive: true, mac: v.mac, chip: v.chip, channel: Number(v.channel) });
      this.note(`receiver ready: ${v.chip} ${v.mac}, channel ${v.channel}`);
    } else if (kind === "HB") {
      Object.assign(this.receiver, { heard: Number(v.heard), cameraFrames: Number(v.camera), network: v.network === "1", alive: true });
      if (!this.receiver.ready && this.port) this.port.write("ID\n");
      this.changed();
    } else if (kind === "BAT") {
      const desk = Number(v.desk), raw = Number(v.mv);
      if (Number.isInteger(desk) && Number.isFinite(raw)) {
        // The voltage dips while the camera wakes and sends, so one reading jumps about. Readings taken while a
        // picture is on its way (or just after) are left out, and the middle value of the last minute is shown.
        const now = Date.now(), busy = this.shots.some(s => s.status === "asked" || s.status === "receiving");
        if (busy) this.busyUntil = now + BATTERY_SETTLE_MS;
        // With the camera supply on, the battery carries a steady load and its voltage sits lower although the charge
        // is the same. The drop is measured each time the supply is switched on (resting value before, loaded value
        // after) and added back while it is on, so the figure shown is the battery's resting voltage.
        const on = v.power === "1", middle = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
        const mac = v.mac ?? `desk-${desk}`;
        const b = this.battery.get(mac) ?? { seen: [] as number[], on, drop: BATTERY_DROP_MV, rest: undefined as number | undefined, learned: true };
        if (b.on !== on) {
          if (on) { b.rest = b.seen.length >= 3 ? middle(b.seen) : undefined; b.learned = b.rest === undefined; }
          b.on = on; b.seen = [];
        }
        if (!busy && now >= this.busyUntil || !b.seen.length) b.seen.push(raw);
        if (b.seen.length > BATTERY_READINGS) b.seen.shift();
        if (on && !b.learned && b.seen.length >= 5) { b.drop = Math.max(0, Math.min(400, b.rest! - middle(b.seen))); b.learned = true; }
        this.battery.set(mac, b);
        const loaded = middle(b.seen), millivolts = loaded + (on ? b.drop : 0);
        const before = this.desks.get(mac);
        const ip = v.ip && v.ip !== "0.0.0.0" ? v.ip : undefined;
        const login = v.login === "1", sent = this.loginSent.get(mac);
        const loginSent = !sent ? undefined : login && sent.id !== undefined && Number(v.cred) === sent.id ? "stored" as const
          : this.loginQueue.some(q => q.mac === mac) || this.loginBusy?.mac === mac || Date.now() - sent.at < 15000 ? "sending" as const : "not confirmed" as const;
        if (before?.loginSent === "sending" && loginSent === "stored") this.note(`desk ${desk} (${mac}): Wi-Fi login stored in the board`);
        this.desks.set(mac, { desk, className: v.class ?? "", login, loginSent, millivolts, loadedMillivolts: on ? loaded : undefined, power: v.power === "1", listener: v.listener === "1", rssi: Number(v.rssi), mac, ip, at: Date.now() });
        if (!before) this.note(`desk ${desk}${v.class ? `, class ${v.class}` : ""} board heard: ${v.mac}, battery ${(millivolts / 1000).toFixed(2)} V`);
        else if (before.ip !== ip) this.note(ip ? `desk ${desk}: camera is on Wi-Fi at ${ip}` : `desk ${desk}: camera is no longer on Wi-Fi`);
        if (before && before.power !== (v.power === "1")) this.note(`desk ${desk}: camera supply is now ${v.power === "1" ? "ON" : "OFF"}`);
        this.changed();
      }
    } else if (kind === "LOG") {
      const want = this.logWanted.get(v.mac ?? ""), off = Number(v.off);
      if (!want || !v.hex || !Number.isInteger(off)) return;
      const data = Buffer.from(v.hex, "hex");
      let text = data.toString("latin1");
      if (want.next !== undefined) {
        const ahead = (off - want.next) & 0xffff;             // positions count up and wrap at 65536
        if (ahead >= 0x8000) { const over = 0x10000 - ahead; if (over >= data.length) return; text = text.slice(over); }   // seen already
        else if (ahead > 0) text = `\n   … ${ahead} characters missed …\n` + text;
      }
      want.next = (off + data.length) & 0xffff;
      this.emit("boardLog", v.mac, text);
    } else if (kind === "BTN") {                              // the reset button on a desk camera: 1 pressed, 2 let go early, 3 reset done
      const d = this.desks.get(v.mac ?? ""), st = Number(v.state);
      const desk = d?.desk ?? Number(v.desk), cls = d?.className ?? "";
      this.note(`desk ${desk}${cls ? `, class ${cls}` : ""}: camera reset button ${st === 1 ? "pressed" : st === 2 ? "let go early: cancelled" : "held: Wi-Fi login erased in camera and board"}`);
      if (st === 3 && v.mac) {                              // reset done: the login sent earlier is gone, so its "sent" state goes too
        this.loginSent.delete(v.mac); this.loginQueue = this.loginQueue.filter(q => q.mac !== v.mac);
        if (d) { d.login = false; d.loginSent = undefined; d.ip = undefined; this.changed(); }
      }
      this.emit("button", { mac: v.mac ?? "", desk, className: cls, state: st });
    } else if (kind === "CFG") {
      const busy = this.loginBusy;
      if (busy && v.id !== undefined && v.target) { const sent = this.loginSent.get(busy.mac); if (sent) sent.id = Number(v.id); }
      if (busy && text.includes("done")) this.loginBusy = undefined;
      if (v.error) { this.note(`Wi-Fi login not sent: ${v.error}`); this.loginBusy = undefined; }
    } else if (kind === "LOGS" || kind === "ASK") {
      // echoes of what was asked: nothing to show
    } else if (kind === "RUN" && v.kind === "picture") {
      const s = this.shot(Number(v.run), Number(v.desk));
      if (s) {
        Object.assign(s, { copies: Number(v.copies), airMs: Number(v.ms), rssi: Number(v.rssi), dropped: Number(v.dropped) });
        if (s.status === "receiving") this.recover(s);   // the receiver is done, we are not
      }
      if (!s || s.to === s.from) this.note(text);
    } else this.note(text);
  }

  /** This picture is not complete: put it in the line of pictures to ask for again. */
  private recover(s: Shot): void {
    if (this.queue.includes(s) || this.retrying === s) return;
    if ((s.retries ?? 0) >= MAX_RETRIES) { s.status = s.got ? "incomplete" : "no answer"; return; }
    this.queue.push(s);
  }

  /** Ask again for one picture at a time, so cameras do not answer on top of each other. */
  private pump(now: number): boolean {
    const r = this.retrying;
    if (r) {
      const quiet = now - Math.max(this.retryAt, this.lastFrame.get(`${r.desk}:${r.run}`) ?? 0);
      if (r.status === "asked" || r.status === "receiving") {
        if (quiet < 3000) return false;
        this.retrying = null; this.recover(r);              // nothing came: back in line, or given up
      } else this.retrying = null;
    }
    const s = this.queue.shift();
    if (!s || !this.port || s.desk === undefined) return false;
    if (s.status !== "asked" && s.status !== "receiving") return true;
    const part = this.parts.get(`${s.desk}:${s.run}`);
    const missing: number[] = [];
    if (part && s.total) for (let i = 0; i < s.total; i++) if (!part.has(i)) missing.push(i);
    s.retries = (s.retries ?? 0) + 1;
    for (let i = 0; i < missing.length; i += 30) this.port.write(`NEED ${s.run} ${missing.slice(i, i + 30).join(" ")}\n`);
    this.port.write(`MORE ${s.run} ${s.desk} ${s.desk}\n`);
    this.retrying = s; this.retryAt = now;
    this.deadline.set(s.run, now + SHOT_TIMEOUT_MS + this.queue.length * 4000);
    this.note(`desk ${s.desk}, picture ${s.run}: ${s.total ? `${missing.length} of ${s.total} frames missing` : "nothing received"}, asking again (try ${s.retries})`);
    return true;
  }

  /** One line when every desk of a request has an outcome. */
  private summary(run: number): void {
    const all = this.shots.filter(s => s.run === run);
    if (all.length < 2 || this.summed.has(run) || all.some(s => s.status === "asked" || s.status === "receiving")) return;
    this.summed.add(run);
    const done = all.filter(s => s.status === "done");
    const last = Math.max(0, ...done.map(s => s.doneMs ?? 0)), bytes = done.reduce((n, s) => n + (s.bytes ?? 0), 0);
    const again = all.reduce((n, s) => n + (s.retries ?? 0), 0);
    this.note(`request ${run}: ${done.length} of ${all.length} pictures, ${(bytes / 1e6).toFixed(2)} MB, last one after ${(last / 1000).toFixed(1)} s, asked again ${again} times`);
  }

  private tick(): void {
    const now = Date.now();
    let dirty = false;
    const alive = this.receiver.connected && now - this.lastHeard < 6000;
    if (alive !== this.receiver.alive) { this.receiver.alive = alive; dirty = true; }
    for (const s of this.shots) {
      if (s.status !== "asked" && s.status !== "receiving") continue;
      const streamQuiet = now - (this.runFrame.get(s.run) ?? s.asked) > QUIET_MS;      // nobody of this request is sending
      if (s.status === "receiving" && now - (this.lastFrame.get(`${s.desk}:${s.run}`) ?? now) > QUIET_MS) this.recover(s);
      else if (s.status === "asked" && s.to > s.from && this.runFrame.has(s.run) && streamQuiet) this.recover(s);   // the others answered, this desk did not
      if (now > (this.deadline.get(s.run) ?? s.asked + SHOT_TIMEOUT_MS) && !this.queue.includes(s) && this.retrying !== s) {
        s.status = s.status === "asked" ? "no answer" : "incomplete";
        dirty = true;
      }
    }
    if (this.pump(now)) dirty = true;
    if (this.loginBusy && now > this.loginBusy.until) this.loginBusy = undefined;
    if (!this.loginBusy && this.loginQueue.length && this.port) {
      const next = this.loginQueue.shift()!;
      this.port.write(next.line); this.loginBusy = { mac: next.mac, until: now + 12000 }; this.loginSent.set(next.mac, { at: now });
    }
    for (const [mac, w] of this.logWanted) if (now - w.asked > 30000 && this.port && !this.loginBusy) { w.asked = now; this.port.write(`LOGS on ${this.target(mac)}\n`); }
    for (const run of new Set(this.shots.slice(0, 400).map(s => s.run))) this.summary(run);
    if (this.shots.length > 600) this.shots.length = 600;
    for (const run of this.deadline.keys()) if (!this.shots.some(s => s.run === run)) { this.deadline.delete(run); this.runFrame.delete(run); this.summed.delete(run); }
    for (const key of this.parts.keys()) {
      const [desk, run] = key.split(":").map(Number);
      const s = this.shot(run, desk);
      if (!s || s.status !== "receiving") { this.parts.delete(key); this.lastFrame.delete(key); }
    }
    if (dirty) this.changed();
  }
}
