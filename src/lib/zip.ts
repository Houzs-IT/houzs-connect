// A .zip file with no library: the chat export (HC-0303) needs one, and a
// Worker has no zip tool. Files are STORED, not compressed — photos and videos
// are already compressed, and a chat's text is small. File names are UTF-8
// (general purpose flag bit 11), so Chinese names open right.
//
// Two ways to make one:
// - buildZip: every file in memory, one Uint8Array out (the PNG pictures, in the browser).
// - zipStream: files written out one after another as they are read, so a zip of
//   any size passes through a Worker's 128 MB without being held (Include media).
//   A streamed file's size and CRC are only known at its end, so they follow it in
//   a data descriptor (flag bit 3); the central directory at the end has them too,
//   which is what Windows, macOS, 7-Zip and phones read.
// No Zip64: callers keep the whole zip under 4 GB.
// Pure, pinned by scripts/smoke-chat-export.mjs.

export type ZipEntry = { name: string; data: Uint8Array; modified?: Date };

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC so far → CRC with `data` added. Start from 0. */
export function crc32Update(crc: number, data: Uint8Array): number {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function crc32(data: Uint8Array): number {
  return crc32Update(0, data);
}

/** MS-DOS date and time, which is what a zip stores: a wall clock with no zone, in
 *  2-second steps. Written as Malaysia time (UTC+8), the clock the team reads. */
function dosTime(at: Date): { time: number; date: number } {
  const d = new Date(at.getTime() + 8 * 3600_000);
  const y = Math.max(1980, d.getUTCFullYear());
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
    date: ((y - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

const UTF8 = 0x0800;
const DESCRIPTOR = 0x0008; // sizes and CRC follow the data

type Record = { name: Uint8Array; flags: number; time: number; date: number; crc: number; size: number; offset: number };

function localHeader(r: Record): Uint8Array {
  const b = new Uint8Array(30 + r.name.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(4, 20, true); // version needed
  v.setUint16(6, r.flags, true);
  v.setUint16(8, 0, true); // stored
  v.setUint16(10, r.time, true);
  v.setUint16(12, r.date, true);
  v.setUint32(14, r.crc, true); // 0 when a descriptor follows
  v.setUint32(18, r.size, true);
  v.setUint32(22, r.size, true);
  v.setUint16(26, r.name.length, true);
  b.set(r.name, 30);
  return b;
}

function descriptor(r: Record): Uint8Array {
  const b = new Uint8Array(16);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x08074b50, true);
  v.setUint32(4, r.crc, true);
  v.setUint32(8, r.size, true);
  v.setUint32(12, r.size, true);
  return b;
}

function centralHeader(r: Record): Uint8Array {
  const b = new Uint8Array(46 + r.name.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x02014b50, true);
  v.setUint16(4, 20, true); // version made by
  v.setUint16(6, 20, true);
  v.setUint16(8, r.flags, true);
  v.setUint16(10, 0, true);
  v.setUint16(12, r.time, true);
  v.setUint16(14, r.date, true);
  v.setUint32(16, r.crc, true);
  v.setUint32(20, r.size, true);
  v.setUint32(24, r.size, true);
  v.setUint16(28, r.name.length, true);
  v.setUint32(42, r.offset, true);
  b.set(r.name, 46);
  return b;
}

/** The central directory and the end record, for files that start at `offset`. */
function directory(records: Record[], offset: number): Uint8Array[] {
  const centrals = records.map(centralHeader);
  const size = centrals.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const v = new DataView(end.buffer);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(8, records.length, true);
  v.setUint16(10, records.length, true);
  v.setUint32(12, size, true);
  v.setUint32(16, offset, true);
  return [...centrals, end];
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

export function buildZip(entries: ZipEntry[]): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const records: Record[] = [];
  let offset = 0;
  for (const e of entries) {
    const r: Record = { name: enc.encode(e.name), flags: UTF8, ...dosTime(e.modified ?? new Date()), crc: crc32(e.data), size: e.data.length, offset };
    const local = localHeader(r);
    parts.push(local, e.data);
    records.push(r);
    offset += local.length + e.data.length;
  }
  return concat([...parts, ...directory(records, offset)]);
}

/**
 * A zip written out as it is made: `readable` is the response body; add files with
 * `add` (bytes in hand) or `addStream` (read and passed on chunk by chunk, never
 * held whole), one at a time, then `finish`. Each write waits for the reader, so a
 * slow download slows the reading of files rather than filling memory.
 */
export function zipStream() {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const records: Record[] = [];
  let offset = 0;

  async function write(b: Uint8Array) {
    await writer.write(b);
    offset += b.length;
  }

  return {
    readable,
    /** Bytes written so far: the zip's size until `finish`. */
    get size() {
      return offset;
    },
    async add(name: string, data: Uint8Array, modified?: Date) {
      const r: Record = { name: enc.encode(name), flags: UTF8, ...dosTime(modified ?? new Date()), crc: crc32(data), size: data.length, offset };
      await write(localHeader(r));
      await write(data);
      records.push(r);
    },
    /**
     * Passes a file through. If the source breaks part way, the file is closed at the
     * bytes it had — the zip stays whole and opens — and `complete` is false so the
     * caller can say the file is not all there.
     */
    async addStream(name: string, body: ReadableStream<Uint8Array>, modified?: Date): Promise<{ size: number; complete: boolean }> {
      const r: Record = { name: enc.encode(name), flags: UTF8 | DESCRIPTOR, ...dosTime(modified ?? new Date()), crc: 0, size: 0, offset };
      await write(localHeader(r));
      let complete = true;
      const reader = body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          r.crc = crc32Update(r.crc, value);
          r.size += value.length;
          await write(value);
        }
      } catch {
        complete = false;
        reader.cancel().catch(() => {});
      }
      await write(descriptor(r));
      records.push(r);
      return { size: r.size, complete };
    },
    async finish() {
      for (const b of directory(records, offset)) await write(b);
      await writer.close();
    },
    /** Ends the download as failed: the browser shows a failed download, not a broken file. */
    abort(reason: unknown) {
      writer.abort(reason).catch(() => {});
    },
  };
}
