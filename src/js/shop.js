// Lists the profile pieces of the signed-in account. Runs after session.js. Steam leaves them out of the
// Workshop page it shows to others, so they are asked for by name here.
const P = __PARAMS__;
const items = [];
for (let page = 1; page <= 20; page++) {
  const query = new URLSearchParams({ access_token: token, steamid: P.steamid, appid: 480, page, numperpage: 100, type: 'myfiles' });
  const res = await fetch(`${API}IPublishedFileService/GetUserFiles/v1/?${query}`);
  if (!res.ok) throw new Error(`Steam answered GetUserFiles with ${res.status}`);
  const list = (await res.json()).response?.publishedfiledetails || [];
  items.push(...list.filter((d) => (d.result ?? 1) === 1).map((d) => ({
    id: String(d.publishedfileid), appid: '480', image: d.preview_url || '', title: d.title || '', app: '', long: true,
  })));
  if (list.length < 100) break;
}
return { items };
