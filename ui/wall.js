'use strict';
// Reads Steam's "Artwork" and "Workshop items" pages. Shared by the app and by the script that runs in the Steam window.

function readWall(doc) {
  return [...doc.querySelectorAll('a.profile_media_item[data-publishedfileid]')].map((a) => {
    const style = a.querySelector('.imgWallItem')?.getAttribute('style') || '';
    return {
      id: a.dataset.publishedfileid,
      appid: a.dataset.appid,
      image: /url\(['"]?(https:[^'")?]+)/.exec(style)?.[1] || '',
      // Made with the 1000 x 1 trick, so Steam's own thumbnail is a thin line.
      long: Number(a.dataset.desiredAspect) > 100,
      title: a.querySelector('q')?.textContent.trim() || '',
    };
  });
}

/** The app that holds Workshop pieces made only for a profile. Everything else belongs to a real game. */
const PIECE_APP = '480';

function readShop(doc) {
  return [...doc.querySelectorAll('.workshopItem a.ugc[data-publishedfileid]')].map((a) => {
    const box = a.closest('.workshopItem');
    const src = a.querySelector('img.workshopItemPreviewImage')?.getAttribute('src') || '';
    return {
      id: a.dataset.publishedfileid,
      appid: a.dataset.appid,
      image: src.startsWith('https://') ? src.split('?')[0] : '',
      long: a.dataset.appid === PIECE_APP, // Strips, mostly much taller than wide.
      title: box.querySelector('.workshopItemTitle')?.textContent.trim() || '',
      app: box.querySelector('.workshopItemApp')?.textContent.trim() || '',
    };
  });
}

/** Everything in a list, page by page. `getPage` returns the HTML of one page. */
async function readAllWalls(getPage, read = readWall, full = 40) {
  const all = new Map();
  for (let page = 1; page <= 100; page++) {
    const before = all.size;
    const items = read(new DOMParser().parseFromString(await getPage(page), 'text/html'));
    for (const item of items) all.set(item.id, item);
    // Full artwork pages hold about 50, Workshop pages 30. Asking for a page that cannot exist only feeds Steam's rate limit.
    if (items.length < full || all.size === before) break;
  }
  return [...all.values()];
}
