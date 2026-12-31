'use strict';
// The preview is the user's real profile page: Steam's own HTML and CSS with scripts removed.
// Because the layout is real, showcase positions can be measured instead of guessed.

const CDN = 'https://shared.fastly.steamstatic.com/community_assets/images/items/';
const WIDTH = 1920;
const KINDS = {
  featured: { steam: 22, out: [630], limit: 5e6 },
  artwork: { steam: 13, out: [506, 100], limit: 5e6 },
  workshop: { steam: 12, out: [150, 150, 150, 150, 150], limit: 3e6 },
  infobox: { steam: 8, out: [] },
};
/** File widths of a showcase's pieces. A Workshop showcase has a row of five for each level it was upgraded to. */
const outs = (sc) => (sc.kind === 'workshop' ? Array(sc.count || 5).fill(150) : KINDS[sc.kind].out);
/** The user's own files for the pieces, null where one is still missing. */
const piecesOf = (sc) => outs(sc).map((_, i) => sc.pieces?.[i] || null);
const INVISIBLE = { art: '\u00AD', workshop: '\u3164', box: '\u2063' };

/** Titles are invisible unless the user turned that off. */
const isHidden = (sc) => sc.hidden ?? !sc.title;
const titleOf = (sc, blank) => (isHidden(sc) ? blank : sc.title || blank);

// Showcase titles on the English profile page, by Steam's type number.
const TITLES = {
  'Rarest Achievement Showcase': 1, 'Game Collector': 2, 'Item Showcase': 3, 'Items Up For Trade': 4,
  'Badge Collector': 5, 'Favorite Game': 6, 'Screenshot Showcase': 7, 'Favorite Group': 9,
  'Workshop Showcase': 12, 'Artwork Showcase': 13, 'Video Showcase': 14, 'Favorite Guide': 15,
  'Guide Showcase': 16, 'Achievement Showcase': 17, 'Featured Artwork Showcase': 22,
};
const TITLED = new Set([...Object.values(TITLES), 8]);

/**
 * Matches the showcases an account has (`all`, their types) with the ones its page shows (`shown`,
 * types or 0 when unknown). Steam leaves empty ones off the page, for example after their artwork
 * was deleted. Returns the page position for each, -1 for hidden, or null if they do not fit.
 */
function alignShowcases(all, shown) {
  let next = 0;
  const out = all.map((type) => {
    const seen = shown[next];
    const fits = next < shown.length && (seen === type || (seen === 0 && !TITLED.has(type)));
    return fits ? next++ : -1;
  });
  return next === shown.length ? out : null;
}

/** A plain head and shoulders, shown instead of the user's picture. */
const NOBODY = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path fill="#2b3137" d="M0 0h64v64H0z"/><g fill="#8f9ba2"><circle cx="32" cy="25" r="11"/><path d="M10 60c1-14 10-20 22-20s21 6 22 20z"/></g></svg>').replace(/'/g, '%27')}`;

const isVideo = (url) => /\.(webm|mp4)$/i.test(url);
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Changes only when the video shows a new picture; its clock moves on every screen refresh. */
const shown = new WeakMap();
function shownFrame(video) {
  let s = shown.get(video);
  if (!s) {
    s = { count: 0, called: 0 };
    shown.set(video, s);
    const next = () => {
      s.count++;
      s.called = performance.now();
      video.requestVideoFrameCallback(next);
    };
    video.requestVideoFrameCallback(next);
  }
  // Go by the clock if the browser stops reporting frames.
  return performance.now() - s.called < 250 ? s.count : video.currentTime + 1e9;
}

/** Loads an image or video once and remembers its size and data. */
const media = new Map();
const asked = new Map(); // When each was last wanted.
function loadMedia(url) {
  asked.set(url, performance.now());
  if (!media.has(url)) {
    const job = (async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(await res.text().catch(() => res.statusText));
      const blob = await res.blob();
      const src = URL.createObjectURL(blob);
      const video = isVideo(url);
      const el = document.createElement(video ? 'video' : 'img');
      if (video) {
        Object.assign(el, { muted: true, loop: true, preload: 'auto', playsInline: true, src });
        await new Promise((ok, no) => {
          el.onloadeddata = ok;
          el.onerror = () => no(new Error('This video could not be opened.'));
        });
      } else {
        el.src = src;
        await el.decode();
      }
      return {
        url, blob, src, video, el,
        w: video ? el.videoWidth : el.naturalWidth,
        h: video ? el.videoHeight : el.naturalHeight,
        animated: video || (/\.(gif|webp)$/i.test(url) && (await frameCount(blob)) > 1),
      };
    })();
    media.set(url, job);
    job.catch(() => media.delete(url));
  }
  return media.get(url);
}

/** Lets go of files nothing shows any more. A few stay, for going back and forth between choices. */
async function forgetMedia(used, spare = 4) {
  for (const [url, job] of [...media].slice(0, -spare)) {
    const m = await job.catch(() => null);
    if (!m || used().includes(m) || media.get(url) !== job || performance.now() - asked.get(url) < 10000) continue;
    media.delete(url);
    asked.delete(url);
    stopVideo(m.el);
    URL.revokeObjectURL(m.src);
  }
}

/** A video keeps playing, and keeps its memory, even after it was taken off the page. */
function stopVideo(v) {
  if (v?.localName !== 'video') return;
  v.pause();
  v.removeAttribute('src');
  v.replaceChildren();
  v.load();
}

async function frameCount(blob) {
  try {
    const decoder = new ImageDecoder({ data: await blob.arrayBuffer(), type: blob.type });
    await decoder.tracks.ready;
    const n = decoder.tracks.selectedTrack.frameCount;
    decoder.close();
    return n;
  } catch {
    return 1;
  }
}

// ---- Crop geometry, shared by the live preview and the exporter ----

/** Copies of the image needed to cover region R, relative to R. G is the image's place on the page. */
function tiles(G, R, mode) {
  const first = Math.floor((R.y - G.y) / G.h);
  const last = Math.floor((R.y + R.h - 1 - G.y) / G.h);
  const loop = mode === 'mirror' || mode === 'repeat';
  const out = [];
  for (let k = first; k <= last; k++) {
    if (k !== 0 && !loop) continue;
    out.push({ x: G.x - R.x, y: G.y + k * G.h - R.y, flip: mode === 'mirror' && Math.abs(k) % 2 === 1 });
  }
  return out;
}

const fadeRange = (G, R) => [G.y + G.h * 0.7 - R.y, G.y + G.h - R.y];

function paint(ctx, source, G, R, mode, scale, quality = 'high') {
  const { width, height } = ctx.canvas;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = quality;
  for (const t of tiles(G, R, mode)) {
    ctx.setTransform(scale, 0, 0, t.flip ? -scale : scale, t.x * scale, (t.flip ? t.y + G.h : t.y) * scale);
    ctx.drawImage(source, 0, 0, G.w, G.h);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (mode === 'fade') {
    const [from, to] = fadeRange(G, R).map((v) => v * scale);
    const fade = ctx.createLinearGradient(0, from, 0, to);
    fade.addColorStop(0, '#0000');
    fade.addColorStop(1, '#000');
    ctx.fillStyle = fade;
    ctx.fillRect(0, Math.max(0, from), width, height);
  }
}

// ---- Steam's text formatting, enough for previews ----

function bbcode(text) {
  let s = escapeHtml(text);
  for (const [tag, html] of [['b', 'b'], ['i', 'i'], ['u', 'u'], ['strike', 's']])
    s = s.replace(new RegExp(`\\[${tag}\\]([\\s\\S]*?)\\[/${tag}\\]`, 'gi'), `<${html}>$1</${html}>`);
  return s
    .replace(/\[h1\]([\s\S]*?)\[\/h1\]/gi, '<div class="bb_h1">$1</div>')
    .replace(/\[spoiler\]([\s\S]*?)\[\/spoiler\]/gi, '<span class="bb_spoiler"><span>$1</span></span>')
    .replace(/\[url=[^\]]*\]([\s\S]*?)\[\/url\]/gi, '<a class="bb_link">$1</a>')
    .replace(/\[hr\](\[\/hr\])?/gi, '<hr>')
    .replace(/:([a-z0-9_]{2,40}):/gi, '<img class="emoticon" src="https://community.fastly.steamstatic.com/economy/emoticon/$1">')
    .replace(/\n/g, '<br>');
}

/** Steam's names for a game profile's colours, and the CSS variables its page uses them for. */
const PROFILE_COLORS = {
  backgroundgradient_left: ['--gradient-left', '--gradient-background-left'],
  backgroundgradient_right: ['--gradient-right', '--gradient-background-right'],
  backgroundgradient_center: ['--gradient-background'],
  showcasegradient_left: ['--gradient-showcase-header-left'],
  showcasegradient_right: ['--color-showcase-header'],
};

class Scene {
  constructor(frame) {
    this.frame = frame;
    this.live = [];
    this.small = new WeakMap();
    this.token = 0;
    const tick = () => {
      this.draw();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  get doc() {
    return this.frame.contentDocument;
  }

  /** Shows a profile. `types` lists the showcases the account has. Returns them in order. */
  async load(html, types) {
    this.token++; // A background still loading belongs to the old page.
    stopVideo(this.video);
    this.video = null;
    this.live = [];
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    parsed.querySelectorAll('script, iframe, object, embed, base, meta[http-equiv], noscript').forEach((e) => e.remove());
    for (const el of parsed.querySelectorAll('*'))
      for (const a of [...el.attributes])
        if (/^on/i.test(a.name) || /^\s*javascript:/i.test(a.value)) el.removeAttribute(a.name);
    // Belt and braces: even if something slipped through, no script may run in the preview.
    parsed.head.insertAdjacentHTML(
      'afterbegin',
      `<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'">
       <base href="https://steamcommunity.com/">
       <style>::-webkit-scrollbar{display:none} html{overflow-y:scroll}
       .rs-slot{position:relative;overflow:hidden;background:#000;width:100%;margin:0 auto}
       .rs-slot>*{position:absolute;max-width:none!important}
       .rs-pick{outline:2px solid #2fd0e0;outline-offset:4px;border-radius:10px}
       .rs-save{position:absolute;top:calc(8px*var(--k,1));right:calc(8px*var(--k,1));z-index:100000;width:calc(34px*var(--k,1));height:calc(34px*var(--k,1));padding:calc(8px*var(--k,1));border:0;border-radius:50%;background:#0c0e10c0;color:#fff;opacity:0;cursor:pointer;transition:opacity .15s}
       .rs-save svg{display:block;width:100%;height:100%;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
       [data-rs]:hover .rs-save{opacity:.6}
       [data-rs] .rs-save:hover,.rs-save:focus-visible{opacity:1;color:#2fd0e0}
       .rs-anon :is(.header_real_name,.header_location,.profile_friend_links,.profile_group_links,.profile_comment_area,.profile_in_game_name,.profile_ban_status),
       .rs-anon .profile_leftcol>.profile_customization,
       .rs-anon .profile_customization_area>.profile_customization:not([data-rs]):not(.myart):not(:has(.workshop_showcase_multiitem)){display:none!important}
       #rs-sizes{position:absolute;left:0;top:0;width:0;height:0;z-index:99999;pointer-events:none;font:600 calc(12px*var(--k,1))/1.3 "Segoe UI",sans-serif;color:#2fd0e0}
       #rs-sizes>*{position:absolute;box-sizing:border-box}
       #rs-sizes>div{box-shadow:inset 0 0 0 calc(1px*var(--k,1)) #2fd0e0;text-align:center}
       #rs-sizes span{background:#0c0e10e6;border-radius:calc(9px*var(--k,1));padding:calc(1px*var(--k,1)) calc(7px*var(--k,1))}
       #rs-sizes>div>span{position:sticky;top:calc(8px*var(--k,1));display:inline-block;margin:calc(8px*var(--k,1)) 0;max-width:100%}
       #rs-sizes>span{white-space:nowrap;transform:translate(-100%,-100%)}</style>`
    );
    await new Promise((ok) => {
      this.frame.onload = ok;
      this.frame.srcdoc = '<!doctype html>' + parsed.documentElement.outerHTML;
    });

    const d = this.doc;
    d.addEventListener('click', (e) => {
      e.preventDefault();
      const mine = e.target.closest('[data-rs]');
      if (mine && e.target.closest('.rs-save')) return this.onsave?.(mine.dataset.rs);
      if (mine) this.onpick?.(mine.dataset.rs);
    });
    d.addEventListener('keydown', (e) => e.key === 'Escape' && this.onescape?.());
    this.page = d.querySelector('div.profile_page');
    if (!this.page) throw new Error('Steam returned a page without a profile.');

    // Accounts without showcases have no area for them yet.
    this.area = d.querySelector('.profile_customization_area');
    if (!this.area) {
      this.area = d.createElement('div');
      this.area.className = 'profile_customization_area';
      d.querySelector('.profile_leftcol')?.prepend(this.area);
    }
    // Images arrive one by one and change the layout, so the sizes follow it.
    new ResizeObserver(() => this.drawSizes()).observe(this.area);
    this.existing = [...this.area.children].filter((e) => e.classList.contains('profile_customization'));

    const source = d.querySelector('.profile_animated_background source');
    const style = /url\(\s*['"]?([^'")]+)/.exec(this.page.style.backgroundImage || '');
    const count = (list) => Number(d.querySelector(`.profile_count_link a[href$="/${list}/"]`)?.textContent.replace(/\D/g, '')) || 0;
    this.artworks = count('images');
    this.workshop = count('myworkshopfiles');
    this.liveBackground = source?.src || style?.[1] || null;
    this.liveTheme = [...d.body.classList].find((c) => c.endsWith('Theme')) || 'DefaultTheme';
    this.liveFrame = d.querySelector('.playerAvatar .profile_avatar_frame img')?.src || null;
    this.liveAvatar = d.querySelector('.playerAvatarAutoSizeInner > picture img, .playerAvatarAutoSizeInner > img');
    this.liveAvatar = this.liveAvatar?.getAttribute('srcset') || this.liveAvatar?.src || null;
    this.liveName = d.querySelector('.actual_persona_name')?.textContent || '';
    this.liveSummary = d.querySelector('.profile_summary')?.innerHTML || '';
    for (const v of d.querySelectorAll('video')) {
      v.muted = true;
      v.play().catch(() => {});
    }
    this.background = null;
    const heading = (e) => (e.querySelector('.profile_customization_header')?.textContent || '').trim();
    const shown = this.existing;
    if (types) {
      const typeOf = (e) => (e.querySelector('.customtext_showcase') ? 8 : TITLES[heading(e)] || 0);
      const places = alignShowcases(types, shown.map(typeOf));
      if (places) {
        this.existing = places.map((p) => shown[p] || null);
        return this.existing.map((e, i) => ({ index: i, type: types[i], hidden: !e, label: e ? heading(e) : '' }));
      }
    }
    return shown.map((e, i) => ({ index: i, type: 0, hidden: false, label: heading(e) }));
  }

  /** `url` of the background to show, or null for none. */
  async setBackground(url, tiled) {
    const token = ++this.token;
    const m = url ? await loadMedia(url) : null;
    if (token !== this.token) return; // A newer choice won.
    const d = this.doc;
    if (!this.page) return;
    const old = d.querySelector('.profile_animated_background');
    stopVideo(old?.querySelector('video'));
    old?.remove();
    for (const el of [d.body, this.page, d.querySelector('.profile_content')]) el?.classList.toggle('has_profile_background', !!m);
    this.page.style.backgroundImage = m && !m.video ? `url("${m.src}")` : '';
    this.page.style.backgroundRepeat = tiled ? 'repeat' : '';
    this.video = null;
    if (m?.video) {
      const box = d.createElement('div');
      box.className = 'profile_animated_background';
      this.video = d.createElement('video');
      Object.assign(this.video, { muted: true, loop: true, playsInline: true, src: m.src });
      box.append(this.video);
      this.page.prepend(box);
      this.video.play().catch(() => {});
    }
    this.background = m;
  }

  /** `colors` are a game profile's own, as [Steam's name or CSS variable, colour]. */
  setTheme(name, colors = []) {
    if (!this.page) return;
    const body = this.doc.body;
    for (const key of this.colors || []) body.style.removeProperty(key);
    this.colors = [];
    for (const [key, value] of colors)
      for (const name of key.startsWith('--') ? [key] : PROFILE_COLORS[key] || []) {
        body.style.setProperty(name, value);
        this.colors.push(name);
      }
    for (const c of [...body.classList]) if (c.endsWith('Theme')) body.classList.remove(c);
    body.classList.add(name || this.liveTheme);
  }

  /** Hides whose profile this is. `name` is shown instead. Follow with setAvatar, setTexts and render. */
  setAnonymous(on, name) {
    this.alias = on ? name : null;
    const d = this.doc;
    if (!this.page) return;
    d.documentElement.classList.toggle('rs-anon', on);
    // The browser shows a link's address, which holds the profile name, while the mouse is on it.
    for (const a of d.querySelectorAll('a[href], a[data-rs-href]')) {
      a.dataset.rsHref ??= a.getAttribute('href');
      a.setAttribute('href', on ? '#' : a.dataset.rsHref);
    }
    // Workshop showcases that are on the profile already carry the name and picture too.
    for (const el of this.existing.filter(Boolean)) {
      for (const e of el.querySelectorAll('.myworkshop_playerName')) {
        e.dataset.rsText ??= e.textContent;
        e.textContent = on ? `${name}'s Workshop` : e.dataset.rsText;
      }
      for (const box of el.querySelectorAll('.myworkshop_showcase_header .playerAvatar')) {
        box.rsHtml ??= box.innerHTML;
        box.innerHTML = on ? `<img src="${NOBODY}">` : box.rsHtml;
      }
    }
  }

  get shownName() {
    return this.alias ?? this.liveName;
  }

  get shownAvatar() {
    return this.avatar || (this.alias != null ? NOBODY : this.liveAvatar);
  }

  /** null restores the live one, 'none' removes the frame. */
  setAvatar(frame, avatar) {
    this.avatar = avatar || null;
    if (!this.page) return;
    const holder = this.doc.querySelector('.profile_header .playerAvatarAutoSizeInner');
    if (!holder) return;
    const f = frame === 'none' ? null : frame || this.liveFrame;
    const a = this.shownAvatar;
    holder.innerHTML =
      (f ? `<div class="profile_avatar_frame"><img src="${escapeHtml(f)}"></div>` : '') +
      (a ? `<img src="${escapeHtml(a.split(' ')[0])}">` : '');
  }

  setTexts(name, summary) {
    const n = this.doc.querySelector('.actual_persona_name');
    if (n) n.textContent = name || this.shownName;
    for (const el of this.doc.querySelectorAll('.profile_summary')) el.innerHTML = summary ? bbcode(summary) : this.alias != null ? '' : this.liveSummary;
  }

  // ---- Showcases ----

  /**
   * Steam puts a "+ N" box under the small piece of an Artwork showcase: all artwork of the account
   * minus the two shown there. New uploads count too.
   */
  moreArtworks(list) {
    const added = list.reduce((n, sc) => n + ({ featured: 1, artwork: 2 }[sc.kind] || 0), 0);
    return Math.max(0, this.artworks + added - 2);
  }

  /** Rebuilds the showcase column in the given order. */
  render(list, selected) {
    this.live = [];
    this.more = this.moreArtworks(list);
    const nodes = list.map((sc) => {
      if (sc.kind === 'existing') return this.existing[sc.index];
      const el = this.build(sc);
      el.dataset.rs = sc.id;
      el.classList.toggle('rs-pick', sc.id === selected);
      return el;
    });
    this.area.replaceChildren(...nodes.filter(Boolean));
    // Later showcases depend on the height of earlier ones, so measure once all are in place.
    for (const sc of list) if (sc.slots) this.fill(sc);
    this.list = list;
    this.drawSizes();
    this.rest();
  }

  /** Width and height of every picture in the showcases, as Steam shows it and as a file. */
  measure() {
    const groups = [];
    for (const box of this.area.children) {
      const sc = this.list?.find((s) => s.id === box.dataset.rs);
      const pieces = sc?.slots
        ? sc.slots.map((el, i) => {
            const r = el.getBoundingClientRect();
            const w = outs(sc)[i];
            return { r, w, h: Math.max(1, Math.round((sc.h * w) / r.width)) };
          })
        : [...box.querySelectorAll('.screenshot_showcase_screenshot > img:not(.play_video_icon), .workshop_showcase_multiitem .workshop_showcase_item_image')]
            .map((el) => ({ r: el.getBoundingClientRect(), w: el.naturalWidth, h: el.naturalHeight }));
      const seen = pieces.filter((p) => p.r.width > 30 && p.r.height > 1);
      if (seen.length) groups.push(seen);
    }
    return groups;
  }

  /** Shows or hides the sizes. `scale` is how much the preview is shrunk; the labels undo it. */
  setSizes(on, scale) {
    this.sizes = on;
    this.scale = scale;
    this.drawSizes();
  }

  drawSizes() {
    const root = this.doc?.documentElement;
    if (!root || !this.area) return;
    root.style.setProperty('--k', 1 / (this.scale || 1)); // Undoes the preview's shrinking for the app's own marks.
    let layer = this.doc.getElementById('rs-sizes');
    if (!this.sizes) return layer?.remove();
    if (!layer) {
      layer = this.doc.createElement('div');
      layer.id = 'rs-sizes';
      root.append(layer);
    }
    const o = layer.getBoundingClientRect();
    const size = (w, h) => `${Math.round(w)} × ${Math.round(h)}`;
    const nodes = [];
    for (const pieces of this.measure()) {
      for (const { r } of pieces) {
        const el = this.doc.createElement('div');
        el.style.cssText = `left:${r.left - o.left}px;top:${r.top - o.top}px;width:${r.width}px;height:${r.height}px`;
        const label = this.doc.createElement('span');
        label.textContent = size(r.width, r.height);
        el.append(label);
        nodes.push(el);
      }
      const left = Math.min(...pieces.map((p) => p.r.left));
      const top = Math.min(...pieces.map((p) => p.r.top));
      const right = Math.max(...pieces.map((p) => p.r.right));
      const bottom = Math.max(...pieces.map((p) => p.r.bottom));
      // Steam may show a file smaller than it is, which is worth knowing. Equal sizes are not repeated.
      const scaled = pieces.some((p) => p.w && Math.abs(p.w - p.r.width) > 1);
      const files = scaled ? [...new Set(pieces.filter((p) => p.w).map((p) => size(p.w, p.h)))] : [];
      const total = this.doc.createElement('span');
      total.textContent = [
        pieces.length > 1 ? `${T('sizes_total')} ${size(right - left, bottom - top)}` : '',
        files.length ? `${T('sizes_file')} ${files.slice(0, 3).join(', ')}` : '',
      ].filter(Boolean).join('  ·  ');
      total.style.cssText = `left:${right - o.left}px;top:${top - o.top - 3}px`;
      if (total.textContent) nodes.push(total);
    }
    layer.replaceChildren(...nodes);
  }

  build(sc) {
    const d = this.doc;
    const el = d.createElement('div');
    const kind = KINDS[sc.kind];
    const title = escapeHtml(titleOf(sc, INVISIBLE.art));
    const slot = (max) => `<div class="rs-slot" style="height:${sc.h}px;max-width:${max}px${sc.kind === 'workshop' ? ';display:inline-block' : ''}"></div>`; // Like Steam's pictures, which leave a small gap below them.
    if (sc.kind === 'infobox') {
      el.className = 'profile_customization';
      el.innerHTML = `<div class="profile_customization_header ellipsis">${escapeHtml(titleOf(sc, INVISIBLE.box))}</div>
        <div class="profile_customization_block"><div class="customtext_showcase"><div class="showcase_content_bg showcase_notes">${bbcode(sc.text || '')}</div></div></div>`;
      return el;
    }
    if (sc.kind === 'workshop') {
      el.className = 'profile_customization';
      const tile = `<div class="workshop_showcase_mutiitem_ctn" style="width:20%"><div class="workshop_showcase_multiitem showcase_slot"><a>${slot(150)}</a></div></div>`;
      const avatar = this.shownAvatar ? `<img src="${escapeHtml(this.shownAvatar.split(' ')[0])}">` : '';
      el.innerHTML = `<div class="profile_customization_header">Workshop Showcase</div>
        <div class="myworkshop_showcase_header"><div class="playerAvatar offline">${avatar}</div>
        <a class="myworkshop_playerName">${escapeHtml(this.shownName)}'s Workshop</a></div>
        <div class="profile_customization_block"><div class="myworkshop_showcase">${tile.repeat(outs(sc).length)}<div style="clear:both"></div></div></div>`;
    } else {
      const single = sc.kind === 'featured';
      el.className = 'profile_customization myart';
      el.innerHTML = `<div class="profile_customization_header">${single ? 'Featured Artwork' : 'Artwork'} Showcase</div>
        <div class="profile_customization_block"><div class="screenshot_showcase">
        <div class="screenshot_showcase_primary ${single ? 'single' : ''} showcase_slot">
          <a class="screenshot_showcase_screenshot">${slot(kind.out[0])}</a>
          <div class="screenshot_showcase_itemname">${title}</div><div class="screenshot_showcase_stats"></div></div>
        ${single ? '' : `<div class="screenshot_showcase_rightcol"><div class="screenshot_showcase_smallscreenshot showcase_slot"><a class="screenshot_showcase_screenshot">${slot(100)}</a></div>${this.more ? `<a class="screenshot_showcase_smallscreenshot screenshot_count"><div class="screenshot_showcase_screenshot">+ ${this.more}</div></a>` : ''}</div>`}
        <div style="clear:both"></div></div></div>`;
    }
    sc.slots = [...el.querySelectorAll('.rs-slot')];
    const block = el.querySelector('.profile_customization_block');
    block.style.position = 'relative';
    block.insertAdjacentHTML('beforeend', `<button class="rs-save" title="${escapeHtml(T('save_one'))}" aria-label="${escapeHtml(T('save_one'))}"><svg viewBox="0 0 24 24"><path d="M12 4v11m-5-5 5 5 5-5M5 20h14"/></svg></button>`);
    return el;
  }

  /** Slot rectangles relative to the profile page's top left corner. */
  regions(sc) {
    const o = this.page.getBoundingClientRect();
    return sc.slots.map((s) => {
      const r = s.getBoundingClientRect();
      return { x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height };
    });
  }

  /** Where the source image sits on the page. */
  geometry(sc, regions = this.regions(sc)) {
    if (sc.source === 'bg') {
      const m = this.background;
      if (!m) return null;
      const page = this.page.getBoundingClientRect().width;
      const full = this.page.classList.contains('full_width_background');
      const w = m.video ? 1920 : full ? page : m.w;
      return { x: (page - w) / 2, y: 0, w, h: (m.h * w) / m.w };
    }
    const m = sc.loaded;
    if (!m) return null;
    const left = Math.min(...regions.map((r) => r.x));
    const width = Math.max(...regions.map((r) => r.x + r.w)) - left;
    const w = width * (sc.zoom || 1);
    const h = (m.h * w) / m.w;
    return {
      x: left - (w - width) * (sc.ox ?? 0.5),
      y: regions[0].y - Math.max(0, h - this.span(sc, regions)) * (sc.oy ?? 0),
      w, h,
    };
  }

  /** Height from the top of the first row of pieces to the end of the last. */
  span(sc, regions) {
    const last = regions.at(-1);
    return sc.kind === 'workshop' ? last.y + last.h - regions[0].y : sc.h;
  }

  /** How tall each piece must be so that all rows together are `total` tall. */
  perPiece(sc, total, regions = this.regions(sc)) {
    if (sc.kind !== 'workshop') return total;
    const rows = regions.length / 5;
    return (total - (this.span(sc, regions) - rows * regions[0].h)) / rows;
  }

  source(sc) {
    if (sc.source === 'parts') return piecesOf(sc).find((m) => m?.animated) || piecesOf(sc).find(Boolean);
    return sc.source === 'bg' ? this.background : sc.loaded;
  }

  /** What slot i shows and where: { m, G }, or null while it is empty. */
  slotImage(sc, i, regions) {
    if (sc.source !== 'parts') {
      const [m, G] = [this.source(sc), this.geometry(sc, regions)];
      return m && G ? { m, G } : null;
    }
    const m = piecesOf(sc)[i];
    const R = regions[i];
    return m ? { m, G: { x: R.x, y: R.y, w: R.w, h: (m.h * R.w) / m.w } } : null;
  }

  /** Height at which the user's own file, or the tallest of the pieces, is seen whole. */
  fileHeight(sc) {
    if (sc.source !== 'parts') return this.perPiece(sc, this.geometry(sc)?.h || 0);
    const regions = this.regions(sc);
    return Math.max(0, ...regions.map((_, i) => this.slotImage(sc, i, regions)?.G.h || 0));
  }

  fill(sc) {
    const last = sc.slots.at(-1);
    const button = last.closest('[data-rs]').querySelector('.rs-save');
    const [block, piece] = [button.parentElement, last].map((e) => e.getBoundingClientRect());
    button.style.top = `calc(${piece.top - block.top}px + 8px*var(--k,1))`;
    button.style.right = `calc(${block.right - piece.right}px + 8px*var(--k,1))`;
    const regions = this.regions(sc);
    const mode = sc.ext || 'mirror';
    sc.slots.forEach((slot, i) => {
      const R = regions[i];
      const image = this.slotImage(sc, i, regions);
      if (!image) return;
      const { m, G } = image;
      if (m.video) {
        const canvas = this.doc.createElement('canvas');
        canvas.width = Math.max(1, Math.round(R.w));
        canvas.height = Math.max(1, Math.round(R.h));
        canvas.style.cssText = 'inset:0;width:100%;height:100%';
        slot.replaceChildren(canvas);
        const ctx = canvas.getContext('2d', { alpha: false });
        this.live.push({ canvas, ctx, G, R, mode, sc, m, at: -1 });
        if (sc.source !== 'bg') m.el.play().catch(() => {});
        return;
      }
      // Still images and GIFs need no redraws: the browser shows them directly.
      const parts = tiles(G, R, mode).map((t) => {
        const img = this.doc.createElement('img');
        img.src = m.src;
        img.style.cssText = `left:${t.x}px;top:${t.y}px;width:${G.w}px;height:${G.h}px;${t.flip ? 'transform:scaleY(-1)' : ''}`;
        return img;
      });
      if (mode === 'fade') {
        const [from, to] = fadeRange(G, R);
        const shade = this.doc.createElement('div');
        shade.style.cssText = `inset:0;background:linear-gradient(transparent ${from}px,#000 ${to}px)`;
        parts.push(shade);
      }
      slot.replaceChildren(...parts);
    });
  }

  /** Redraws video crops that are on screen and have a new frame. */
  draw() {
    if (!this.live.length || document.hidden) return;
    const height = this.frame.clientHeight;
    for (const p of this.live) {
      const video = p.sc.source === 'bg' ? this.video : p.m.el;
      if (!video || video.readyState < 2) continue;
      const at = shownFrame(video);
      if (at === p.at) continue;
      const box = p.canvas.getBoundingClientRect();
      if (box.bottom < 0 || box.top > height) continue;
      p.at = at;
      paint(p.ctx, this.smaller(video, at, p.G), p.G, p.R, p.mode, 1, 'low');
    }
  }

  /** A video much larger than it is shown is scaled down once per frame, not once per piece. */
  smaller(video, at, G) {
    if (video.videoWidth <= G.w * 1.3) return video;
    const w = Math.ceil(G.w);
    let c = this.small.get(video);
    if (!c || c.canvas.width !== w) {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = Math.max(1, Math.ceil(G.h));
      c = { canvas, ctx: canvas.getContext('2d', { alpha: false }), at: -1 };
      c.ctx.imageSmoothingQuality = 'medium';
      this.small.set(video, c);
    }
    if (c.at !== at) {
      c.at = at;
      c.ctx.drawImage(video, 0, 0, c.canvas.width, c.canvas.height);
    }
    return c.canvas;
  }

  /** Stops videos nothing shows any more. With `all`, the rest too, while files are being built. */
  async rest(all = false) {
    const used = new Set(all ? [] : this.live.map((p) => p.m.el));
    if (this.video) all ? this.video.pause() : this.video.play().catch(() => {});
    for (const job of [...media.values()]) {
      const m = await job.catch(() => null);
      if (m?.video) used.has(m.el) ? m.el.play().catch(() => {}) : m.el.pause();
    }
    if (!all) forgetMedia(() => [this.background, ...(this.list || []).flatMap((sc) => [sc.loaded, ...(sc.pieces || [])])]);
  }

  /** Distance from a showcase's top to the bottom of the background. */
  toBackgroundEnd(sc) {
    const G = this.geometry({ ...sc, source: 'bg' });
    return G ? Math.round(this.perPiece(sc, G.h - this.regions(sc)[0].y)) : 0;
  }

  scrollTo(id) {
    this.doc?.querySelector(`[data-rs="${id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}
