// The serial link to the PC-side receiver ESP32, and everything the page shows.
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { SerialPort } from "serialport";
import { PacketParser, parseFrame, parseText } from "./protocol";
import type { AskResult, LogLine, Receiver, Shot, State } from "../shared/types";

const BAUD = 921600;
const SHOT_TIMEOUT_MS = 12000;
const MAX_RETRIES = 3;             // times the missing frames of one picture are asked for again
const QUIET_MS = 2500;             // no frame for this long while frames are missing: ask again
const CP2102_VENDOR = "10c4";      // the receiver board's USB chip; the camera's debug adapter is never opened

export class Link extends EventEmitter {
  private port: SerialPort | null = null;
  private receiver: Receiver = { connected: false, ready: false, alive: false, network: false, heard: 0, cameraFrames: 0, badPackets: 0 };
  private shots: Shot[] = [];
  private parts = new Map<string, Map<number, Buffer>>();   // "desk:run" -> frame number -> data
  private log: LogLine[] = [];
  private nextRun = (Math.floor(Date.now() / 1000) % 60000) + 1;
  private lastHeard = 0;
  private deadline = new Map<number, number>();            // request -> give up at (ms)
  private lastFrame = new Map<number, number>();           // request -> last frame at (ms)

  constructor(private readonly pictureDir: string, private readonly portPath?: string) {
    super();
    fs.mkdirSync(pictureDir, { recursive: true });
    setInterval(() => this.tick(), 500);
    void this.connect();
  }

  state(): State {
    return { receiver: { ...this.receiver }, shots: this.shots.slice(0, 30).map(s => ({ ...s })), log: this.log.slice(-60) };
  }

  /** Ask desks first..last for a picture. */
  ask(first: number, last: number): AskResult {
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last > 255 || first > last)
      return { error: "Desk numbers must be 1 to 255, with 'from' not above 'to'." };
    if (!this.port || !this.receiver.ready) return { error: "The receiver is not connected." };
    const run = this.nextRun;
    this.nextRun = (this.nextRun % 60000) + 1;
    this.shots.unshift({ run, from: first, to: last, asked: Date.now(), status: "asked" });
    this.deadline.set(run, Date.now() + SHOT_TIMEOUT_MS);
    this.port.write(`SHOT ${run} ${first} ${last}\n`);
    this.changed();
    return { run };
  }

  /** Give up on every request still waiting; frames that arrive later for them are ignored. */
  stop(): void {
    let n = 0;
    for (const s of this.shots) if (s.status === "asked" || s.status === "receiving") { s.status = "stopped"; n++; }
    this.parts.clear();
    this.note(n ? `stopped: gave up on ${n} waiting request${n === 1 ? "" : "s"}` : "stopped: nothing was waiting");
  }

  /** Stop, forget the list and the log, and restart the receiver board. Saved picture files stay on disk. */
  reset(): void {
    this.shots = []; this.parts.clear(); this.deadline.clear(); this.lastFrame.clear(); this.log = [];
    this.receiver = { ...this.receiver, ready: false, heard: 0, cameraFrames: 0, network: false };
    const port = this.port;
    if (port) port.set({ dtr: false, rts: true }, () => setTimeout(() => port.set({ dtr: false, rts: false }), 100));
    this.note("reset: list cleared, receiver board restarting");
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
    return ports.find(p => p.vendorId?.toLowerCase() === CP2102_VENDOR && p.path.includes("/cu."))?.path
        ?? ports.find(p => p.vendorId?.toLowerCase() === CP2102_VENDOR)?.path;
  }

  private async connect(): Promise<void> {
    let where: string | undefined;
    try {
      where = await this.findPort();
      if (!where) throw new Error("no receiver board found on USB (looking for its CP2102 chip)");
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
      port.on("close", () => this.lost("serial port closed"));
      port.on("error", e => this.lost(e.message));
      // restart the board so it reports who it is: RTS low pulse with DTR released
      port.set({ dtr: false, rts: true }, () => setTimeout(() => port.set({ dtr: false, rts: false }), 100));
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

  private shot(run: number): Shot | undefined { return this.shots.find(s => s.run === run); }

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
    this.lastFrame.set(h.run, Date.now());
    let s = this.shot(h.run);
    if (!s) {                                  // a picture nobody here asked for
      s = { run: h.run, from: h.desk, to: h.desk, asked: Date.now(), status: "receiving" };
      this.shots.unshift(s);
    }
    if (s.status === "done" || s.status === "damaged" || s.status === "stopped") return;
    if (s.status !== "receiving") { s.status = "receiving"; s.firstMs = Date.now() - s.asked; }
    Object.assign(s, { desk: h.desk, got: part.size, total: h.total, bytes: h.size });
    if (part.size === h.total) this.finish(s, key, part, h.total, h.size);
    this.changed();
  }

  private finish(s: Shot, key: string, part: Map<number, Buffer>, total: number, size: number): void {
    const pieces: Buffer[] = [];
    for (let i = 0; i < total; i++) pieces.push(part.get(i) ?? Buffer.alloc(0));
    const picture = Buffer.concat(pieces).subarray(0, size);
    this.parts.delete(key);
    const d = new Date(), two = (n: number) => String(n).padStart(2, "0");               // local time
    const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
    const file = path.join(this.pictureDir, `${stamp}_desk${s.desk}_${s.run}.jpg`);
    fs.writeFileSync(file, picture);
    const jpeg = picture.length > 4 && picture[0] === 0xff && picture[1] === 0xd8 &&
                 picture[picture.length - 2] === 0xff && picture[picture.length - 1] === 0xd9;
    Object.assign(s, { status: jpeg ? "done" : "damaged", file, doneMs: Date.now() - s.asked });
    this.note(`picture ${s.run} from desk ${s.desk}: ${size} bytes in ${s.doneMs} ms`);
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
    } else if (kind === "RUN" && v.kind === "picture") {
      const s = this.shot(Number(v.run));
      if (s) {
        Object.assign(s, { copies: Number(v.copies), airMs: Number(v.ms), rssi: Number(v.rssi), dropped: Number(v.dropped) });
        if (s.status === "receiving" || s.status === "incomplete") this.recover(s);   // the receiver is done, we are not
      }
      this.note(text);
    } else this.note(text);
  }

  /** Frames are missing: tell the receiver which, and have the camera send the picture once more. */
  private recover(s: Shot): void {
    const part = this.parts.get(`${s.desk}:${s.run}`);
    if (!this.port || !part || !s.total || s.desk === undefined) return;
    if ((s.retries ?? 0) >= MAX_RETRIES) { s.status = "incomplete"; return; }
    const missing: number[] = [];
    for (let i = 0; i < s.total; i++) if (!part.has(i)) missing.push(i);
    if (!missing.length) return;
    s.retries = (s.retries ?? 0) + 1;
    s.status = "receiving";
    for (let i = 0; i < missing.length; i += 30) this.port.write(`NEED ${s.run} ${missing.slice(i, i + 30).join(" ")}\n`);
    this.port.write(`MORE ${s.run} ${s.desk} ${s.desk}\n`);
    this.deadline.set(s.run, Date.now() + SHOT_TIMEOUT_MS);
    this.lastFrame.set(s.run, Date.now());
    this.note(`picture ${s.run}: ${missing.length} of ${s.total} frames missing, asking again (try ${s.retries})`);
  }

  private tick(): void {
    const now = Date.now();
    let dirty = false;
    const alive = this.receiver.connected && now - this.lastHeard < 6000;
    if (alive !== this.receiver.alive) { this.receiver.alive = alive; dirty = true; }
    for (const s of this.shots) {
      if (s.status === "receiving" && now - (this.lastFrame.get(s.run) ?? now) > QUIET_MS) { this.recover(s); dirty = true; }
      if ((s.status === "asked" || s.status === "receiving") && now > (this.deadline.get(s.run) ?? s.asked + SHOT_TIMEOUT_MS)) {
        s.status = s.status === "asked" ? "no answer" : "incomplete";
        dirty = true;
      }
    }
    if (this.shots.length > 60) this.shots.length = 60;
    for (const m of [this.deadline, this.lastFrame]) for (const run of m.keys()) if (!this.shot(run)) m.delete(run);
    for (const key of this.parts.keys()) {
      const run = Number(key.split(":")[1]);
      if (!this.shots.some(s => s.run === run && s.status === "receiving")) this.parts.delete(key);
    }
    if (dirty) this.changed();
  }
}
