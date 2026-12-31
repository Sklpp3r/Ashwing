'use strict';
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const send = (cmd, data = {}) => window.ipc.postMessage(JSON.stringify({ cmd, ...data }));
const itemUrl = (item, file) => `${CDN}${item.appid}/${file}`;

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.filter((c) => c != null));
  return el;
}

const scene = new Scene($('#frame'));
let settings;
let boot;
let profile = null;
let existing = [];
let design = blank();
let selected = null;
let zoom = 'fit';
let sizes = false;
let busy = false;
let aborted = false;

function blank() {
  return { steamid: '', background: null, frame: null, avatar: null, mini: null, showcases: [], applied: null };
}

function toast(text, bad = false, action = null) {
  const el = h('div', { class: bad ? 'bad' : '' }, text);
  if (action)
    el.append(h('button', { class: 'ghost', onclick: () => {
      el.remove();
      action.run();
    } }, action.label));
  $('#toasts').append(el);
  setTimeout(() => el.remove(), action ? 8000 : bad ? 7000 : 3000);
}
const fail = (e) => toast(e?.message || String(e), true);

async function copy(text) {
  await navigator.clipboard.writeText(text);
  toast(T('copied'));
}

/** Remembers who is signed in to Steam, on this computer only, and says so while nobody is. */
function signedInAs(steamid) {
  if ((settings.me || '') === steamid) return;
  settings.me = steamid;
  saveSettings();
  drawSignIn();
}
function drawSignIn() {
  $('#signin').hidden = !!settings.me;
}

function saveSettings() {
  api('settings', JSON.stringify(settings)).catch(fail);
}

let warmAt = -Infinity;
/** Opens Steam unseen as soon as there is something to apply, so that Apply finds it ready. */
function warmUp() {
  if (busy || !profile || settings.me !== profile.steamid || performance.now() - warmAt < 270000) return;
  const c = changes();
  if (!c.place && !c.picture && !Object.keys(c.items).length) return;
  warmAt = performance.now();
  send('warm');
}

let saveTimer;
function saveDesign() {
  warmUp();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const plain = { ...design, showcases: design.showcases.map(({ slots, loaded, pieces, ...rest }) => rest) };
    api('design', JSON.stringify(plain)).catch(() => {});
  }, 600);
}

/** Opens the file dialog. */
function pickFile(accept = '.png,.jpg,.jpeg,.gif,.webp,.webm,.mp4', many = false) {
  return new Promise((ok) => {
    const input = $('#picker');
    input.accept = accept;
    input.multiple = many;
    input.value = '';
    input.onchange = () => ok(many ? [...input.files] : input.files[0]);
    input.click();
  });
}
async function storeFile(file) {
  const ext = file.name.split('.').pop().toLowerCase().replace('jpeg', 'jpg');
  if (!/^(png|jpg|gif|webp|webm|mp4)$/.test(ext)) throw new Error(T('bad_file'));
  return api(`media?ext=${ext}`, file);
}

// ---- Tabs and layout ----

function showTab(name) {
  $$('#rail button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  $$('#side section').forEach((s) => s.classList.toggle('on', s.dataset.panel === name));
  if (name === 'background') backgrounds.start();
  if (name === 'avatar') avatars.start();
  if (name === 'artworks') library.start();
  if (name === 'tools') showUploads();
}

function layout() {
  const stage = $('#stage');
  const scale = zoom === 'fit' ? Math.min(1, stage.clientWidth / WIDTH) : 1;
  const frame = $('#frame');
  frame.style.height = `${Math.ceil(stage.clientHeight / scale)}px`;
  frame.style.transform = `scale(${scale}) translateX(-50%)`;
  $$('#zoom button').forEach((b) => b.classList.toggle('on', b.dataset.zoom === zoom));
  $('#sizes').classList.toggle('on', sizes);
  $('#sizes').textContent = T(sizes ? 'sizes_hide' : 'sizes_show');
  scene.setSizes(sizes, scale);
}

function setFull(on) {
  document.body.classList.toggle('full', on);
  $('#unfull').hidden = !on;
  layout();
  redraw();
}

// ---- Profile ----

function drawWho() {
  const p = profile;
  $('#who').textContent = !p ? '' : [p.name,
    p.age > 90 ? `${T('kept')} ${ago(p.age)}` : ''].filter(Boolean).join('  ·  ');
  $('#who').title = p ? p.steamid : '';
}

const ago = (s) => {
  const unit = s < 3600 ? ['minute', 60] : s < 86400 ? ['hour', 3600] : ['day', 86400];
  return new Intl.RelativeTimeFormat(LANG ? 'tr' : 'en').format(-Math.max(1, Math.round(s / unit[1])), unit[0]);
};

/**
 * Loads a profile and returns whether it worked. A copy kept on this computer is used unless `fresh`
 * is set. `remember` keeps the address for the next start. `must` marks a profile that was just
 * changed: if Steam refuses to show it now, it is asked for again a little later.
 */
/** Loads the profile again later. Only one such wait runs at a time, and it never interrupts a job. */
let retryTimer;
function retryLater(steamid, seconds, must) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    if (profile?.steamid !== steamid) return;
    if (busy) return retryLater(steamid, 10, must);
    loadProfile(steamid, { fresh: true, must, quietly: true });
  }, seconds * 1000);
}
/** `must` is how often to try again by itself while Steam refuses. */
let loads = Promise.resolve();
let lastLoad = 0;
function loadProfile(address, options) {
  // One after another: two at once would write into the same preview. Only the newest one waiting counts.
  const run = ++lastLoad;
  const job = loads.then(() => (run === lastLoad ? readProfile(address, options) : false));
  loads = job.catch(() => {});
  return job;
}
async function readProfile(address, { remember = false, fresh = false, must = 0, quietly = false, mini = fresh } = {}) {
  clearTimeout(retryTimer);
  const button = $('#load button');
  button.disabled = true;
  $('#who').textContent = T('loading');
  try {
    const p = await api(`profile?q=${encodeURIComponent(address)}&fresh=${+fresh}`);
    // What was applied is on the profile now. Until Steam shows it, the design here stays in view.
    if (fresh && !p.stale && design.applied && design.steamid === p.steamid) {
      design.showcases = design.showcases.filter((s) => s.kind !== 'existing' && !design.applied.includes(s.id));
      design.existingCount = -1;
      design.applied = null;
      saveDesign();
    }
    existing = await scene.load(p.html, p.showcases?.current.map((s) => s.type));
    delete p.html;
    profile = p;
    if (remember) {
      settings.last_profile = address;
      saveSettings();
    }
    const saved = design.steamid === p.steamid ? design : { ...blank(), steamid: p.steamid };
    // Showcases can change on Steam between sessions, so a saved order is only kept if it still fits.
    const own = saved.showcases.filter((s) => s.kind !== 'existing');
    const kept = saved.showcases.filter((s) => s.kind === 'existing');
    const fits = saved.existingCount === existing.length && kept.every((s) => s.index < existing.length);
    if (!fits || !saved.showcases.length)
      saved.showcases = [...own, ...existing.map((e) => ({ id: `e${e.index}`, kind: 'existing', index: e.index }))];
    saved.existingCount = existing.length;
    design = saved;
    // A change belongs to the showcase it was made for.
    for (const s of design.showcases)
      if (s.edit && (live(s)?.type !== s.edit.type || live(s)?.purchase !== s.edit.purchase)) delete s.edit;
    if (!design.showcases.some((s) => s.id === selected)) selected = null;
    $('#empty').hidden = true;
    $('#refresh').hidden = false;
    $('#frame').classList.add('on');
    drawWho();
    if (p.stale) {
      if (!quietly) toast(T(!p.wait ? 'offline' : must ? 'limited_later' : 'limited'));
      if (must) retryLater(p.steamid, p.wait ? p.wait + 5 : 60, must - 1);
    }
    if (p.privacy !== 'public') toast(T('private_profile'), true);
    await refreshAll();
    // Only for the small card, so nothing waits for it.
    api(`mini?id=${p.steamid}&fresh=${+(mini && !p.stale)}`).then((v) => {
      p.mini = v;
      if (profile === p) drawMini();
    }, () => {});
    artworks.profileLoaded();
    workshop.profileLoaded();
    return true;
  } catch (e) {
    drawWho();
    fail(e);
    return false;
  } finally {
    button.disabled = false;
  }
}

/** Reads the profile from Steam again and keeps the design. */
async function refreshProfile() {
  if (busy || !profile || $('#refresh').disabled) return;
  $('#refresh').disabled = true;
  const ok = await loadProfile(profile.steamid, { fresh: true });
  if (ok && !profile.stale) toast(T('refreshed'));
  // Steam only allows a few of these in a short time.
  setTimeout(() => { $('#refresh').disabled = false; }, 5000);
}

/** Throws the design away and shows the profile as it is on Steam. */
async function resetDesign() {
  if (busy || !profile) return;
  const before = design;
  const { steamid } = profile;
  design = { ...blank(), steamid };
  if (!(await loadProfile(steamid))) {
    design = before;
    return;
  }
  saveDesign();
  backgrounds.mark();
  avatars.mark();
  toast(T('reset_done'), false, { label: T('undo'), run: async () => {
    if (busy || profile?.steamid !== steamid) return;
    design = before;
    await loadProfile(steamid);
    saveDesign();
    backgrounds.mark();
    avatars.mark();
  } });
}

async function refreshAll() {
  if (!profile) return;
  applyAvatar();
  drawPicked();
  await applyBackground();
  await Promise.all(design.showcases.filter((s) => s.media).map(async (s) => {
    s.loaded = await loadMedia(s.media).catch(() => null);
  }));
  await Promise.all(design.showcases.filter((s) => s.parts).map(async (s) => {
    s.pieces = await Promise.all(s.parts.map((url) => (url ? loadMedia(url).catch(() => null) : null)));
  }));
  drawList();
  redraw();
}

let redrawQueued = false;
function redraw() {
  if (redrawQueued || !profile) return;
  redrawQueued = true;
  requestAnimationFrame(() => {
    redrawQueued = false;
    scene.render(design.showcases, document.body.classList.contains('full') ? null : selected);
  });
}

async function applyBackground() {
  const b = design.background;
  const url = b === 'none' ? null : b?.url || scene.liveBackground;
  try {
    await scene.setBackground(url, b?.tiled);
  } catch (e) {
    fail(e);
  }
  redraw();
}

function applyAvatar() {
  const frame = design.frame === 'none' ? 'none' : design.frame?.url;
  // The preview's own addresses start at Steam, so a local file needs its full one.
  const own = design.avatar?.url && new URL(design.avatar.url, location.href).href;
  scene.setAvatar(frame, own);
  redraw(); // Workshop showcases show the picture too.
  drawMini();
}

const points = (cost) => Number(cost).toLocaleString(LANG ? 'tr' : 'en');

/** The bar under a grid: what is chosen, what it costs and a way to get it. */
function drawPicked() {
  for (const [box, item] of [['#bg-picked', design.background], ['#av-picked', design[avatarKind]]]) {
    const el = $(box);
    el.hidden = !item?.defid;
    if (el.hidden) continue;
    el.replaceChildren(
      h('div', {}, h('b', {}, item.name), item.cost ? h('small', {}, `${points(item.cost)} ${T('points')}`) : null),
      h('button', { class: 'accent', onclick: () => send('shop', { defid: item.defid }) }, T('get_shop')));
  }
}

// ---- Item browser, used for backgrounds and avatar items ----

class Browser {
  constructor(grid, search, onpick, isOn) {
    Object.assign(this, { grid, search, onpick, isOn, cls: 3, filter: 0, cursor: '', run: 0, started: false });
    let timer;
    search.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => this.reload(), 350);
    });
    this.more = h('div', { class: 'more', onclick: () => this.failed && this.retry() });
    new IntersectionObserver((e) => e[0].isIntersecting && this.next(), { rootMargin: '500px' }).observe(this.more);
  }
  start() {
    if (!this.started) this.reload();
    else if (this.failed) this.retry();
  }
  retry() {
    this.failed = false;
    this.next();
  }
  reload() {
    this.started = true;
    this.run++;
    this.cursor = '';
    this.done = false;
    this.loading = false;
    this.failed = false;
    this.grid.classList.toggle('small', this.cls === 14 || this.cls === 15);
    this.grid.replaceChildren(this.more);
    this.next();
  }
  async next() {
    if (this.loading || this.done || this.failed || !this.started) return;
    this.loading = true;
    const run = this.run;
    this.more.textContent = T('loading');
    try {
      const query = new URLSearchParams({ class: this.cls, filter: this.filter, search: this.search.value.trim(), cursor: this.cursor });
      const { response = {} } = await api('items?' + query);
      if (run !== this.run) return;
      const list = response.definitions || [];
      this.done = !list.length || !response.next_cursor || response.next_cursor === this.cursor;
      this.cursor = response.next_cursor || '';
      this.more.before(...list.filter((d) => d.community_item_data?.item_image_large).map((d) => this.card(d)));
      this.more.textContent = this.done ? (this.grid.children.length > 1 ? '' : T('nothing')) : '';
    } catch (e) {
      if (run !== this.run) return;
      this.failed = true;
      this.more.textContent = `${e.message} ${T('retry')}`;
    } finally {
      if (run === this.run) this.loading = false;
    }
    // Re-arm the observer in case the new cards did not push the marker off screen.
    // Not while the tab is hidden: everything measures 0 there, and the whole catalogue would load.
    if (!this.done && !this.failed && run === this.run && this.grid.offsetParent && this.more.getBoundingClientRect().top < innerHeight + 500) this.next();
  }
  card(d) {
    const data = d.community_item_data;
    const movie = data.item_movie_webm || data.item_movie_mp4;
    const small = this.cls === 15 && data.item_image_small ? data.item_image_small : data.item_image_large;
    const item = {
      appid: d.appid,
      type: d.community_item_type,
      defid: d.defid,
      image: data.item_image_large,
      name: data.item_title || data.item_name,
      url: itemUrl(d, movie || (this.cls === 15 && data.item_image_small) || data.item_image_large),
      tiled: !!data.tiled,
      cost: Number(d.point_cost) || 0,
    };
    const img = h('img', { loading: 'lazy', decoding: 'async', alt: '', src: itemUrl(d, small) });
    const card = h('button', { class: 'item', title: item.name, onclick: () => {
      if (!profile) return toast(T('no_profile'), true);
      this.onpick(item);
      this.mark();
    } }, img, h('span', {}, item.name),
      item.cost ? h('em', {}, points(item.cost)) : null, movie ? h('i', {}, '▶') : null);
    card.item = item;
    if (movie) {
      card.onmouseenter = () => {
        const v = h('video', { muted: true, loop: true, autoplay: true, src: item.url });
        v.oncanplay = () => card.matches(':hover') && card.video === v && !v.isConnected && img.replaceWith(v);
        stopVideo(card.video);
        card.video = v;
      };
      card.onmouseleave = () => {
        if (card.video?.isConnected) card.video.replaceWith(img);
        stopVideo(card.video);
        card.video = null;
      };
    }
    card.classList.toggle('on', this.isOn(item));
    return card;
  }
  mark() {
    for (const c of $$('.item', this.grid)) c.classList.toggle('on', this.isOn(c.item));
    drawPicked();
  }
}

const backgrounds = new Browser($('#bg-grid'), $('#bg-search'), (item) => {
  design.background = item;
  saveDesign();
  applyBackground();
}, (item) => design.background?.defid === item.defid);

const AVATAR_KINDS = { frame: 14, avatar: 15, mini: 13 };
let avatarKind = 'frame';
const avatars = new Browser($('#av-grid'), $('#av-search'), (item) => {
  design[avatarKind] = item;
  saveDesign();
  applyAvatar();
}, (item) => design[avatarKind]?.defid === item.defid);
avatars.cls = 14;

function chips(box, entries, current, onpick) {
  box.replaceChildren(...entries.map(([value, key]) =>
    h('button', { class: value === current ? 'on' : '', onclick: () => onpick(value) }, T(key))
  ));
}
function drawFilters() {
  $('#av-file').hidden = $('#av-hint').hidden = avatarKind !== 'avatar';
  chips($('#bg-filter'), [[0, 'f_all'], [1, 'f_anim'], [2, 'f_still'], [4, 'f_tiled']], backgrounds.filter, (v) => {
    backgrounds.filter = v;
    drawFilters();
    backgrounds.reload();
  });
  $('#aw-upload').hidden = library !== artworks;
  $('#aw-hint').textContent = library.T('hint');
  chips($('#aw-kind'), [[artworks, 'aw_title'], [workshop, 'ws_title']], library, showLibrary);
  chips($('#av-kind'), [['frame', 'k_frame'], ['avatar', 'k_avatar'], ['mini', 'k_mini']], avatarKind, (v) => {
    avatarKind = v;
    avatars.cls = AVATAR_KINDS[v];
    drawFilters();
    drawPicked();
    avatars.reload();
  });
}

let miniBack = null;
function drawMini() {
  const box = $('#mini');
  if (!profile) return box.replaceChildren();
  const mini = profile.mini || {};
  const live = mini.profile_background || {};
  const url = design.mini?.url || live['video/webm'] || live['video/mp4'];
  const frame = design.frame === 'none' ? null : design.frame?.url || mini.avatar_frame;
  const avatar = design.avatar?.url || mini.avatar_url || profile.avatar;
  // Kept while it stays the same. Accounts without an animated mini profile have no address here.
  if (!miniBack || miniBack.url !== url) {
    stopVideo(miniBack?.el);
    miniBack = { url, el: !url ? null : isVideo(url) ? h('video', { src: url, muted: true, loop: true, autoplay: true }) : h('img', { src: url, alt: '' }) };
  }
  const back = miniBack.el;
  box.replaceChildren(h('div', { class: 'mini' }, back,
    h('div', {}, h('figure', {}, h('img', { src: avatar, alt: '' }), frame ? h('img', { src: frame, alt: '' }) : null), profile.name)));
}

// ---- Showcases ----

/** `instead` is a showcase of the profile whose place the new one takes. */
function addShowcase(kind, instead = null) {
  if (!profile) return toast(T('no_profile'), true);
  const sc = { id: 'n' + Date.now().toString(36), kind, source: 'bg', h: 800, ext: 'mirror', zoom: 1, ox: 0.5, oy: 0, hidden: true, title: '', text: '' };
  // New ones go above the profile's current showcases, after others added here.
  const at = design.showcases.findIndex((s) => s.kind === 'existing');
  if (instead) design.showcases.splice(design.showcases.indexOf(instead), 1, sc);
  else design.showcases.splice(at < 0 ? design.showcases.length : at, 0, sc);
  if (instead && kind === 'workshop') sc.count = Math.max(5, Math.ceil((live(instead)?.files.length || 5) / 5) * 5);
  selected = sc.id;
  if (!scene.background && kind !== 'infobox') sc.source = 'file';
  scene.render(design.showcases, selected);
  if (sc.source === 'bg' && kind !== 'infobox') resetSize(sc);
  changed(true);
  scene.scrollTo(sc.id);
}

/** Puts a showcase back to the size and position it had when its picture was chosen. */
function resetSize(sc) {
  Object.assign(sc, { zoom: 1, ox: 0.5, oy: 0 });
  if (!sc.slots) return;
  if (sc.source === 'bg') {
    const end = scene.toBackgroundEnd(sc);
    sc.h = end > 200 ? Math.min(12000, end) : 800;
  } else if (scene.source(sc)) {
    sc.h = Math.min(12000, Math.max(50, Math.round(scene.fileHeight(sc))));
  }
}

function changed(list) {
  saveDesign();
  if (list) drawList();
  redraw();
}

const kindOf = (type) => Object.keys(KINDS).find((k) => KINDS[k].steam === type);
const isEmpty = (sc) => sc.kind === 'existing' && !!existing[sc.index]?.hidden;
const label = (sc) => isEmpty(sc) ? T(kindOf(existing[sc.index].type) || 'showcase') : (sc.kind === 'existing' ? existing[sc.index]?.label.replace(/[\u00AD\u2063\u3164\s]+/g, ' ').trim() || T('infobox') : T(sc.kind));

function drawList() {
  let dragged = null;
  $('#sc-sizes').hidden = !design.showcases.some((s) => s.kind !== 'existing' && s.kind !== 'infobox');
  $('#sc-list').replaceChildren(...design.showcases.map((sc) => {
    const own = sc.kind !== 'existing';
    const open = sc.id === selected;
    const li = h('li', { class: open ? 'on' : '', draggable: true });
    li.append(h('div', { class: 'bar', onclick: () => {
      selected = open ? null : sc.id;
      drawList();
      redraw();
      if (selected) scene.scrollTo(sc.id);
    } }, h('b', {}, label(sc)), own ? null : h('small', { class: sc.edit ? 'new' : '' }, T(sc.edit ? 'ex_edited' : isEmpty(sc) ? 'is_empty' : 'on_profile')),
      h('button', { title: T('remove'), 'aria-label': T('remove'), onclick: (e) => {
        e.stopPropagation();
        design.showcases = design.showcases.filter((s) => s !== sc);
        changed(true);
      } }, '✕')));
    if (open) li.append(own ? editor(sc) : existingEditor(sc));
    li.ondragstart = (e) => {
      if (e.target !== li || document.activeElement?.closest('.body')) return e.preventDefault();
      dragged = sc;
      e.dataTransfer.setData('text/plain', sc.id);
      e.dataTransfer.effectAllowed = 'move';
    };
    li.ondragover = (e) => {
      if (!dragged) return;
      e.preventDefault();
      li.classList.add('over');
    };
    li.ondragleave = () => li.classList.remove('over');
    li.ondrop = (e) => {
      if (!dragged) return;
      e.preventDefault();
      li.classList.remove('over');
      if (dragged === sc) return;
      design.showcases = design.showcases.filter((s) => s !== dragged);
      design.showcases.splice(design.showcases.indexOf(sc), 0, dragged);
      dragged = null;
      changed(true);
    };
    return li;
  }));
}

const mb = (n) => (n < 1e5 ? `${Math.max(1, Math.round(n / 1e3))} KB`
  : `${(n / 1e6).toLocaleString(LANG ? 'tr' : 'en', { maximumFractionDigits: 2 })} MB`);
/** Sizes next to Steam's limit, red when one is over it. */
const sizeLine = (key, list, limit) =>
  h('p', { class: list.some((n) => n > limit) ? 'size over' : 'size' }, `${T(key)}: ${list.map(mb).join(' + ')} / ${mb(limit)}`);

// ---- Showcases that are already on the profile ----

const GAMES = [2, 6]; // Game Collector and Favorite Game
/** What Steam says about one of them now. */
const live = (sc) => profile?.showcases?.current[sc.index];
const pictures = new Map(); // By artwork id, or "app " and the game's id. Empty while on its way.
const pictureKey = (item) => (item.id !== '0' ? item.id : item.appid !== '0' ? `app ${item.appid}` : '');

/** Its places as they will be: what is on the profile, with the changes made here. */
const placesOf = (sc) => (live(sc)?.slots || []).map((s) => ({ slot: s.slot, appid: s.appid, id: s.id, ...sc.edit?.items[s.slot] })).sort((a, b) => a.slot - b.slot);

function editExisting(sc, change, list = true) {
  const now = live(sc);
  const filled = now.slots.filter((s) => pictureKey(s)).map((s) => s.slot).sort((a, b) => a - b);
  sc.edit = { type: now.type, purchase: now.purchase, filled, items: {}, ...sc.edit, ...change };
  const same = Object.entries(sc.edit.items).every(([slot, i]) => {
    const old = now.slots.find((s) => s.slot === +slot);
    return old && pictureKey(old) === pictureKey(i);
  });
  const [first = {}] = now.slots;
  if (same && (sc.edit.title ?? first.title) === first.title && (sc.edit.text ?? first.text) === first.text) delete sc.edit;
  changed(list);
}

/** Puts something into one place. If it is in another one already, the two change places. */
function putInto(sc, slot, item) {
  const places = placesOf(sc);
  const old = places.find((p) => p.slot === slot);
  const twin = pictureKey(item) && places.find((p) => p.slot !== slot && pictureKey(p) === pictureKey(item));
  const items = { ...sc.edit?.items, [slot]: item };
  if (twin && (pictureKey(old) || !GAMES.includes(live(sc).type)))
    items[twin.slot] = { appid: old.appid, id: old.id, image: old.image || pictures.get(pictureKey(old)) || '', name: old.name || '' };
  editExisting(sc, { items });
}

/** Gets the pictures of what is in a showcase, then draws the list again. */
async function loadPictures(places) {
  const missing = [...new Set(places.map(pictureKey))].filter((k) => k && !pictures.has(k));
  if (!missing.length) return;
  for (const k of missing) pictures.set(k, '');
  const apps = missing.filter((k) => k.startsWith('app ')).map((k) => k.slice(4));
  const files = missing.filter((k) => !k.startsWith('app '));
  try {
    if (files.length) for (const d of (await artworks.details(files)).values()) pictures.set(d.id, d.image);
    if (apps.length) for (const a of await api('apps', JSON.stringify(apps))) pictures.set(`app ${a.appid}`, a.image);
    drawList();
  } catch {
    for (const k of missing) pictures.delete(k); // Asked again when it is opened the next time.
  }
}

function existingEditor(sc) {
  const box = h('div', { class: 'body' });
  const now = live(sc);
  const onSteam = () => h('div', { class: 'row' }, h('button', { class: 'do-load', onclick: () => send('open', { url: 'https://steamcommunity.com/my/edit/showcases' }) }, T('ex_steam')));
  if (!now?.slots) {
    box.append(h('p', { class: 'hint' }, T('ex_private')), onSteam());
    return box;
  }
  const kind = kindOf(now.type);
  const games = GAMES.includes(now.type);
  if (kind === 'infobox') {
    const [first = { title: '', text: '' }] = now.slots;
    const title = h('input', { value: sc.edit?.title ?? first.title, oninput: () => editExisting(sc, { title: title.value }, false) });
    const text = h('textarea', { rows: 7, value: sc.edit?.text ?? first.text, oninput: () => editExisting(sc, { text: text.value }, false) });
    box.append(h('label', {}, h('span', {}, T('title')), title), h('label', {}, h('span', {}, T('text')), text), h('p', { class: 'hint' }, T('infobox_hint')));
  } else if (kind || games) {
    const places = placesOf(sc);
    const pick = games ? pickGame : pickUpload;
    box.append(
      h('div', { class: games ? 'pieces games' : 'pieces' }, ...places.map((p, i) => {
        const src = p.image || pictures.get(pictureKey(p));
        return h('button', { title: p.name || T('ex_change'), 'aria-label': `${T('ex_change')} ${i + 1}`, onclick: () => busy || pick(sc, p).catch(quiet) },
          src ? h('img', { src, alt: '' }) : null, h('b', {}, i + 1));
      })),
      h('p', { class: 'hint' }, T(games ? 'ex_games_hint' : 'ex_hint')));
    if (kind) box.append(h('div', { class: 'row' }, h('button', { class: 'do-add', onclick: () => addShowcase(kind, sc) }, T('ex_new'))));
    loadPictures(places);
  } else {
    box.append(h('p', { class: 'hint' }, T('ex_other')), onSteam());
  }
  if (sc.edit) box.append(h('div', { class: 'row' }, h('button', { class: 'do-undo', onclick: () => {
    delete sc.edit;
    changed(true);
  } }, T('ex_undo'))));
  return box;
}

/** Chooses one of the uploads for a place. */
async function pickUpload(sc, place) {
  const lib = kindOf(live(sc).type) === 'workshop' ? workshop : artworks;
  if (!lib.items) {
    modal(T('ex_pick'), [h('p', {}, T('loading'))], [[T('cancel'), closeModal]]);
    await lib.load();
    if (!$('#modal').open) return; // Closed meanwhile.
    if (!lib.items) {
      closeModal();
      return toast(T('aw_limited'), true);
    }
  }
  const items = lib.items.filter((i) => !lib.publicIds || lib.publicIds.has(i.id)); // Nobody else would see a hidden one.
  const choose = (item) => {
    closeModal();
    if (item.image) pictures.set(item.id, item.image);
    putInto(sc, place.slot, item);
  };
  modal(T('ex_pick'), [items.length
    ? h('div', { class: 'grid small pick' }, ...items.map((i) => h('button', { class: i.id === place.id ? 'item on' : 'item', title: i.title || i.id, onclick: () => choose({ appid: String(i.appid || 767), id: i.id, image: i.image, name: i.title || '' }) },
      h('img', { src: i.image, alt: '', loading: 'lazy' }))))
    : h('p', {}, lib.T('none'))], [
    ...(lib.missing() ? [[T('ws_read'), () => {
      closeModal();
      lib.readAll().then(() => pickUpload(sc, place)).catch(quiet);
    }, 'do-load']] : []),
    ...(place.id !== '0' ? [[T('ex_clear'), () => choose({ appid: '0', id: '0', image: '', name: '' }), 'danger']] : []),
    [T('cancel'), closeModal],
  ]);
}

/** Chooses one of the account's games for a place. The list is read once and kept on this computer. */
async function pickGame(sc, place, again = false) {
  const { steamid } = profile;
  const key = `games ${steamid}`;
  let list = null;
  try {
    list = again ? null : JSON.parse(localStorage.getItem(key));
  } catch {}
  if (!list?.length) {
    list = await steamJob(T('ex_game'), 'games', { steamid });
    try {
      localStorage.setItem(key, JSON.stringify(list));
    } catch {}
  }
  if (!list.length) return toast(T('ex_no_games'), true);
  const search = h('input', { class: 'wide', type: 'search', placeholder: T('ex_search') });
  const grid = h('div', { class: 'grid pick games' });
  let run = 0;
  const show = async () => {
    const mine = ++run;
    const word = search.value.trim().toLowerCase();
    const found = list.filter((g) => g.name.toLowerCase().includes(word)).slice(0, 40);
    const rows = found.map((g) => {
      const img = h('img', { alt: '' });
      return { g, img, el: h('button', { class: g.appid === place.appid ? 'item on' : 'item', title: g.name, onclick: () => {
        closeModal();
        putInto(sc, place.slot, { appid: g.appid, id: '0', image: pictures.get(`app ${g.appid}`) || '', name: g.name });
      } }, img, h('span', {}, g.name)) };
    });
    grid.replaceChildren(...rows.map((r) => r.el));
    const missing = found.filter((g) => !pictures.get(`app ${g.appid}`)).map((g) => g.appid);
    if (missing.length) {
      await new Promise((r) => setTimeout(r, 250)); // While still typing, only the last word counts.
      if (mine !== run) return;
      for (const a of await api('apps', JSON.stringify(missing)).catch(() => [])) pictures.set(`app ${a.appid}`, a.image);
    }
    if (mine !== run) return;
    for (const { g, img } of rows) {
      const src = pictures.get(`app ${g.appid}`);
      if (src) img.src = src;
    }
  };
  search.oninput = show;
  modal(T('ex_game'), [search, grid], [
    [T('ex_reload'), () => {
      closeModal();
      pickGame(sc, place, true).catch(quiet);
    }, 'do-load'],
    [T('cancel'), closeModal],
  ]);
  show();
}

/** Controls of one showcase. */
function editor(sc) {
  const box = h('div', { class: 'body' });
  const field = (key, control) => h('label', {}, h('span', {}, T(key)), control);
  // A tick for the invisible title; the text box only appears when it is off.
  const titleField = () => {
    const input = h('input', { value: sc.title, oninput: () => {
      sc.title = input.value;
      changed();
    } });
    const text = field('title', input);
    text.hidden = isHidden(sc);
    const tick = h('input', { type: 'checkbox', checked: isHidden(sc), onchange: () => {
      sc.hidden = tick.checked;
      text.hidden = sc.hidden;
      if (!sc.hidden) input.focus();
      changed();
    } });
    return h('div', {}, h('label', { class: 'check' }, tick, h('span', {}, T('hide_title'))), text);
  };

  if (sc.kind === 'infobox') {
    const text = h('textarea', { rows: 7, value: sc.text, oninput: () => {
      sc.text = text.value;
      changed();
    } });
    box.append(titleField(), field('text', text), h('p', { class: 'hint' }, T('infobox_hint')));
    return box;
  }

  const setMedia = async (file) => {
    if (!file) return;
    try {
      const url = await storeFile(file);
      const loaded = await loadMedia(url);
      Object.assign(sc, { source: 'file', media: url, loaded });
      scene.render(design.showcases, selected);
      resetSize(sc);
      changed(true);
    } catch (e) {
      fail(e);
    }
  };

  /** Puts files into the pieces: into slot `at`, or by name into the empty ones, or into all. */
  const setPieces = async (files, at) => {
    if (!files?.length) return;
    try {
      const pieces = piecesOf(sc);
      const parts = pieces.map((_, i) => sc.parts?.[i] || null);
      const all = [...parts.keys()];
      const empty = all.filter((i) => !pieces[i]);
      const slots = at !== undefined ? [at] : files.length <= empty.length ? empty : all;
      const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })).slice(0, slots.length);
      await Promise.all(sorted.map(async (file, i) => {
        const url = await storeFile(file);
        pieces[slots[i]] = await loadMedia(url);
        parts[slots[i]] = url;
      }));
      Object.assign(sc, { source: 'parts', parts, pieces });
      scene.render(design.showcases, selected);
      resetSize(sc);
      changed(true);
    } catch (e) {
      fail(e);
    }
  };

  if (sc.kind === 'workshop') {
    const count = h('div', { class: 'chips' });
    const level = workshopLevel();
    chips(count, [[5, 'ws_5'], [10, 'ws_10'], ...(level >= 3 || sc.count === 15 ? [[15, 'ws_15']] : [])], sc.count || 5, (v) => {
      sc.count = v;
      scene.render(design.showcases, selected);
      resetSize(sc); // The picture now spreads over another number of rows.
      changed(true);
    });
    box.append(count);
    if (sc.count > 5 && level * 5 < sc.count) box.append(h('p', { class: level ? 'warn' : 'hint' }, T('ws_level')));
  }
  const source = h('div', { class: 'chips' });
  chips(source, [['bg', 'from_bg'], ['file', 'from_file'], ...(sc.kind === 'workshop' ? [['parts', 'from_parts']] : [])], sc.source, async (v) => {
    if (v === 'file' && !sc.media) return setMedia(await pickFile());
    sc.source = v;
    changed(true);
  });
  box.append(source);
  if (sc.source === 'bg' && !scene.background) box.append(h('p', { class: 'warn' }, T('no_bg')));
  if (sc.source === 'file') {
    box.append(h('div', { class: 'row' }, h('button', { class: 'do-add', onclick: async () => setMedia(await pickFile()) }, T('pick_file'))));
    if (!sc.loaded) return box;
    const { limit } = KINDS[sc.kind];
    const { size } = sc.loaded.blob;
    box.append(sizeLine('file_size', [size], limit));
    if (size > limit) box.append(h('p', { class: 'hint' }, T('file_fit')));
  }
  if (sc.source === 'parts') {
    const { limit } = KINDS[sc.kind];
    const pieces = piecesOf(sc);
    box.append(
      h('div', { class: 'pieces' }, ...pieces.map((m, i) =>
        h('button', { title: T('piece_pick'), 'aria-label': `${T('piece_pick')} ${i + 1}`, onclick: async () => setPieces([await pickFile()].filter(Boolean), i) },
          m ? h(m.video ? 'video' : 'img', { src: m.src, muted: true, alt: '' }) : null, h('b', {}, i + 1)))),
      h('div', { class: 'row' }, h('button', { class: 'do-add', onclick: async () => setPieces(await pickFile(undefined, true)) }, T('parts_pick'))),
      h('p', { class: 'hint' }, T('parts_hint')));
    const sizes = pieces.filter(Boolean).map((m) => m.blob.size);
    if (!sizes.length) return box;
    box.append(sizeLine('file_size', sizes, limit));
    if (sizes.some((n) => n > limit)) box.append(h('p', { class: 'hint' }, T('file_fit')));
  }
  const files = builds.get(buildKey(scene, sc, settings.rate));
  if (files) box.append(sizeLine('out_size', files.map((f) => f.size), KINDS[sc.kind].limit));

  // Height
  const range = h('input', { type: 'range', min: 100, max: 3000, step: 1, value: Math.min(sc.h, 3000) });
  const number = h('input', { type: 'number', min: 50, max: 12000, value: sc.h });
  const tall = h('p', { class: 'warn' }, T('too_tall_anim'));
  const checkTall = () => {
    tall.hidden = !(scene.source(sc)?.animated && sc.anim !== false && sc.h > MAX_ANIMATED);
  };
  const setHeight = (v) => {
    sc.h = Math.min(12000, Math.max(50, Math.round(v) || 50));
    range.value = sc.h;
    if (document.activeElement !== number) number.value = sc.h;
    checkTall();
    changed();
  };
  range.oninput = () => setHeight(+range.value);
  number.oninput = () => setHeight(+number.value);
  const preset = (key, value) => h('button', { class: 'ghost', onclick: () => setHeight(value()) }, T(key));
  box.append(
    h('label', {}, h('span', {}, T('height')), h('div', { class: 'num' }, range, number)),
    h('div', { class: 'row' },
      sc.source === 'bg' ? preset('h_bg', () => scene.toBackgroundEnd(sc)) : preset('h_file', () => scene.fileHeight(sc)),
      preset('h_long', () => 2000),
      preset('h_infinite', () => 10000)),
    h('div', { class: 'row' }, h('button', { class: 'do-undo', onclick: () => {
      resetSize(sc);
      changed(true);
    } }, T('size_reset'))),
    tall
  );
  checkTall();

  const ends = h('div', { class: 'chips' });
  const drawEnds = () => chips(ends, [['mirror', 'x_mirror'], ['repeat', 'x_repeat'], ['fade', 'x_fade'], ['black', 'x_black']], sc.ext, (v) => {
    sc.ext = v;
    drawEnds();
    changed();
  });
  drawEnds();
  box.append(h('label', {}, h('span', {}, T('past_end'))), ends);

  if (sc.source === 'file') {
    const slider = (key, prop, min, max) => field(key, h('input', { type: 'range', min, max, step: 0.01, value: sc[prop], oninput: (e) => {
      sc[prop] = +e.target.value;
      changed();
    } }));
    box.append(slider('zoom', 'zoom', 1, 4), slider('pos_x', 'ox', 0, 1), slider('pos_y', 'oy', 0, 1));
  }

  const check = (key, on, set) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: on, onchange: (e) => {
    set(e.target.checked);
    checkTall();
    changed();
  } }), h('span', {}, T(key)));
  if (scene.source(sc)?.animated) box.append(check('animate', sc.anim !== false, (v) => { sc.anim = v; }));
  if (sc.source === 'file' && sc.kind === 'featured' && /\.(png|jpg|gif)$/.test(sc.media))
    box.append(check('raw', !!sc.raw, (v) => { sc.raw = v; }));
  if (sc.kind !== 'workshop') box.append(titleField());
  const more = sc.kind === 'artwork' ? scene.moreArtworks(design.showcases) : 0;
  if (more)
    box.append(h('p', { class: 'hint' }, h('b', {}, `+ ${more}`), ` ${T('more_box')} `,
      h('a', { onclick: () => {
        showLibrary(artworks);
        showTab('artworks');
      } }, T('my_artwork'))));
  return box;
}

// ---- My artwork and my Workshop ----

const artworks = {
  owner: '', // SteamID the list belongs to
  items: null,
  publicIds: null, // Known only after a signed-in list, which also holds hidden artwork.
  selected: new Set(),
  run: 0,
  loading: '', // SteamID whose list is on its way
  recent: new Map(), // Uploaded since the app started, by id. Steam's own list may show them late.

  kind: 'artworks',
  /** Texts that name the thing itself. */
  T: (key) => T(`aw_${key}`),
  isOpen() {
    return library === this && $('[data-panel=artworks]').classList.contains('on');
  },
  shown: () => new Set((profile?.showcases?.current || []).flatMap((c) => c.files)),

  profileLoaded() {
    if (this.owner !== profile.steamid) {
      this.items = this.publicIds = null;
      this.selected.clear();
    }
    if (this.isOpen()) this.start();
  },
  start() {
    if (!profile) return this.draw(T('empty_title'));
    if (this.items) return this.draw();
    if (this.loading === profile.steamid) return this.draw(T('loading'));
    this.load();
  },
  pages: (getPage) => readAllWalls(getPage),
  /** The public list needs no sign-in. */
  readPublic(steamid) {
    return this.pages(async (page) => {
      const res = await fetch(`/api/${this.kind}?id=${steamid}&p=${page}`);
      const text = await res.text();
      if (!res.ok) throw new Error(text);
      return text;
    });
  },
  async load() {
    const run = ++this.run;
    const { steamid } = profile;
    this.loading = steamid;
    if (!this.items) this.draw(T('loading'));
    try {
      const items = await this.readPublic(steamid);
      if (run === this.run) {
        this.set(steamid, items);
        this.addMissing(steamid);
      }
    } catch (e) {
      if (run !== this.run) return;
      // A list that is already there is better than an error in its place.
      if (this.items) this.draw();
      else this.draw(/rate limit/i.test(e.message) ? T('aw_limited') : e.message);
      if (/rate limit|not be reached/i.test(e.message))
        setTimeout(() => run === this.run && profile?.steamid === steamid && this.isOpen() && this.load(), 65000);
    } finally {
      if (this.loading === steamid) this.loading = '';
    }
  },
  set(steamid, items, publicIds = null) {
    this.run++; // A slower, older answer must not replace this one.
    Object.assign(this, { owner: steamid, items, publicIds });
    const ids = new Set(items.map((i) => i.id));
    for (const id of this.selected) if (!ids.has(id)) this.selected.delete(id);
    this.draw();
  },
  /** Reads the full list, hidden artwork included, in the signed-in Steam window. */
  async readAll() {
    const { steamid } = profile;
    const { items } = await steamJob(this.T('title'), 'manage', { batch: { steamid, kind: this.kind, total: scene.workshop || 0 } });
    const open = await this.details(items.map((i) => i.id)).catch(() => null);
    if (profile?.steamid === steamid)
      this.set(steamid, items, open && new Set([...open].filter(([, d]) => d.public).map(([id]) => id)));
  },
  /** Puts new uploads on the list at once, without reading it from Steam again. */
  added(steamid, ids, long = true) {
    for (const id of ids) this.recent.set(id, { steamid, long });
    return this.addMissing(steamid);
  },
  async addMissing(steamid) {
    const mine = () => this.owner === steamid && this.items;
    if (!mine()) return; // Added once the list is read.
    const have = new Set(this.items.map((i) => i.id));
    let ids = [...this.recent].filter(([id, r]) => r.steamid === steamid && !have.has(id)).map(([id]) => id);
    if (!ids.length) return;
    const appid = this === workshop ? PIECE_APP : '767';
    const rows = ids.map((id) => ({ id, appid, long: this.recent.get(id).long, image: '', title: '', app: '' }));
    this.set(steamid, [...rows.reverse(), ...this.items], this.publicIds);
    // Steam needs a moment until it hands out the pictures. Hidden ones never get one here.
    for (const wait of [0, 3000, 8000, 20000]) {
      await new Promise((r) => setTimeout(r, wait));
      const known = await this.details(ids).catch(() => new Map());
      if (!mine()) return;
      const news = new Map([...known].filter(([, d]) => d.image));
      if (news.size) {
        const items = this.items.map((i) => (news.has(i.id) ? { ...i, image: news.get(i.id).image, title: news.get(i.id).title } : i));
        this.set(steamid, items, this.publicIds && new Set([...this.publicIds, ...[...news.values()].filter((d) => d.public).map((d) => d.id)]));
      }
      ids = ids.filter((id) => !news.has(id));
      if (!ids.length) return;
    }
  },
  /** Deletes or hides the chosen ones. */
  change(action, ids) {
    const apps = Object.fromEntries(this.items.filter((i) => ids.includes(i.id)).map((i) => [i.id, String(i.appid || 767)]));
    return steamJob(action === 'delete' ? T('del') : this.T('title'), 'manage', { batch: { steamid: profile.steamid, kind: this.kind, action, ids, apps, hidden: ids.filter((id) => !this.publicIds?.has(id)) } });
  },
  /** What Steam shows everybody about these, by id. Not part of its request limit. */
  details: async (ids) => new Map((await api('details', JSON.stringify(ids))).map((d) => [d.id, d])),

  draw(message) {
    if (library !== this) return; // The other list is on screen.
    const items = message ? [] : this.items || [];
    const shown = this.shown();
    const pick = (list) => () => {
      this.selected = new Set(list.map((i) => i.id));
      this.draw();
    };
    $('#aw-select').replaceChildren(...(items.length ? [
      h('button', { onclick: pick(items) }, T('aw_all')),
      shown.size ? h('button', { onclick: pick(items.filter((i) => !shown.has(i.id) && !this.game(i))) }, T('aw_unused')) : '',
      this.selected.size ? h('button', { onclick: pick([]) }, T('aw_clear')) : '',
    ] : []));
    $('#aw-grid').replaceChildren(...items.map((i) => this.card(i, shown)));
    if (!items.length) $('#aw-grid').append(h('div', { class: 'more' }, message || (this.missing() ? '' : this.T('none'))));
    if (!message && this.missing())
      $('#aw-grid').append(h('div', { class: 'more' }, `${this.missing()} ${T('ws_missing')} `, h('a', { onclick: () => busy || this.readAll().catch(quiet) }, T('ws_read'))));
    this.drawPicked();
  },
  missing: () => 0,
  /** The game a Workshop item was made for. Pieces made for a profile have none. */
  game: () => '',
  card(item, shown) {
    // Steam's small version of a very tall image is unreadable, so those load at their own width.
    const src = item.image && `${item.image}?imw=268${item.long ? '' : '&imh=268&ima=fit&impolicy=Letterbox'}`;
    const hidden = this.publicIds && !this.publicIds.has(item.id);
    const title = item.title.replace(/[\u00AD\u2063\u3164\s]+/g, ' ').trim();
    return h('button', { class: this.selected.has(item.id) ? 'item on' : 'item', title: title || item.id, onclick: (e) => {
      if (e.target.closest('.go')) return send('open', { url: `https://steamcommunity.com/sharedfiles/filedetails/?id=${item.id}` });
      if (!this.selected.delete(item.id)) this.selected.add(item.id);
      this.draw();
    } }, src ? h('img', { loading: 'lazy', decoding: 'async', alt: '', src }) : null,
      h('div', { class: 'tick' }), h('i', { class: 'go', title: T('open') }, '↗'),
      hidden ? h('b', { class: 'dim' }, T('aw_hidden')) : null,
      shown.has(item.id) ? h('b', {}, T('aw_shown')) : this.game(item) ? h('b', { title: this.game(item) }, this.game(item)) : null);
  },
  drawPicked() {
    const bar = $('#aw-picked');
    bar.hidden = !this.selected.size;
    if (bar.hidden) return;
    bar.replaceChildren(h('div', {}, h('b', {}, `${this.selected.size} ${T('aw_selected')}`)),
      this === artworks ? h('button', { class: 'do-undo do-see', onclick: () => this.askVisibility() }, T('aw_see')) : '',
      h('button', { class: 'danger', onclick: () => this.askDelete() }, T('del')));
  },

  askDelete() {
    if (busy) return;
    const ids = [...this.selected];
    const shown = this.shown();
    const used = ids.filter((id) => shown.has(id)).length;
    send('warm', { page: 'wall' }); // Opens Steam while the question is being read.
    const games = this.items.filter((i) => ids.includes(i.id) && this.game(i));
    modal(T('aw_delete_title'), [
      h('p', {}, `${ids.length} ${this.T('delete_text')}`),
      ...(games.length ? [h('p', { class: 'warn' }, `${games.length} ${T('ws_delete_games')} ${[...new Set(games.map((i) => this.game(i)))].join(', ')}`)] : []),
      ...(used ? [h('p', { class: 'warn' }, `${used} ${T('aw_delete_shown')}`)] : []),
    ], [
      [T('cancel'), closeModal],
      [T('del'), () => this.remove(ids).catch(quiet), 'danger'],
    ]);
  },
  async remove(ids) {
    const { steamid } = profile;
    const { left = [], unsure, error } = (await this.change('delete', ids)) || {};
    ids = ids.filter((id) => !left.includes(id));
    for (const id of ids) this.recent.delete(id);
    if (profile?.steamid !== steamid) return;
    // Steam took the request, so they disappear here at once. Whether it kept its word is checked after.
    const before = this.items;
    const seen = ids.filter((id) => this.publicIds?.has(id));
    this.set(steamid, before.filter((i) => !ids.includes(i.id)), this.publicIds);
    if (error === 'Cancelled' && !ids.length) return;
    if (left.length && error !== 'Cancelled') toast(`${left.length} ${this.T('left')}${error ? `. ${error}` : ''}`, true);
    else if (unsure) toast(T('aw_unsure'), true);
    else toast(`${ids.length} ${this.T('deleted')}`);
    if (!ids.length) return;
    this.checkGone(steamid, before.filter((i) => seen.includes(i.id)));
    const shown = this.shown();
    if (ids.some((id) => shown.has(id))) {
      retryLater(steamid, 3, 3); // A showcase lost its content. Steam needs a moment to show that.
    } else if (this === workshop) {
      scene.workshop = Math.max(0, (scene.workshop || 0) - ids.length);
    } else {
      // Only the "+ N" box changes, which needs nothing from Steam.
      scene.artworks = Math.max(0, scene.artworks - ids.length);
      drawList();
      redraw();
    }
  },
  /** Brings back what Steam did not delete after all. */
  async checkGone(steamid, items) {
    for (const wait of [3000, 7000, 15000]) {
      await new Promise((r) => setTimeout(r, wait));
      const now = await this.details(items.map((i) => i.id)).catch(() => null);
      if (now) items = items.filter((i) => now.get(i.id)?.public);
      if (!items.length) return;
    }
    if (this.owner !== steamid || !this.items) return;
    const known = new Set(this.items.map((i) => i.id));
    this.set(steamid, [...items.filter((i) => !known.has(i.id)), ...this.items], this.publicIds);
    toast(`${items.length} ${this.T('left')}`, true);
  },
  askVisibility() {
    if (busy) return;
    const ids = [...this.selected];
    send('warm', { page: 'wall' });
    const set = (action) => () => this.setVisibility(ids, action).catch(quiet);
    modal(`${T('aw_see')} (${ids.length})`, [h('p', {}, T('ap_visibility'))], [
      [T('cancel'), closeModal],
      [T('v_hidden'), set('private')],
      [T('v_friends'), set('friendsonly')],
      [T('v_public'), set('public')],
    ]);
  },
  async setVisibility(ids, action) {
    const { steamid } = profile;
    await this.change(action, ids);
    if (this.owner !== steamid) return;
    const open = new Set(this.publicIds || this.items.map((i) => i.id));
    for (const id of ids) action === 'public' ? open.add(id) : open.delete(id);
    this.set(steamid, this.items, open);
    toast(T('aw_changed'));
    await new Promise((r) => setTimeout(r, 6000));
    const now = await this.details(ids).catch(() => null);
    if (now && ids.some((id) => !!now.get(id)?.public !== (action === 'public'))) toast(T('aw_unsure'), true);
  },

  async askUpload(queue = []) {
    if (busy) return;
    if (!profile) return toast(T('no_profile'), true);
    const files = await pickFile('.png,.jpg,.jpeg,.gif', true);
    const good = files.filter((f) => /\.(png|jpe?g|gif)$/i.test(f.name));
    if (good.length < files.length) toast(T('aw_type'), true);
    queue.push(...good.map((file) => ({ file, url: URL.createObjectURL(file), title: file.name.replace(/\.[^.]+$/, '') })));
    if (queue.length) this.uploadDialog(queue);
  },
  uploadDialog(queue) {
    const tick = (key, checked) => {
      const input = h('input', { type: 'checkbox', checked });
      return [input, h('label', { class: 'check' }, input, h('span', {}, T(key)))];
    };
    const [hide, hideRow] = tick('hide_title', true);
    const [long, longRow] = tick('aw_long', true);
    const [own, ownRow] = tick('ap_own', false);
    const visibility = h('select', {}, ...['v_public', 'v_friends', 'v_hidden'].map((k, i) => h('option', { value: i }, T(k))));
    visibility.value = settings.visibility;
    const rows = h('div', { class: 'queue' });
    const { limit } = KINDS.artwork;
    const tooBig = h('p', { class: 'warn' }, T('aw_big'));
    const over = (q) => q.file.size > limit;
    const drawRows = () => rows.replaceChildren(...queue.map((q) => h('div', {}, h('img', { src: q.url, alt: '' }),
      hide.checked ? h('span', {}, q.file.name) : h('input', { value: q.title, maxLength: 128, oninput: (e) => { q.title = e.target.value; } }),
      h('small', { class: over(q) ? 'over' : '' }, mb(q.file.size)),
      h('button', { class: 'ghost', title: T('remove'), 'aria-label': T('remove'), onclick: () => {
        URL.revokeObjectURL(q.url);
        queue.splice(queue.indexOf(q), 1);
        drawRows();
        gate();
      } }, '✕'))));
    hide.onchange = drawRows;
    modal(T('aw_upload'), [rows, tooBig, hideRow, longRow, h('label', {}, h('span', {}, T('ap_visibility')), visibility), ownRow], [
      [T('cancel'), closeModal],
      [T('aw_add'), () => this.askUpload(queue).catch(fail)],
      [T('aw_go'), () => this.upload(queue, {
        hidden: hide.checked, long: long.checked, certified: own.checked, visibility: +visibility.value,
      }).catch(quiet), 'accent gated'],
    ]);
    const gate = () => {
      tooBig.hidden = !queue.some(over);
      $$('#modal .gated').forEach((b) => { b.disabled = !own.checked || !queue.length || queue.some(over); });
    };
    own.onchange = gate;
    drawRows();
    gate();
  },
  async upload(queue, { hidden, long, certified, visibility }) {
    if (busy) return;
    busy = true;
    const { steamid } = profile;
    const files = [];
    try {
      for (const q of queue) {
        const ext = q.file.name.split('.').pop().toLowerCase().replace('jpeg', 'jpg');
        const { file } = await api(`out?name=own&ext=${ext}`, q.file);
        files.push({ file, title: hidden ? INVISIBLE.art : q.title.trim() || INVISIBLE.art });
      }
    } finally {
      busy = false;
    }
    const { done, error } = await steamJob(T('aw_upload'), 'upload', { batch: { steamid, files, visibility, long, certified } });
    for (const q of queue) URL.revokeObjectURL(q.url);
    if (done.length) toast(`${done.length} ${T('aw_uploaded')}`);
    if (error && error !== 'Cancelled')
      modal(T('r_failed'), [h('p', {}, `${done.length}/${files.length}`), h('p', { class: 'warn' }, error), reportLink()], [[T('close'), closeModal]]);
    if (!done.length) return;
    scene.artworks += done.length; // For the "+ N" box; nothing else on the profile changed.
    redraw();
    this.added(steamid, done, long);
  },
};
/** The same list for Workshop items. */
const workshop = Object.assign(Object.create(artworks), {
  // Its own state. Anything missing here would be read from the artwork list.
  owner: '',
  items: null,
  publicIds: null,
  selected: new Set(),
  run: 0,
  loading: '',
  recent: new Map(),
  kind: 'workshop',
  T: (key) => T(`ws_${key}`),
  pages: (getPage) => readAllWalls(getPage, readShop, 30),
  game: (item) => (item.appid === PIECE_APP ? '' : item.app || item.appid),
  /** Steam leaves profile pieces out of the public page, so those known from elsewhere are added. */
  async readPublic(steamid) {
    const current = profile.showcases?.current || [];
    let items = [];
    let error = null;
    try {
      items = await artworks.readPublic.call(this, steamid);
    } catch (e) {
      error = e;
    }
    const sent = (await api('uploads').catch(() => [])).filter((u) => u.kind === 'workshop').map((u) => u.id);
    const have = new Set(items.map((i) => i.id));
    const ids = [...new Set([...current.filter((c) => c.type === 12).flatMap((c) => c.files), ...sent])].filter((id) => id !== '0' && !have.has(id));
    const more = ids.length ? await this.details(ids).catch(() => new Map()) : new Map();
    for (const d of more.values())
      if (d.public && d.creator === steamid) items.push({ id: d.id, appid: d.appid, image: d.image, title: d.title, app: '', long: d.appid === PIECE_APP });
    if (error && !items.length) throw error;
    return items.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1));
  },
  /** How many the profile counts that are not on this list. A signed-in list is complete. */
  missing() {
    return this.items && !this.publicIds ? Math.max(0, (scene.workshop || 0) - this.items.length) : 0;
  },
  asked: '', // SteamID the full list was already asked for by itself
  async load() {
    await artworks.load.call(this);
    // On the user's own profile the rest is read without being asked.
    const { steamid } = profile;
    if (busy || !this.isOpen() || !this.missing() || settings.me !== steamid || this.asked === steamid) return;
    this.asked = steamid;
    this.readAll().catch(quiet);
  },
});
let library = artworks; // The one on screen
function showLibrary(which) {
  if (library === which) return;
  library = which;
  drawFilters();
  if (library.isOpen()) library.start();
}

/** Shows what the last apply uploaded, also when it stopped half way. `before` are the uploads known until then. */
async function showNewUploads(steamid, before) {
  const [old, now] = await Promise.all([before, api('uploads').catch(() => null)]);
  if (!old || !now) return;
  const known = new Set(old.map((u) => u.id));
  const fresh = now.filter((u) => !known.has(u.id));
  const ids = (kind) => fresh.filter((u) => u.kind === kind).map((u) => u.id);
  artworks.added(steamid, ids('artwork'));
  workshop.added(steamid, ids('workshop'));
  if ($('[data-panel=tools]').classList.contains('on')) showUploads();
}

/** Errors of a job. Cancelling is not one. */
const quiet = (e) => e?.message !== 'Cancelled' && fail(e);

// ---- Tools ----

const CODES = [
  ['code_long', "$J('#image_width').val(1000).attr('id',''),$J('#image_height').val(1).attr('id','');", false],
  ['code_ws', "$J('[name=consumer_app_id]').val(480);$J('[name=file_type]').val(0);$J('[name=visibility]').val(0);", true],
];
function drawTools() {
  const row = (name, code, dead) => h('div', { class: 'copy' },
    h('div', {}, name, code ? h('code', { title: code }, code) : null, dead ? h('span', { class: 'dead' }, T('code_dead')) : null),
    h('button', { class: 'do-save', onclick: () => copy(code || '') }, T('copy')));
  const invisible = (key, char, hex) => {
    const el = row(`${T(key)} (${hex})`, '');
    $('button', el).onclick = () => copy(char);
    return el;
  };
  $('#invisibles').replaceChildren(
    invisible('inv_art', INVISIBLE.art, 'U+00AD'),
    invisible('inv_ws', INVISIBLE.workshop, 'U+3164'),
    invisible('inv_box', INVISIBLE.box, 'U+2063'));
  $('#codes').replaceChildren(...CODES.map(([key, code, dead]) => row(T(key), code, dead)),
    h('button', { class: 'do-load', onclick: () => send('open', { url: 'https://steamcommunity.com/sharedfiles/edititem/767/3/' }) }, T('open_upload')));
}

async function showUploads() {
  const list = await api('uploads').catch(() => []);
  $('#uploads').replaceChildren(...list.filter((u) => u.kind === 'workshop').reverse().map((u) => h('li', {},
    h('b', { title: u.id }, `${T(u.kind)} ${u.id}`),
    h('button', { class: 'do-load', onclick: () => send('open', { url: `https://steamcommunity.com/sharedfiles/filedetails/?id=${u.id}` }) }, T('open')),
    profile ? h('button', { class: 'danger', onclick: () => modal(T('confirm_delete'), [], [
      [T('cancel'), closeModal],
      [T('del'), () => {
        closeModal();
        if (busy) return;
        steamJob(T('del'), 'delete', { id: u.id, steamid: profile.steamid }).then(() => toast(T('deleted')), quiet).then(showUploads);
      }, 'danger'],
    ]) }, T('del')) : null)));
}

// ---- Dialog ----

function modal(title, body, buttons) {
  const box = $('#modal');
  box.replaceChildren(h('h3', {}, title), ...body, h('div', { class: 'foot' },
    ...buttons.map(([text, onclick, cls]) => h('button', { class: cls || 'ghost', onclick }, text))));
  if (!box.open) box.showModal();
}
const closeModal = () => $('#modal').close();
$('#modal').addEventListener('cancel', (e) => busy && e.preventDefault());
// Lets go of a Steam page that was opened ahead of time and not needed.
$('#modal').addEventListener('close', () => busy || $('#modal').open || send('cool'));

const link = (text, url) => h('a', { onclick: () => send('open', { url }) }, text);

// ---- Export and apply ----

const fresh = () => design.showcases.filter((s) => s.kind !== 'existing');

/** Builds the files of every new showcase. */
async function buildAll(onProgress, only = null) {
  scene.render(design.showcases, null);
  // The timer is for a minimised window, which draws no frames.
  await new Promise((ok) => { requestAnimationFrame(ok); setTimeout(ok, 200); });
  scene.rest(true); // The preview would only slow the build down.
  const list = fresh().filter((s) => s.kind !== 'infobox' && (!only || s === only));
  const built = new Map();
  for (const [i, sc] of list.entries()) {
    const files = await buildShowcase(scene, sc, settings.rate, (p) => onProgress(i, list.length, p));
    if (aborted) throw new Error('Cancelled');
    if (files.some((f) => !f.fits)) throw new Error(`${T(sc.kind)} (${files.map((f) => mb(f.size)).join(', ')} / ${mb(KINDS[sc.kind].limit)}): ${T('too_big')}`);
    built.set(sc, files);
  }
  drawList(); // Shows the finished sizes.
  return built;
}

function progress(title) {
  const text = h('p', {}, '');
  modal(title, [h('div', { class: 'progress' }, h('i')), text], [[T('cancel'), () => {
    aborted = true;
    send('cancel');
  }]]);
  return (t) => { text.textContent = t; };
}

/** How to upload the saved files by hand, with the code for full height filled in. */
function uploadNote(list) {
  const steps = (key) => T(key);
  return list.map((sc) => {
    if (sc.kind === 'workshop') return `${T('workshop')}\n${steps('note_workshop')}`;
    const title = JSON.stringify(titleOf(sc, INVISIBLE.art)).replace(/[^\x20-\x7e]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    return `${T(sc.kind)}\n${steps('note_artwork')}\n\n${CODES[0][1]}$J('[name=title]').val(${title});`;
  }).join('\n\n\n').replace(/\n/g, '\r\n');
}

/** Saves the finished files of every new showcase, or of `only` one. Needs no sign-in. */
async function exportFiles(only = null) {
  if (busy) return;
  if (!fresh().some((s) => s.kind !== 'infobox')) return toast(T('no_new'), true);
  busy = true;
  aborted = false;
  const say = progress(T('s_build'));
  try {
    const built = await buildAll((i, n, p) => say(`${i + 1}/${n}  ${Math.round(p * 100)}%`), only);
    const names = [...built.values()].flat().map((f) => f.file);
    const folder = (only ? only.kind + '-' : '') + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const note = uploadNote([...built.keys()]);
    toast(`${T('saved_to')} ${await api('export?folder=' + folder, JSON.stringify({ files: names, note }))}`);
  } catch (e) {
    quiet(e);
  } finally {
    busy = false;
    closeModal();
    redraw();
  }
}

/** What Apply would change, compared with the live profile. */
function changes() {
  const items = {};
  for (const kind of ['background', 'frame', 'avatar', 'mini']) {
    const v = design[kind];
    if (v?.defid) items[kind] = { appid: v.appid, type: v.type, image: v.image };
  }
  // Steam shows an animated avatar before a picture, so it has to go for the picture to be seen.
  const picture = design.avatar?.own ? design.avatar.url.split('/').pop() : null;
  if (picture && /\/images\/items\//.test(scene.liveAvatar || '')) items.avatar = 'none';
  const order = design.showcases.filter((s) => s.kind === 'existing').map((s) => s.index);
  const added = fresh();
  const removed = existing.filter((e) => !order.includes(e.index));
  const moved = order.some((v, i) => i && v < order[i - 1]);
  const edited = design.showcases.filter((s) => s.edit);
  return { items, picture, added, removed, edited, moved, place: !!(added.length || removed.length || edited.length || moved) };
}

const kindName = (kind) => T({ background: 'tab_background', frame: 'k_frame', avatar: 'k_avatar', mini: 'k_mini' }[kind]);

/** Level of the account's Workshop showcase: five pieces for each. 0 when it has none on the profile, so nothing is known. */
const workshopLevel = () => Math.max(0, ...(profile?.showcases?.current || []).filter((c) => c.type === KINDS.workshop.steam).map((c) => c.level || 0));

/** Says why Steam would refuse this design, before anything is built or uploaded. */
function roomProblem() {
  const info = profile.showcases;
  if (!info) return ''; // Private profile; Steam's own page decides later.
  if (info.current.length !== existing.length) return T('no_match');
  if (design.showcases.length > info.slots) return `${T('no_slots')} ${design.showcases.length} / ${info.slots}`;
  const level = workshopLevel();
  if (level && design.showcases.some((s) => s.kind === 'workshop' && (s.count || 5) > level * 5)) return T('ws_level');
  for (const [kind, { steam }] of Object.entries(KINDS)) {
    const count = design.showcases.filter((s) => (s.kind === 'existing' ? info.current[s.index]?.type === steam : s.kind === kind)).length;
    const allowed = 1 + info.purchased.filter((p) => p.type === steam).length;
    if (count > allowed) return { kind, steam };
  }
  return '';
}

/** The account may show only so many showcases of one kind; swapping the current one is the way out. */
function offerReplace({ kind, steam }) {
  const same = design.showcases.filter((s) => s.kind === 'existing' && profile.showcases.current[s.index]?.type === steam);
  const old = same.find(isEmpty) || same.at(-1);
  if (!old) return modal(T('r_failed'), [h('p', {}, `${T('no_type')} ${T(kind)}`)], [[T('close'), closeModal]]);
  const swap = () => {
    design.showcases = design.showcases.filter((s) => s !== old);
    changed(true);
    askApply();
  };
  if (isEmpty(old)) return swap(); // Nothing to lose, so no need to ask.
  modal(T('ap_title'), [h('p', {}, `${T('has_type')} ${T(kind)}`)], [
    [T('cancel'), closeModal],
    [T('replace'), () => {
      closeModal();
      swap();
    }, 'accent'],
  ]);
}

function askApply() {
  if (busy) return;
  if (!profile) return toast(T('no_profile'), true);
  if (settling) return toast(T('settling'), true);
  if (design.applied) {
    // Still the old profile here. Asks again right away unless Steam said to wait.
    toast(T('limited_later'));
    return loadProfile(profile.steamid, { fresh: true, must: 10, quietly: true });
  }
  const c = changes();
  const equip = [...(c.picture ? [`${T('own_picture')}: ${design.avatar.name}`] : []), ...Object.keys(c.items).filter((k) => c.items[k] !== 'none').map((k) => `${kindName(k)}: ${design[k].name}`)];
  if (!equip.length && !c.place) return toast(T('ap_same'));
  if (c.added.length) {
    const problem = roomProblem();
    if (problem?.kind) return offerReplace(problem);
    if (problem) return modal(T('r_failed'), [h('p', {}, problem)], [[T('close'), closeModal]]);
  }
  const hasFiles = c.added.some((s) => s.kind !== 'infobox');
  const list = (key, names) => (names.length ? [h('p', {}, h('b', {}, T(key))), h('ul', {}, ...names.map((n) => h('li', {}, n)))] : []);
  const own = h('input', { type: 'checkbox' });
  const visibility = h('select', {}, ...['v_public', 'v_friends', 'v_hidden'].map((k, i) => h('option', { value: i }, T(k))));
  visibility.value = settings.visibility;
  const body = [
    ...list('ap_equip', equip),
    ...list('ap_upload', c.added.map((s) => T(s.kind))),
    ...list('ap_edit', c.edited.map(label)),
    ...list('ap_removed', c.removed.map((e) => label({ kind: 'existing', index: e.index }))),
    c.moved && !c.added.length && !c.edited.length ? h('p', {}, T('ap_order')) : null,
    ...(hasFiles ? [
      h('label', {}, h('span', {}, T('ap_visibility')), visibility),
      c.added.some((s) => s.kind === 'workshop') ? h('p', { class: 'hint' }, T('ap_ws')) : null,
      h('p', { class: 'hint' }, T('ap_note')),
      h('label', { class: 'check' }, own, h('span', {}, T('ap_own'))),
    ] : []),
  ].filter(Boolean);
  send('warm');
  modal(T('ap_title'), body, [
    [T('cancel'), closeModal],
    [T('ap_go'), () => runApply(c, own.checked), 'accent gated'],
  ]);
  const gate = () => $$('#modal .gated').forEach((b) => { b.disabled = hasFiles && !own.checked; });
  gate();
  own.onchange = gate;
  visibility.onchange = () => {
    settings.visibility = +visibility.value;
    saveSettings();
  };
}

let report = () => {};
let applying = null; // The run whose files are being built or uploaded.
let buildError = null;
let equipped = false; // The last apply changed what the mini profile shows.
let settling = false; // Applied, but the profile here is still the old one.
/** The full new content of a changed showcase. */
function editPlan(sc) {
  const [first = {}] = live(sc).slots;
  const { type, purchase, items, title = first.title || '', text = first.text || '' } = sc.edit;
  return {
    type, purchase, title, text,
    items: placesOf(sc).filter((p) => pictureKey(p) || items[p.slot])
      .map((p) => ({ slot: p.slot, appid: p.appid, id: p.id, changed: !!items[p.slot] })),
  };
}

async function runApply(c, certified) {
  const run = applying = { steamid: profile.steamid, before: api('uploads').catch(() => null) };
  buildError = null;
  busy = true;
  aborted = false;
  const say = progress(T('ap_title'));
  // Steam is signed in to and checked while the files are being built.
  let files = '';
  let steam = '';
  const both = () => applying === run && say([files, steam].filter(Boolean).join('  ·  '));
  report = (t) => { steam = t; both(); };
  await run.before; // Nothing may be uploaded until this is known.
  send('begin', { start: {
    steamid: profile.steamid,
    existing: (profile.showcases?.current || []).map((s) => s.type),
    place: c.place,
  } });
  try {
    const built = c.place ? await buildAll((i, n, p) => {
      files = `${T('s_build')}  ${i + 1}/${n}  ${Math.round(p * 100)}%`;
      both();
    }) : new Map();
    if (applying !== run) return; // Steam already ended it.
    files = '';
    send('apply', {
      plan: {
        steamid: profile.steamid,
        items: c.items,
        picture: c.picture,
        placeShowcases: c.place,
        visibility: settings.visibility,
        certified,
        showcases: design.showcases.map((s) => s.kind === 'existing' ? { existing: s.index, edit: s.edit ? editPlan(s) : null } : {
          type: KINDS[s.kind].steam,
          title: titleOf(s, INVISIBLE.box),
          text: s.text || '',
          files: (built.get(s) || []).map((f) => ({
            slot: f.slot,
            file: f.file,
            title: s.kind === 'workshop' ? INVISIBLE.workshop.repeat(f.slot + 1) : titleOf(s, INVISIBLE.art),
          })),
        }),
      },
    });
  } catch (e) {
    if (applying !== run) return;
    // Stops the Steam side too. Its answer ends the run, see finished().
    buildError = e;
    send('cancel');
  }
}

/** Starts a job in the Steam window and waits for its answer. */
let waiting = null;
function steamJob(title, cmd, data) {
  busy = true;
  report = progress(title);
  return new Promise((ok, no) => {
    waiting = { ok, no };
    send(cmd, data);
  });
}

const reportLink = () => h('p', {}, h('a', { onclick: () => send('report') }, T('r_report')));

function finished(msg) {
  if (waiting) {
    const { ok, no } = waiting;
    waiting = null;
    busy = false;
    closeModal();
    return msg.ok ? ok(msg.result) : no(new Error(msg.error));
  }
  if (!busy) {
    // A plain sign-in, not an apply.
    if (!msg.ok && msg.error !== 'Cancelled') fail(msg.error);
    return;
  }
  busy = false;
  if (applying) showNewUploads(applying.steamid, applying.before);
  applying = null;
  aborted = true; // Ends a build that is still going.
  redraw();
  if (buildError) {
    closeModal();
    quiet(buildError);
    buildError = null;
    return;
  }
  if (!msg.ok) {
    if (msg.error === 'Cancelled') return closeModal();
    if (msg.error === 'PROFILE_CHANGED') {
      closeModal();
      loadProfile(profile.steamid, { fresh: true, must: 10 }).then((ok) => ok && !profile.stale && toast(T('profile_changed')));
      return;
    }
    return modal(T('r_failed'), [h('p', {}, msg.error), h('p', { class: 'hint' }, T('r_retry')), reportLink()], [[T('close'), closeModal]]);
  }
  const r = msg.result;
  const body = [];
  const equip = r.equip || { done: [], missing: [], failed: [] };
  const shop = (defid) => () => send('shop', { defid });
  for (const kind of equip.missing)
    body.push(h('p', {}, `${T('r_missing')} ${design[kind]?.name || kindName(kind)}. `, design[kind]?.defid ? h('a', { onclick: shop(design[kind].defid) }, T('r_shop')) : null));
  if (typeof r.picture === 'string') body.push(h('p', { class: 'warn' }, r.picture));
  for (const text of equip.failed) body.push(h('p', { class: 'warn' }, text));
  if (r.place_error)
    body.push(h('p', { class: 'warn' }, `${T('r_place')} ${r.place_error}`), h('p', {}, link(T('r_place_open'), 'https://steamcommunity.com/my/edit/showcases')), reportLink());
  if (r.warnings?.includes('infobox')) body.push(h('p', { class: 'warn' }, T('r_infobox')));
  const good = !body.length;

  // Only what Steam confirmed stops being a pending change.
  for (const kind of equip.done) if (!design[kind]?.own) design[kind] = null;
  if (r.picture === true) design.avatar = null;
  settling = !!r.verifying;
  equipped = !!equip.done.length || r.picture === true;
  if (settling) design.applied = design.showcases.filter((s) => s.kind !== 'existing').map((s) => s.id);
  saveDesign();
  modal(T(good ? 'r_ok' : 'r_partly'), body, [
    [T('view_profile'), () => send('open', { url: `https://steamcommunity.com/profiles/${profile.steamid}` })],
    [T('close'), closeModal, 'accent'],
  ]);
  if (settling) return; // Loaded again once Steam shows the change.
  loadProfile(profile.steamid, r.place_error && !equip.done.length && r.picture !== true ? {} : { fresh: true, must: 3 });
}

window.onRust = (msg) => {
  try {
    return onMessage(msg);
  } catch (e) {
    // Whatever went wrong, the window must not stay locked.
    if (msg.ev === 'done') {
      busy = false;
      closeModal();
    }
    fail(e);
  }
};
function onMessage(msg) {
  switch (msg.ev) {
    case 'step':
      if (msg.key === 'login') signedInAs(''); // Steam asks for it, so the last session has ended.
      return report(`${T('s_' + msg.key)}  ${msg.detail}`);
    case 'signed_in':
      if (msg.steamid) signedInAs(msg.steamid);
      return busy ? undefined : toast(T('signed_in'));
    case 'verified': {
      if (!settling) return;
      if (profile?.steamid !== msg.steamid) {
        settling = false;
        return;
      }
      if (!msg.ok) {
        design.applied = null;
        toast(T('unverified'), true);
      }
      saveDesign();
      return loadProfile(msg.steamid, { fresh: true, must: 10, mini: equipped }).finally(() => { settling = false; });
    }
    case 'uninstall_failed':
      return fail(msg.error);
    case 'signed_out':
      if (msg.ok) signedInAs('');
      return toast(T(msg.ok ? 'signed_out' : 'sign_out_failed'), !msg.ok);
    case 'agreement':
      toast(T('agreement'), true);
      return send('open', { url: 'https://steamcommunity.com/sharedfiles/workshoplegalagreement' });
    case 'done':
      return finished(msg);
    case 'update': {
      const b = $('#update');
      if (msg.state === 'none') return toast(T('up_to_date'));
      if (msg.state === 'failed') {
        b.hidden = true;
        return msg.quiet ? undefined : fail(`${T('u_failed')}: ${msg.error}`);
      }
      b.hidden = false;
      b.disabled = msg.state !== 'ready';
      b.textContent = `${T(msg.state === 'ready' ? 'u_ready' : 'u_downloading')} ${msg.tag}`;
    }
  }
}

// ---- Wiring ----

function drawStatic() {
  translate();
  layout();
  drawFilters();
  drawTools();
  $('#sc-add').replaceChildren(...Object.keys(KINDS).map((k) =>
    h('button', { onclick: () => addShowcase(k) }, '+ ' + T(k), h('small', {}, T('sub_' + k)))));
  $('#about').textContent = `Ashwing ${boot.version} · Sklpp3r`;
  if (profile) {
    drawPicked();
    drawList();
    if (library.items) library.draw();
  }
}

$('#rail').addEventListener('click', (e) => {
  const tab = e.target.closest('[data-tab]');
  if (tab) showTab(tab.dataset.tab);
});
$('#load').addEventListener('submit', (e) => {
  e.preventDefault();
  if ($('#address').value.trim()) loadProfile($('#address').value.trim(), { remember: true, fresh: true });
});
$('#zoom').addEventListener('click', (e) => {
  if (!e.target.dataset.zoom) return;
  zoom = e.target.dataset.zoom;
  layout();
});
$('#aw-upload').onclick = () => artworks.askUpload().catch(fail);
$('#aw-refresh').onclick = () => {
  if (!profile) return toast(T('no_profile'), true);
  if (!busy) library.readAll().catch(quiet);
};
$('#refresh').onclick = () => refreshProfile().catch(fail);
$('#reset').onclick = () => resetDesign().catch(fail);
$('#sc-sizes').onclick = () => {
  for (const sc of design.showcases) if (sc.kind !== 'existing' && sc.kind !== 'infobox') resetSize(sc);
  changed(true);
};
$('#sizes').onclick = () => {
  sizes = !sizes;
  layout();
};
$('#full').onclick = () => setFull(true);
$('#unfull').onclick = () => setFull(false);
$('#export').onclick = () => exportFiles();
$('#apply').onclick = askApply;
$('#update').onclick = () => send('restart');
addEventListener('keydown', (e) => e.key === 'Escape' && setFull(false));
scene.onescape = () => setFull(false);
scene.onsave = (id) => exportFiles(design.showcases.find((s) => s.id === id));
scene.onpick = (id) => {
  selected = id;
  showTab('showcases');
  drawList();
  redraw();
};
new ResizeObserver(layout).observe($('#stage'));

$('#bg-file').onclick = async () => {
  if (!profile) return toast(T('no_profile'), true);
  const file = await pickFile();
  if (!file) return;
  try {
    design.background = { url: await storeFile(file), name: file.name };
    saveDesign();
    backgrounds.mark();
    applyBackground();
  } catch (e) {
    fail(e);
  }
};
$('#bg-reset').onclick = () => {
  design.background = null;
  saveDesign();
  backgrounds.mark();
  applyBackground();
};
$('#av-file').onclick = async () => {
  if (!profile) return toast(T('no_profile'), true);
  const file = await pickFile('.png,.jpg,.jpeg,.gif,.webp');
  if (!file) return;
  try {
    const image = await createImageBitmap(file);
    const side = Math.min(image.width, image.height);
    const canvas = h('canvas', { width: Math.min(512, side), height: Math.min(512, side) });
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, canvas.width, canvas.height);
    const blob = await still(canvas, 1e6); // Steam's limit for a profile picture is 1 MB.
    design.avatar = { own: true, name: file.name, url: await api(`media?ext=${blob.type === 'image/png' ? 'png' : 'jpg'}`, blob) };
    saveDesign();
    avatars.mark();
    applyAvatar();
    toast(`${T('file_size')}: ${mb(blob.size)} / 1 MB`);
  } catch (e) {
    fail(e);
  }
};
$('#av-reset').onclick = () => {
  design[avatarKind] = null;
  saveDesign();
  avatars.mark();
  applyAvatar();
};
$('#hex-file').onclick = async () => {
  const file = await pickFile('.png,.jpg,.jpeg,.gif');
  if (!file) return;
  try {
    const ext = file.name.split('.').pop().toLowerCase().replace('jpeg', 'jpg');
    const { file: name } = await api(`out?name=hexified&ext=${ext}`, await hexify(file));
    toast(`${T('saved_to')} ${await api('export?folder=hexified', JSON.stringify({ files: [name] }))}`);
  } catch (e) {
    fail(e);
  }
};

$('#set-lang').onchange = (e) => {
  settings.lang = e.target.value;
  LANG = settings.lang === 'tr' ? 1 : 0;
  saveSettings();
  drawStatic();
  showTab('settings');
};
$('#set-fps').onchange = (e) => {
  settings.rate = +e.target.value;
  saveSettings();
};
$('#set-update').onchange = (e) => {
  settings.auto_update = e.target.checked;
  saveSettings();
};
$('#login').onclick = $('#signin-go').onclick = () => {
  if (!busy) steamJob(T('sign_in'), 'login', {}).then(() => toast(T('signed_in')), quiet);
};
$('#logout').onclick = () => send('logout');
$('#check-update').onclick = () => send('update');
$('#uninstall').onclick = () => {
  if (busy) return;
  const pictures = h('input', { type: 'checkbox' });
  pictures.checked = true;
  modal(T('uninstall'), [
    h('p', { class: 'warn' }, T('un_text')),
    h('p', {}, T('un_steam')),
    h('label', { class: 'check' }, pictures, h('span', {}, T('un_pictures'))),
  ], [
    [T('cancel'), closeModal],
    [T('un_go'), () => { closeModal(); send('uninstall', { pictures: pictures.checked, left: T('un_left') }); }, 'red'],
  ]);
};
$('#repo').onclick = () => send('open', { url: boot.repo });

(async () => {
  boot = await api('boot');
  settings = boot.settings;
  if (!settings.lang) settings.lang = navigator.language.startsWith('tr') ? 'tr' : 'en';
  LANG = settings.lang === 'tr' ? 1 : 0;
  if (boot.design?.showcases) design = { ...blank(), ...boot.design };
  // Parts of the app that no longer exist must not change the profile unseen.
  for (const gone of ['theme', 'modifier', 'name', 'summary']) delete design[gone];
  $('#set-lang').value = settings.lang;
  $('#set-fps').value = settings.rate;
  $('#set-update').checked = settings.auto_update;
  drawSignIn();
  drawStatic();
  drawWho();
  layout();
  showTab('background');
  if (settings.last_profile) {
    $('#address').value = settings.last_profile;
    loadProfile(settings.last_profile, design.applied ? { remember: true, fresh: true, must: 10 } : { remember: true });
  }
})().catch(fail);
