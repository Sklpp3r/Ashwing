'use strict';
// Reads Steam's "Artwork" page. Shared by the app and by the script that runs in the Steam window.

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

/** Every artwork, page by page. `getPage` returns the HTML of one page. */
async function readAllWalls(getPage) {
  const all = new Map();
  for (let page = 1; page <= 100; page++) {
    const before = all.size;
    const items = readWall(new DOMParser().parseFromString(await getPage(page), 'text/html'));
    for (const item of items) all.set(item.id, item);
    // Full pages hold about 50. Asking for a page that cannot exist only feeds Steam's rate limit.
    if (items.length < 40 || all.size === before) break;
  }
  return [...all.values()];
}
