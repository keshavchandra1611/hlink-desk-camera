// Wire formats: the receiver's serial packets and the header inside every camera frame.

/** One packet from the receiver: 'T' text or 'F' camera frame. */
export interface Packet { type: string; data: Buffer; }

/**
 * Splits the receiver's byte stream into packets.
 * Format: A5 5A, type, length (2 bytes, little endian), data, sum of the data bytes (2 bytes).
 * Anything damaged is skipped.
 */
export class PacketParser {
  private buf: Buffer = Buffer.alloc(0);
  bad = 0;

  feed(chunk: Buffer): Packet[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: Packet[] = [];
    for (;;) {
      const start = this.buf.indexOf(MARK);
      if (start < 0) { this.buf = this.buf.subarray(Math.max(0, this.buf.length - 1)); break; }
      if (start > 0) this.buf = this.buf.subarray(start);
      if (this.buf.length < 5) break;
      const n = this.buf.readUInt16LE(3);
      if (n > MAX_DATA) { this.bad++; this.buf = this.buf.subarray(2); continue; }
      if (this.buf.length < n + 7) break;
      const data = this.buf.subarray(5, 5 + n);
      let sum = 0;
      for (const b of data) sum = (sum + b) & 0xffff;
      if (sum !== this.buf.readUInt16LE(5 + n)) { this.bad++; this.buf = this.buf.subarray(2); continue; }
      out.push({ type: String.fromCharCode(this.buf[2]), data: Buffer.from(data) });
      this.buf = this.buf.subarray(n + 7);
    }
    return out;
  }
}
const MARK = Buffer.from([0xa5, 0x5a]);
const MAX_DATA = 2000;

/** Header of a camera frame; the same layout as raw_hdr in rawlink.h (20 bytes, little endian). */
export interface FrameHeader {
  kind: number; pass: number; run: number; seq: number; total: number; len: number; size: number; desk: number;
}
export const HEADER_SIZE = 20;
export const MAGIC = 0x31574c48;   // "HLW1"

export function parseFrame(d: Buffer): { header: FrameHeader; payload: Buffer } | null {
  if (d.length < HEADER_SIZE || d.readUInt32LE(0) !== MAGIC) return null;
  const header: FrameHeader = {
    kind: d[4], pass: d[5], run: d.readUInt16LE(6), seq: d.readUInt16LE(8), total: d.readUInt16LE(10),
    len: d.readUInt16LE(12), size: d.readUInt32LE(14), desk: d[18],
  };
  if (d.length < HEADER_SIZE + header.len) return null;
  return { header, payload: d.subarray(HEADER_SIZE, HEADER_SIZE + header.len) };
}

/** "RUN run=3 desk=1" -> { kind: "RUN", values: { run: "3", desk: "1" } } */
/** The camera adds one text line after the end of the JPEG: "\nHLT1 bus=640 drv=780 net=2200 seen=2220 pic=140 tx=2260\n".
 *  Returns the picture without that line, and the numbers in it. */
export function splitTimes(data: Buffer): { picture: Buffer; times?: Record<string, number> } {
  const at = data.lastIndexOf("\nHLT1 ", undefined, "latin1");
  if (at < 0 || data.length - at > 200) return { picture: data };
  const times: Record<string, number> = {};
  for (const word of data.subarray(at + 6).toString("latin1").trim().split(/\s+/)) {
    const [k, v] = word.split("=");
    if (k && v !== undefined && /^\d+$/.test(v)) times[k] = Number(v);
  }
  return { picture: data.subarray(0, at), times };
}

export function parseText(text: string): { kind: string; values: Record<string, string> } {
  const words = text.trim().split(/\s+/);
  const values: Record<string, string> = {};
  for (const w of words.slice(1)) {
    const i = w.indexOf("=");
    if (i > 0) values[w.slice(0, i)] = w.slice(i + 1);
  }
  return { kind: words[0] ?? "", values };
}
