// Runs on steamcommunity.com while signed in. Sends a profile picture the way Steam's editor does.
const P = __PARAMS__;
// Empty means the page is not finished yet or the sign-in ran out, not that it is someone else.
for (let i = 0; i < 100 && !window.g_steamID; i++) await new Promise((r) => setTimeout(r, 100));
if (!window.g_steamID) throw new Error('Steam did not show who is signed in. Try again.');
if (String(window.g_steamID || '') !== P.steamid) throw new Error('A different account is signed in.');
const raw = atob(window.__rs.join(''));
delete window.__rs;
const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
const session = window.g_sessionID || (/sessionid=([^;]+)/.exec(document.cookie) || [])[1];
if (!session) throw new Error('Steam did not hand out a session.');

const body = new FormData();
for (const [name, value] of Object.entries({
  MAX_FILE_SIZE: bytes.length, type: 'player_avatar_image', sId: P.steamid, sessionid: session, doSub: 1, json: 1,
})) body.append(name, value);
body.append('avatar', new File([bytes], P.name, { type: P.mime }));
const res = await fetch('/actions/FileUploader', { method: 'POST', body });
const reply = await res.json().catch(() => null);
if (!res.ok || !reply?.success)
  throw new Error(reply?.message ? String(reply.message).replace(/<[^>]+>/g, ' ') : `Steam did not accept the picture (${res.status}).`);
return true;
