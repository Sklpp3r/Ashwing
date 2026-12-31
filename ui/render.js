'use strict';
// Turns showcases into the files Steam needs. Frames are drawn here with the browser's decoders and
// encoded by the Rust side, which keeps shrinking the GIF until it fits Steam's limit.

const DELAYS = { 10: 10, 12: 8, 16: 6, 20: 5, 25: 4, 33: 3, 50: 2, 100: 1 }; // GIF delays are whole hundredths of a second.
const AUTO_PIXELS = 3e8; // More than this never fits Steam's limit at full speed, so it only costs time.
const MAX_SECONDS = 20;
const MAX_ANIMATED = 2500;

async function api(path, body) {
  const options = body === undefined ? undefined : { method: 'POST', body };
  const res = await fetch('/api/' + path, options).catch(() => {
    throw new Error(T('no_answer'));
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

const willAnimate = (sc, m) => !!m?.animated && sc.anim !== false && sc.h <= MAX_ANIMATED;

/** Steam shows Workshop images at full height only when it cannot read them, hence the odd last byte. */
async function hexify(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  bytes[bytes.length - 1] = 0x21;
  return new Blob([bytes], { type: blob.type });
}

async function still(canvas, limit) {
  const as = (type, q) => new Promise((ok) => canvas.toBlob(ok, type, q));
  let blob = await as('image/png');
  if (blob && blob.size <= limit) return blob;
  for (const q of [0.96, 0.92, 0.87, 0.8, 0.7, 0.6, 0.45]) {
    blob = await as('image/jpeg', q);
    if (!blob) throw new Error('The image is too large for this computer to draw.');
    if (blob.size <= limit) break;
  }
  return blob;
}

/** Decodes a whole video in one go. Yields nothing when this computer or file does not allow it. */
async function* decoded(m, step) {
  if (!window.VideoDecoder) return;
  const data = await m.blob.arrayBuffer();
  const film = demux(data);
  if (!film) return;
  // The same colours as in the preview, which the file itself may not name.
  const sample = new VideoFrame(m.el, { timestamp: 0 });
  const { colorSpace } = sample;
  sample.close();
  const config = { ...film.config, colorSpace: colorSpace.toJSON() };
  if (!(await VideoDecoder.isConfigSupported(config).catch(() => null))?.supported) return;

  const ready = [];
  let error = null;
  let ended = false;
  let wake = () => {};
  const decoder = new VideoDecoder({
    output: (f) => { ready.push(f); wake(); },
    error: (e) => { error = e; wake(); },
  });
  const samples = film.samples.filter((s) => s.time < MAX_SECONDS + 1);
  const total = Math.min(MAX_SECONDS, samples.reduce((a, s) => Math.max(a, s.time), 0) || step);
  let fed = 0;
  let tick = 0;
  let current = null;
  try {
    decoder.configure(config);
    decoder.ondequeue = () => wake();
    while (tick * step < MAX_SECONDS) {
      // Few frames are kept waiting: they hold on to the graphics card's memory.
      while (!error && fed < samples.length && decoder.decodeQueueSize < 8 && ready.length < 4) {
        const s = samples[fed++];
        decoder.decode(new EncodedVideoChunk({
          type: s.key ? 'key' : 'delta', timestamp: Math.round(s.time * 1e6), data: new Uint8Array(data, s.at, s.size),
        }));
        if (fed === samples.length) decoder.flush().then(() => { ended = true; wake(); }, (e) => { error = e; wake(); });
      }
      if (error) throw error;
      if (!ready.length) {
        if (ended) break;
        await new Promise((ok) => { wake = ok; });
        continue;
      }
      const next = ready.shift();
      // The current frame stays up until the next one is due.
      while (current && tick * step < next.timestamp / 1e6 - 0.001 && tick * step < MAX_SECONDS) {
        yield [current, tick / Math.ceil(total / step)];
        tick++;
      }
      current?.close();
      current = next;
    }
    if (current && tick * step < MAX_SECONDS && tick * step <= current.timestamp / 1e6 + 0.001) yield [current, 1];
  } finally {
    current?.close();
    for (const f of ready) f.close();
    if (decoder.state !== 'closed') decoder.close();
  }
}

/** Yields drawable frames of a video or GIF at an even pace. */
async function* frames(m, delay) {
  const step = delay / 100;
  if (m.video) {
    let done = 0;
    try {
      for await (const f of decoded(m, step)) {
        yield f;
        done++;
      }
      if (done) return;
    } catch (e) {
      console.warn('Seeking instead:', e);
    }
    // The slow way: seek to each frame. Also continues where the decoder gave up.
    const v = document.createElement('video');
    Object.assign(v, { muted: true, preload: 'auto', src: m.src });
    await new Promise((ok, no) => {
      v.onloadeddata = ok;
      v.onerror = () => no(new Error('This video could not be opened.'));
    });
    const length = Math.min(Number.isFinite(v.duration) ? v.duration : MAX_SECONDS, MAX_SECONDS);
    const count = Math.max(1, Math.round(length / step));
    for (let i = done; i < count; i++) {
      await new Promise((ok, no) => {
        v.onseeked = ok;
        v.onerror = () => no(new Error('This video could not be read.'));
        v.currentTime = Math.min(i * step + 0.001, Math.max(0, v.duration - 0.02));
      });
      yield [v, i / count];
    }
    v.removeAttribute('src');
    v.load();
    return;
  }
  const decoder = new ImageDecoder({ data: await m.blob.arrayBuffer(), type: m.blob.type });
  await decoder.tracks.ready;
  const count = decoder.tracks.selectedTrack.frameCount;
  let end = 0;
  let tick = 0;
  try {
    for (let i = 0; i < count && end < MAX_SECONDS; i++) {
      const { image } = await decoder.decode({ frameIndex: i });
      end += Math.max(0.02, (image.duration || 100000) / 1e6);
      // Compare in whole ticks so rounding never drops or doubles a frame.
      while (Math.round(tick * step * 1000) < Math.round(end * 1000)) {
        yield [image, i / count];
        tick++;
      }
      image.close();
    }
  } finally {
    decoder.close();
  }
}

/** As smooth as the size allows: 50 frames a second, the most browsers play in a GIF, or fewer for tall and long artwork. */
function autoDelay(m, parts) {
  const seconds = m.video && Number.isFinite(m.el.duration) ? Math.min(m.el.duration, MAX_SECONDS) : 5;
  const area = Math.max(...parts.map((p) => p.canvas.width * p.canvas.height));
  return [2, 3, 4, 5, 6].find((d) => (area * seconds * 100) / d <= AUTO_PIXELS) || 8;
}

/** Builds every file of one showcase, or returns the files from last time if nothing changed. */
const builds = new Map();
function buildKey(scene, sc, fps) {
  const m = sc.slots && scene.source(sc);
  if (!m) return null;
  const regions = scene.regions(sc);
  if (sc.source === 'parts')
    return JSON.stringify([sc.pieces.map((p) => p?.url), sc.kind, sc.source, sc.ext, sc.anim, fps, regions, sc.h]);
  return JSON.stringify([m.url, sc.kind, sc.raw, sc.source, sc.ext, sc.anim, fps, regions, scene.geometry(sc, regions)]);
}
async function buildShowcase(scene, sc, fps, onProgress) {
  const key = buildKey(scene, sc, fps);
  if (key && builds.has(key)) return builds.get(key);
  const files = await buildFiles(scene, sc, fps, onProgress);
  if (key) builds.set(key, files);
  return files;
}

/** Returns [{ slot, file, size, fits }]. */
async function buildFiles(scene, sc, fps, onProgress) {
  const kind = KINDS[sc.kind];
  const separate = sc.source === 'parts';
  if (separate && !(sc.pieces?.length === kind.out.length && sc.pieces.every(Boolean))) throw new Error(T('parts_missing'));
  const m = scene.source(sc);
  if (!m) throw new Error(T(sc.source === 'bg' ? 'no_bg' : 'no_file'));
  const hex = sc.kind === 'workshop';
  const name = (i) => `${sc.kind}-${i + 1}`;

  if (sc.raw && sc.source === 'file' && sc.kind === 'featured' && /\.(png|jpg|gif)$/i.test(m.url) && m.blob.size <= kind.limit) {
    const done = await api(`out?name=${name(0)}&ext=${m.url.split('.').pop()}`, m.blob);
    return [{ slot: 0, ...done }];
  }

  const regions = scene.regions(sc);
  const mode = sc.ext || 'mirror';
  const parts = regions.map((R, i) => {
    const scale = kind.out[i] / R.w;
    const canvas = document.createElement('canvas');
    canvas.width = kind.out[i];
    canvas.height = Math.max(1, Math.round(R.h * scale));
    return { R, scale, canvas, slot: i };
  });
  // All pieces of a showcase must end up equally tall, or Steam's row looks uneven.
  if (hex) for (const p of parts) p.canvas.height = parts[0].canvas.height;
  const options = { limit: kind.limit, hex, keep_rate: !!DELAYS[fps] };
  if (!separate) {
    const { G } = scene.slotImage(sc, 0, regions);
    const delay = willAnimate(sc, m) && (DELAYS[fps] || autoDelay(m, parts));
    return buildParts(m, parts, G, mode, delay, options, name, onProgress);
  }

  // Five files of their own, one after another. They share one pace, so pieces of one animation stay together.
  const images = parts.map((p) => scene.slotImage(sc, p.slot, regions));
  const delay = DELAYS[fps] || Math.max(2, ...parts.map((p, i) => (willAnimate(sc, images[i].m) ? autoDelay(images[i].m, [p]) : 0)));
  const out = [];
  for (const [i, p] of parts.entries()) {
    const { m: own, G } = images[i];
    const say = (part) => onProgress?.((i + Math.min(1, part)) / parts.length);
    // A piece that already has the right size goes up as it is, without losing quality.
    const ready = /\.(png|jpg|gif)$/i.test(own.url) && own.w === p.canvas.width && Math.abs(own.h - p.canvas.height) <= 1
      && own.blob.size <= kind.limit && (!own.animated || willAnimate(sc, own));
    if (ready) out.push({ slot: p.slot, ...(await api(`out?name=${name(p.slot)}&ext=${own.url.split('.').pop()}`, await hexify(own.blob))), fits: true });
    else out.push(...(await buildParts(own, [p], G, mode, willAnimate(sc, own) && delay, options, name, say)));
    if (aborted) throw new Error('Cancelled');
    say(1);
  }
  return out;
}

/** Cuts the given pieces from one image or animation. Without a delay it stays still. */
async function buildParts(m, parts, G, mode, delay, options, name, onProgress) {
  const { limit, hex } = options;
  const draw = (p, source) => paint(p.ctx, source, G, p.R, mode, p.scale);
  if (!delay) {
    const source = m.video ? await firstFrame(m) : m.el;
    const out = [];
    for (const [i, p] of parts.entries()) {
      p.ctx = p.canvas.getContext('2d', { alpha: false });
      draw(p, source);
      let blob = await still(p.canvas, limit);
      const fits = blob.size <= limit;
      if (hex) blob = await hexify(blob);
      const ext = blob.type === 'image/png' ? 'png' : 'jpg';
      out.push({ slot: p.slot, ...(await api(`out?name=${name(p.slot)}&ext=${ext}`, blob)), fits });
      onProgress?.((i + 1) / parts.length);
    }
    return out;
  }
  try {
    return await encode(m, parts, G, delay, options, name, draw, onProgress);
  } catch (e) {
    await new Promise((ok) => setTimeout(ok, 300)); // Frames still on their way.
    for (const p of parts) if (p.id) api(`gif/drop?id=${p.id}`, '').catch(() => {});
    throw e;
  }
}

/** Draws every frame of an animation and has the Rust side turn each piece into a GIF. */
async function encode(m, parts, G, delay, options, name, draw, onProgress) {
  for (const p of parts) {
    p.ctx = p.canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    p.id = await api('gif/begin', JSON.stringify({
      name: name(p.slot), w: p.canvas.width, h: p.canvas.height, delay, ...options,
    }));
  }
  // Each frame is brought to its final size once, and all pieces are cut from that.
  const scale = Math.max(...parts.map((p) => p.scale));
  const sheet = document.createElement('canvas');
  sheet.width = Math.max(1, Math.min(m.w, Math.ceil(G.w * scale)));
  sheet.height = Math.max(1, Math.min(m.h, Math.ceil(G.h * scale)));
  const sheetCtx = sheet.getContext('2d', { alpha: false, willReadFrequently: true });
  sheetCtx.imageSmoothingQuality = 'high';
  // The next frame is drawn while earlier ones are still being stored, in order and at most two behind.
  const stored = [Promise.resolve(), Promise.resolve()];
  for await (const [source, progress] of frames(m, delay)) {
    if (aborted) throw new Error('Cancelled');
    sheetCtx.drawImage(source, 0, 0, sheet.width, sheet.height);
    const pixels = parts.map((p) => {
      draw(p, sheet);
      return p.ctx.getImageData(0, 0, p.canvas.width, p.canvas.height).data;
    });
    const job = stored.at(-1).then(() => Promise.all(parts.map((p, i) => api(`gif/frame?id=${p.id}`, pixels[i]))));
    job.catch(() => {}); // Reported by the await below.
    stored.push(job);
    await stored.shift();
    onProgress?.(progress * 0.7);
  }
  await Promise.all(stored);
  onProgress?.(0.75);
  return Promise.all(parts.map(async (p) => ({ slot: p.slot, ...(await api(`gif/end?id=${p.id}`, '')) })));
}

async function firstFrame(m) {
  for await (const [source] of frames(m, 10)) {
    const copy = document.createElement('canvas');
    copy.width = m.w;
    copy.height = m.h;
    copy.getContext('2d').drawImage(source, 0, 0);
    return copy;
  }
}
