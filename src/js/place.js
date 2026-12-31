// Runs on the profile editor's showcase page. Puts the uploaded items into showcases and saves.
// Which showcases the account has comes from Steam's public API (P.info); this page is only used to
// change them. With P.dry it checks that the page can be understood and changes nothing.
const P = __PARAMS__;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Empty means the page is not finished yet or the sign-in ran out, not that it is someone else.
for (let i = 0; i < 100 && !window.g_steamID; i++) await new Promise((r) => setTimeout(r, 100));
if (!window.g_steamID) throw new Error('Steam did not show who is signed in. Try again.');
const steamid = String(window.g_steamID);
if (steamid !== P.steamid) throw new Error('A different account is signed in.');

let selects = [];
for (let i = 0; i < 40 && !selects.length; i++) {
  selects = [...document.querySelectorAll('select[name^="profile_showcase"], select.profile_showcase_selector')].filter(
    (s) => !/purchase|style|level/i.test(s.name)
  );
  if (!selects.length) await sleep(250);
}
if (!selects.length) throw new Error('Steam did not show its showcase list. The first slot unlocks at level 10.');
// Steam's page moves this block into its form some time after loading, so work with the block itself.
const block = document.getElementById('showcases');
const root = block && selects.every((s) => block.contains(s)) ? block : selects[0].form || document.body;

const typeOf = (value) => parseInt(value, 10) || 0;
const purchases = [...root.querySelectorAll('[name^="profile_showcase_purchaseid"]')];
const paired = purchases.length === selects.length;

// The page and the API must agree on what is there now, in the same order.
const onPage = selects.map((s) => typeOf(s.value)).filter(Boolean);
const current = P.info.current;
if (onPage.join() !== current.map((c) => c.type).join())
  throw new Error(`Steam's page lists showcases [${onPage}], its API lists [${current.map((c) => c.type)}].`);

const bought = P.info.purchased;
/** The list entry for one showcase. Extra ones bought in the Points Shop carry their purchase id. */
const optionFor = (select, type, purchase) => {
  const all = [...select.options].filter((o) => typeOf(o.value) === type);
  const has = (o, id) => o.outerHTML.includes(id);
  if (purchase !== '0') return all.find((o) => has(o, purchase)) || (paired ? all[0] : undefined);
  return all.find((o) => !bought.some((b) => b.purchase !== '0' && has(o, b.purchase)));
};
for (const c of current)
  if (!optionFor(selects[0], c.type, c.purchase)) throw new Error(`Showcase ${c.type} was not found in Steam's list.`);

if (P.dry) return { slots: selects.length };

if (P.showcases.length > selects.length)
  throw new Error(`The design has ${P.showcases.length} showcases, but this account has ${selects.length} slots.`);

const used = P.showcases.filter((s) => s.existing !== undefined).map((s) => current[s.existing]);
const isUsed = (type, purchase) => used.some((u) => u.type === type && u.purchase === purchase);
const wanted = P.showcases.map((s) => {
  if (s.existing !== undefined) return s.edit ? { ...current[s.existing], config: s.edit } : current[s.existing];
  const ids = ['0', ...bought.filter((b) => b.type === s.type).map((b) => b.purchase)];
  const purchase = ids.find((id) => !isUsed(s.type, id) && optionFor(selects[0], s.type, id));
  if (purchase === undefined) throw new Error(`Steam does not offer another showcase of type ${s.type} to this account.`);
  const w = { type: s.type, purchase, config: s };
  used.push(w);
  return w;
});

const base = `https://steamcommunity.com/profiles/${steamid}/`;
const session = window.g_sessionID || (/sessionid=([^;]+)/.exec(document.cookie) || [])[1];
const setSlot = async (type, purchase, slot, data) => {
  const res = await fetch(`${base}ajaxsetshowcaseconfig`, {
    method: 'POST',
    credentials: 'include',
    body: new URLSearchParams({ ...data, customization_type: type, purchaseid: purchase, slot, sessionid: session }),
  });
  const reply = await res.json().catch(() => null);
  const code = reply && typeof reply === 'object' ? reply.success : reply;
  if (!res.ok || (code !== null && code !== undefined && code !== true && code !== 1))
    throw new Error(`Steam did not accept an item (${res.status}, ${code}).`);
};

const fire = (el) => el.dispatchEvent(new Event('change', { bubbles: true }));
for (let i = 0; i < selects.length; i++) {
  const w = wanted[i];
  const option = w ? optionFor(selects[i], w.type, w.purchase) : [...selects[i].options].find((o) => !typeOf(o.value));
  if (!option) throw new Error('Steam\'s showcase list does not allow this order.');
  option.selected = true;
  fire(selects[i]);
  if (paired) purchases[i].value = w ? w.purchase : '0';
}
await sleep(500);

// Every showcase keeps its content in fields named after its type, purchase id and slot. Steam saves
// what these fields hold, and fills them with older artwork by itself, so all of them must be set.
const fields = (w, name) => {
  const prefix = `rgShowcaseConfig[${w.type}_${w.purchase}][`;
  const out = new Map();
  for (const el of root.querySelectorAll('input[name], textarea[name]'))
    if (el.name.startsWith(prefix) && el.name.endsWith(`][${name}]`)) out.set(parseInt(el.name.slice(prefix.length), 10), el);
  return out;
};
const waitFields = async (w, name) => {
  for (let i = 0; i < 20 && !fields(w, name).size; i++) await sleep(250);
  return fields(w, name);
};

const warnings = [];
for (const w of wanted) {
  if (!w.config) continue;
  if (w.type === 8) {
    const notes = (await waitFields(w, 'notes')).get(0);
    const title = fields(w, 'title').get(0);
    if (title && notes) {
      title.value = w.config.title;
      notes.value = w.config.text;
    } else {
      warnings.push('infobox');
    }
    continue;
  }
  // Steam's page has no fields for the Workshop showcase and those with games.
  const ids = [2, 6, 12].includes(w.type) ? new Map() : await waitFields(w, 'publishedfileid');
  const apps = fields(w, 'appid');
  // A second row exists only on an upgraded showcase.
  const room = Math.max(ids.size, ...P.info.current.filter((c) => c.type === 12).map((c) => 5 * (c.level || 1)));
  if (w.type === 12 && ids.size && w.config.items.some((item) => item.slot >= room))
    throw new Error(`This account's Workshop showcase has room for ${room} pieces only. Upgrade it in the Points Shop for more.`);
  if (ids.size && w.config.items.every((item) => ids.has(item.slot))) {
    for (const [slot, el] of ids) {
      const item = w.config.items.find((i) => i.slot === slot);
      el.value = item ? item.id : '0';
      if (apps.has(slot)) apps.get(slot).value = item ? item.appid : '0';
    }
  } else {
    // No fields for this kind: save each slot on its own.
    const games = w.type === 2 || w.type === 6;
    for (const item of w.config.items) {
      if (item.changed === false) continue;
      await setSlot(w.type, w.purchase, item.slot, games ? { appid: item.appid } : { appid: item.appid, publishedfileid: item.id });
      await sleep(300);
    }
    // Pieces of an earlier, larger design would stay below the new one.
    const before = current.find((c) => c.type === w.type && c.purchase === w.purchase)?.slots || [];
    if (!games)
      for (const old of before)
        if (old.id !== '0' && !w.config.items.some((item) => item.slot === old.slot))
          await setSlot(w.type, w.purchase, old.slot, { appid: 0, publishedfileid: 0 }).catch(() => {});
  }
}

// The same fields a browser would send for a form.
const body = new FormData();
for (const el of root.querySelectorAll('input[name], select[name], textarea[name]')) {
  if (el.disabled || /^(file|submit|button|reset|image)$/.test(el.type)) continue;
  if (/^(checkbox|radio)$/.test(el.type) && !el.checked) continue;
  if (el.tagName === 'SELECT') for (const o of el.selectedOptions) body.append(el.name, o.value);
  else body.append(el.name, el.value);
}
body.set('type', 'showcases');
body.set('sessionID', session);
body.set('json', '1');
const res = await fetch(`${base}edit/`, { method: 'POST', body, credentials: 'include' });
const reply = await res.json().catch(() => ({}));
if (reply.success !== 1 && reply.success !== true)
  throw new Error(reply.errmsg ? String(reply.errmsg).replace(/<[^>]+>/g, ' ') : 'Steam did not save the showcases.');
return { warnings };
