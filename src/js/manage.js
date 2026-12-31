// Runs on steamcommunity.com while signed in. Lists the account's artwork, hidden ones included, and
// changes the chosen ones with the same form Steam's own "manage" view sends.
const P = __PARAMS__;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Empty means the page is not finished yet or the sign-in ran out, not that it is someone else.
for (let i = 0; i < 100 && !window.g_steamID; i++) await new Promise((r) => setTimeout(r, 100));
if (!window.g_steamID) throw new Error('Steam did not show who is signed in. Try again.');
if (String(window.g_steamID || '') !== P.steamid) throw new Error('A different account is signed in.');

let form = null;
const wall = (page) => `/profiles/${P.steamid}/images/?p=${page}&sort=newestfirst&view=grid`;
const parse = (html) => new DOMParser().parseFromString(html, 'text/html');
const formOf = (doc) => doc.querySelector('#BatchScreenshotManagement');
const read = async (page, address = wall) => {
  const res = await fetch(address(page), { cache: 'no-store' });
  if (res.status === 429) throw new Error('Steam is rate limiting requests. Wait a few minutes and try again.');
  if (!res.ok) throw new Error(`Steam did not show your artwork (${res.status}).`);
  return res.text();
};

if (P.kind === 'workshop') {
  const shop = (page) => `/profiles/${P.steamid}/myworkshopfiles/?browsefilter=myfiles&p=${page}&numperpage=30`;
  return { items: await readAllWalls((page) => read(page, shop), readShop, 30) };
}
if (!P.action) return { items: await readAllWalls(read) };

// The page this runs on usually has the form already.
form = formOf(document) || formOf(parse(await read(1)));
if (!form) throw new Error("Steam's artwork page has changed. Nothing was changed.");
const url = new URL(form.getAttribute('action'), location.href);
if (url.origin !== location.origin) throw new Error("Steam's artwork page has changed. Nothing was changed.");
const session = window.g_sessionID || (/sessionid=([^;]+)/.exec(document.cookie) || [])[1];
if (!session) throw new Error('Steam did not hand out a session.');

const post = async (to, body) => {
  const res = await fetch(to, { method: 'POST', body });
  if (res.status === 429) throw new Error('Steam is rate limiting requests. Wait a few minutes and try again.');
  if (!res.ok || res.url.includes('/login')) throw new Error(`Steam did not accept the change (${res.status}).`);
  return res.text();
};

const action = form.querySelector('#BatchScreenshotManagementAction');
let left = [];
for (let i = 0; i < P.ids.length; i += 50) {
  const ids = P.ids.slice(i, i + 50);
  const body = new URLSearchParams();
  for (const el of form.querySelectorAll('input[type=hidden][name]')) body.set(el.name, el.value);
  body.set(action?.name || 'action', P.action);
  body.set('sessionid', session);
  for (const id of ids) body.set(`screenshots[${id}]`, 'on');
  if (i) await sleep(500);
  // Steam answers with the list as it is now, so it need not be asked for again.
  const now = new Set(readWall(parse(await post(url, body))).map((item) => item.id));
  left.push(...ids.filter((id) => now.has(id)));
}
if (P.action !== 'delete') return { left: [] };

// The list can lag behind, so what is still there is asked again before anything is deleted one by one.
// Steam's open API has no such limit, but knows nothing about hidden artwork. For that the list is read once more.
const hidden = new Set(P.hidden);
const seen = left.filter((id) => !hidden.has(id));
if (!seen.length && !hidden.size) return { left: [] };
await sleep(1000);
let queue = [];
let unsure = false;
if (seen.length) {
  const about = new URLSearchParams({ itemcount: seen.length });
  seen.forEach((id, i) => about.set(`publishedfileids[${i}]`, id));
  const known = await fetch('https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/', { method: 'POST', body: about })
    .then((res) => res.json()).catch(() => null);
  const list = known?.response?.publishedfiledetails;
  const there = list && new Set(list.filter((d) => d.result === 1).map((d) => d.publishedfileid));
  queue = there ? seen.filter((id) => there.has(id)) : seen;
}
if (hidden.size) {
  const items = await readAllWalls(read).catch(() => null);
  if (items) queue.push(...items.map((item) => item.id).filter((id) => hidden.has(id)));
  else unsure = true;
}

// The call behind the Delete button on an item's own page.
const failed = [];
const one = async () => {
  for (let id; (id = queue.shift()); )
    await post('/sharedfiles/delete', new URLSearchParams({ id, appid: P.apps[id] || '767', file_type: 3, sessionid: session }))
      .catch(() => failed.push(id));
};
await Promise.all([one(), one(), one()]);
// The app checks the public ones itself. Only the hidden ones have to be reported.
return { left: failed.filter((id) => hidden.has(id)), unsure };
