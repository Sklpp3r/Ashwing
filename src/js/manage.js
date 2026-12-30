// Runs on steamcommunity.com while signed in. Lists the account's artwork, hidden ones included, and
// changes the chosen ones with the same form Steam's own "manage" view sends.
const P = __PARAMS__;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Empty means the page is not finished yet or the sign-in ran out, not that it is someone else.
for (let i = 0; i < 100 && !window.g_steamID; i++) await new Promise((r) => setTimeout(r, 100));
if (!window.g_steamID) throw new Error('Steam did not show who is signed in. Try again.');
if (String(window.g_steamID || '') !== P.steamid) throw new Error('A different account is signed in.');

let form = null;
const list = () =>
  readAllWalls(async (page) => {
    const res = await fetch(`/profiles/${P.steamid}/images/?p=${page}&sort=newestfirst&view=grid`, { cache: 'no-store' });
    if (res.status === 429) throw new Error('Steam is rate limiting requests. Wait a few minutes and try again.');
    if (!res.ok) throw new Error(`Steam did not show your artwork (${res.status}).`);
    const html = await res.text();
    if (page === 1) form = new DOMParser().parseFromString(html, 'text/html').querySelector('#BatchScreenshotManagement');
    return html;
  });

let items = await list();
if (!P.action) return { items };

const mine = new Set(items.map((i) => i.id));
const appOf = new Map(items.map((i) => [i.id, i.appid]));
const ids = P.ids.filter((id) => mine.has(id));
const session = window.g_sessionID || (/sessionid=([^;]+)/.exec(document.cookie) || [])[1];
if (!session) throw new Error('Steam did not hand out a session.');

const post = async (url, body) => {
  const res = await fetch(url, { method: 'POST', body });
  if (!res.ok || res.url.includes('/login')) throw new Error(`Steam did not accept the change (${res.status}).`);
};

if (!ids.length) throw new Error('Steam does not list these artworks any more. Refresh the list.');
{
  if (!form) throw new Error("Steam's artwork page has changed. Nothing was changed.");
  const url = new URL(form.getAttribute('action'), location.href);
  if (url.origin !== location.origin) throw new Error("Steam's artwork page has changed. Nothing was changed.");
  const action = form.querySelector('#BatchScreenshotManagementAction');
  for (let i = 0; i < ids.length; i += 50) {
    const body = new URLSearchParams();
    for (const el of form.querySelectorAll('input[type=hidden][name]')) body.set(el.name, el.value);
    body.set(action?.name || 'action', P.action);
    body.set('sessionid', session);
    for (const id of ids.slice(i, i + 50)) body.set(`screenshots[${id}]`, 'on');
    if (i) await sleep(1500);
    await post(url, body);
  }
}
if (P.action !== 'delete') return { items };

const left = () => ids.filter((id) => items.some((i) => i.id === id));
// Steam took the request. If the list cannot be read right now, that is no failed deletion.
const unread = () => ({ items: items.filter((i) => !ids.includes(i.id)), left: [], unsure: true });
let blocked = false;
const recheck = async () => {
  for (const wait of [1500, 4000]) {
    await sleep(wait);
    try {
      items = await list();
    } catch {
      blocked = true;
      return;
    }
    if (!left().length) return;
  }
};
await recheck();
if (blocked) return unread();
if (left().length) {
  // The call behind the Delete button on an item's own page.
  for (const id of left())
    await post('/sharedfiles/delete', new URLSearchParams({ id, appid: appOf.get(id) || '767', file_type: 3, sessionid: session }))
      .catch(() => {}); // Fails for one that is already gone; the list below decides.
  await recheck();
  if (blocked) return unread();
}
return { items, left: left() };
