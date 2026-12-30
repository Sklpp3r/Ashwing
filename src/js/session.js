// Runs on steamcommunity.com while signed in, before equip.js or themes.js. Finds the access token of
// Steam's own page and reads what the account owns. The token never leaves this page.
const API = 'https://api.steampowered.com/';

const tokens = [];
const add = (t) => {
  if (typeof t === 'string' && t.length > 20 && !/\s/.test(t) && !tokens.includes(t)) tokens.push(t);
};
for (const value of Object.values(document.querySelector('#application_config')?.dataset || {})) {
  try {
    const data = JSON.parse(value);
    if (typeof data === 'string') add(data);
    else if (data) [data.token, data.webapi_token].forEach(add);
  } catch {}
}
try {
  add((await (await fetch('/chat/clientjstoken')).json()).token);
} catch {}
if (!tokens.length) throw new Error('Steam did not hand out an access token.');

let token = '';
const get = async (method, params, key = token) => {
  const query = new URLSearchParams({ ...params, access_token: key });
  const res = await fetch(`${API}IPlayerService/${method}/v1/?${query}`);
  if (!res.ok) throw new Error(`Steam answered ${method} with ${res.status}`);
  return (await res.json()).response || {};
};
const post = async (method, params, service = 'IPlayerService') => {
  const res = await fetch(`${API}${service}/${method}/v1/?${new URLSearchParams({ access_token: token })}`, {
    method: 'POST',
    body: new URLSearchParams(params),
  });
  if (!res.ok) throw new Error(`Steam answered ${method} with ${res.status}`);
};

let owned;
for (const key of tokens) {
  try {
    owned = await get('GetProfileItemsOwned', { language: 'english' }, key);
    token = key;
    break;
  } catch {}
}
if (!token) throw new Error('Steam refused access to the item list.');
