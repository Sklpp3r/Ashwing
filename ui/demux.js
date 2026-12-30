'use strict';
// Reads the packets out of MP4 and WebM files, so exports can decode a video straight through
// instead of seeking to every frame. Returns null for anything unusual; the caller then seeks.

/** { config, samples: [{ at, size, key, time }] } with times in seconds, in decoding order. */
function demux(buffer) {
  try {
    const bytes = new Uint8Array(buffer);
    const found = bytes[0] === 0x1a && bytes[1] === 0x45 ? demuxWebm(bytes) : demuxMp4(bytes);
    if (!found?.samples.length || !found.samples[0].key) return null;
    if (found.samples.some((s) => s.at + s.size > bytes.length || !Number.isFinite(s.time))) return null;
    const start = found.samples.reduce((a, s) => Math.min(a, s.time), Infinity);
    for (const s of found.samples) s.time -= start;
    return found;
  } catch {
    return null;
  }
}

function demuxMp4(bytes) {
  const view = new DataView(bytes.buffer);
  const u32 = (at) => view.getUint32(at);
  const u64 = (at) => u32(at) * 2 ** 32 + u32(at + 4);
  const name = (at) => String.fromCharCode(...bytes.subarray(at, at + 4));
  const boxes = (from, to) => {
    const out = {};
    for (let at = from; at + 8 <= to; ) {
      let size = u32(at);
      let head = 8;
      if (size === 1) [size, head] = [u64(at + 8), 16];
      if (size === 0) size = to - at;
      if (size < head) break;
      (out[name(at + 4)] ||= []).push([at + head, Math.min(to, at + size)]);
      at += size;
    }
    return out;
  };
  const inside = (box) => boxes(...box[0]);
  const top = boxes(0, bytes.length);
  if (top.moof) return null;
  for (const trak of inside(top.moov).trak) {
    const t = boxes(...trak);
    const mdia = inside(t.mdia);
    if (name(mdia.hdlr[0][0] + 8) !== 'vide') continue;
    // Phones store turned videos with a rotation; the browser's player handles those.
    const tkhd = t.tkhd[0][0];
    const matrix = tkhd + (bytes[tkhd] ? 52 : 40);
    if (u32(matrix) !== 0x10000 || u32(matrix + 4) || u32(matrix + 12) || u32(matrix + 16) !== 0x10000) return null;

    const mdhd = mdia.mdhd[0][0];
    const scale = u32(mdhd + (bytes[mdhd] ? 20 : 12));
    const table = inside(inside(mdia.minf).stbl);
    const entry = table.stsd[0][0] + 8;
    if (u32(entry - 4) !== 1) return null;
    const kind = name(entry + 4);
    const extra = boxes(entry + 86, entry + u32(entry));
    const config = {};
    if (kind === 'avc1' && extra.avcC) {
      const [from, to] = extra.avcC[0];
      config.description = bytes.slice(from, to);
      config.codec = 'avc1.' + [1, 2, 3].map((i) => bytes[from + i].toString(16).padStart(2, '0')).join('');
    } else if (kind === 'vp09') config.codec = 'vp09.00.51.08';
    else if (kind === 'av01') config.codec = 'av01.0.13M.08';
    else return null;

    const rows = (box, width) => {
      const at = box[0][0] + 8;
      return Array.from({ length: u32(at - 4) }, (_, i) => at + i * width);
    };
    const sizes = table.stsz[0][0];
    const count = u32(sizes + 8);
    const samples = Array.from({ length: count }, (_, i) => ({ size: u32(sizes + 4) || u32(sizes + 12 + i * 4), key: !table.stss }));
    for (const r of table.stss ? rows(table.stss, 4) : []) samples[u32(r) - 1].key = true;
    let n = 0;
    let clock = 0;
    for (const r of rows(table.stts, 8))
      for (let i = u32(r); i > 0 && n < count; i--, clock += u32(r + 4)) samples[n++].time = clock / scale;
    n = 0;
    for (const r of table.ctts ? rows(table.ctts, 8) : [])
      for (let i = u32(r); i > 0 && n < count; i--) samples[n++].time += view.getInt32(r + 4) / scale;
    const chunks = table.stco ? rows(table.stco, 4).map(u32) : rows(table.co64, 8).map(u64);
    const runs = rows(table.stsc, 12).map((r) => [u32(r) - 1, u32(r + 4)]);
    n = 0;
    for (let c = 0, run = 0; c < chunks.length; c++) {
      while (runs[run + 1]?.[0] <= c) run++;
      let at = chunks[c];
      for (let i = 0; i < runs[run][1] && n < count; i++) {
        samples[n].at = at;
        at += samples[n++].size;
      }
    }
    return n === count ? { config, samples } : null;
  }
  return null;
}

function demuxWebm(bytes) {
  const number = (at, length) => {
    let n = 0;
    for (let i = 0; i < length; i++) n = n * 256 + bytes[at + i];
    return n;
  };
  /** Length of the variable-size number at `at`, and its value without the length marker. */
  const vint = (at) => {
    const length = Math.clz32(bytes[at]) - 23;
    const first = bytes[at] & (0xff >> length);
    const unknown = first === 0xff >> length && bytes.subarray(at + 1, at + length).every((b) => b === 255);
    // The marker is taken off first: with it, long numbers would lose their last digits.
    return [length, unknown ? Infinity : first * 256 ** (length - 1) + number(at + 1, length - 1)];
  };
  function* children(from, to) {
    for (let at = from; at < to; ) {
      const idLength = Math.clz32(bytes[at]) - 23;
      const id = number(at, idLength);
      const [length, size] = vint(at + idLength);
      const start = at + idLength + length;
      at = Math.min(to, start + size);
      yield [id, start, at];
    }
  }
  let scale = 1e6;
  let track = 0;
  const config = {};
  const samples = [];
  const block = (from, to, clock, key) => {
    const [length, number_] = vint(from);
    if (number_ !== track) return;
    const flags = bytes[from + length + 2];
    if (flags & 6) throw new Error('Laced');
    const offset = (number(from + length, 2) << 16) >> 16;
    const at = from + length + 3;
    samples.push({ at, size: to - at, key: key ?? !!(flags & 0x80), time: ((clock + offset) * scale) / 1e9 });
  };
  for (const [top, segment, segmentEnd] of children(0, bytes.length)) {
    if (top !== 0x18538067) continue;
    for (const [id, from, to] of children(segment, segmentEnd)) {
      if (id === 0x1549a966) {
        for (const [k, a, b] of children(from, to)) if (k === 0x2ad7b1) scale = number(a, b - a);
      } else if (id === 0x1654ae6b) {
        for (const [k, a, b] of children(from, to)) {
          if (k !== 0xae || track) continue;
          const f = new Map([...children(a, b)].map(([i, x, y]) => [i, [x, y - x]]));
          if (number(...f.get(0x83)) !== 1) continue;
          track = number(...f.get(0xd7));
          const codec = String.fromCharCode(...bytes.subarray(f.get(0x86)[0], f.get(0x86)[0] + f.get(0x86)[1]));
          config.codec = { V_VP8: 'vp8', V_VP9: 'vp09.00.51.08', V_AV1: 'av01.0.13M.08' }[codec];
          if (!config.codec) return null;
        }
      } else if (id === 0x1f43b675) {
        let clock = 0;
        for (const [k, a, b] of children(from, to)) {
          if (k === 0xe7) clock = number(a, b - a);
          else if (k === 0xa3) block(a, b, clock);
          else if (k === 0xa0) {
            const group = [...children(a, b)];
            const inner = group.find((g) => g[0] === 0xa1);
            if (inner) block(inner[1], inner[2], clock, !group.some((g) => g[0] === 0xfb));
          }
        }
      }
    }
  }
  return { config, samples };
}
