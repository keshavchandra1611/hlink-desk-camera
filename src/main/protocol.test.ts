import test from "node:test";
import assert from "node:assert/strict";
import { PacketParser, parseFrame, parseText, splitTimes, HEADER_SIZE, MAGIC } from "./protocol";

function packet(type: string, data: Buffer): Buffer {
  let sum = 0;
  for (const b of data) sum = (sum + b) & 0xffff;
  const head = Buffer.from([0xa5, 0x5a, type.charCodeAt(0), data.length & 255, data.length >> 8]);
  return Buffer.concat([head, data, Buffer.from([sum & 255, sum >> 8])]);
}

test("packets survive being cut anywhere and junk in between", () => {
  const a = packet("T", Buffer.from("READY mac=aa")), b = packet("F", Buffer.alloc(300, 7));
  const stream = Buffer.concat([Buffer.from([0xa5, 1, 2]), a, Buffer.from("junk"), b]);
  for (const step of [1, 7, 64, stream.length]) {
    const p = new PacketParser(), got = [];
    for (let i = 0; i < stream.length; i += step) got.push(...p.feed(stream.subarray(i, i + step)));
    assert.deepEqual(got.map(x => [x.type, x.data.length]), [["T", 12], ["F", 300]], `step ${step}`);
  }
});

test("a packet with a wrong checksum is dropped, the next one is kept", () => {
  const bad = packet("T", Buffer.from("hello")); bad[6] ^= 1;
  const p = new PacketParser();
  const got = p.feed(Buffer.concat([bad, packet("T", Buffer.from("ok"))]));
  assert.deepEqual(got.map(x => x.data.toString()), ["ok"]);
  assert.equal(p.bad, 1);
});

test("frame header matches rawlink.h", () => {
  const d = Buffer.alloc(HEADER_SIZE + 3);
  d.writeUInt32LE(MAGIC, 0); d[4] = 2; d[5] = 1; d.writeUInt16LE(40247, 6); d.writeUInt16LE(5, 8); d.writeUInt16LE(117, 10);
  d.writeUInt16LE(3, 12); d.writeUInt32LE(162761, 14); d[18] = 9; d.set([1, 2, 3], HEADER_SIZE);
  const f = parseFrame(d);
  assert.deepEqual(f?.header, { kind: 2, pass: 1, run: 40247, seq: 5, total: 117, len: 3, size: 162761, desk: 9 });
  assert.deepEqual([...f!.payload], [1, 2, 3]);
  assert.equal(parseFrame(d.subarray(0, HEADER_SIZE + 2)), null);   // shorter than it says
  d.writeUInt32LE(1, 0);
  assert.equal(parseFrame(d), null);                                 // not ours
});

test("text lines", () => {
  assert.deepEqual(parseText("RUN run=3 desk=1 kind=picture"), { kind: "RUN", values: { run: "3", desk: "1", kind: "picture" } });
});

test("step times after the picture are cut off and read; a plain picture is left alone", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
  const a = splitTimes(Buffer.concat([jpeg, Buffer.from("\nHLT1 bus=640 drv=780 net=2200 seen=2220 pic=140 tx=2260\n")]));
  assert.deepEqual([...a.picture], [...jpeg]);
  assert.deepEqual(a.times, { bus: 640, drv: 780, net: 2200, seen: 2220, pic: 140, tx: 2260 });
  const b = splitTimes(Buffer.concat([jpeg, Buffer.from("\nHLT1 bus= drv= net= seen=30 pic=140 tx=150\n")]));   // radio was already on
  assert.deepEqual(b.times, { seen: 30, pic: 140, tx: 150 });
  const c = splitTimes(jpeg);
  assert.equal(c.picture.length, jpeg.length); assert.equal(c.times, undefined);
});
