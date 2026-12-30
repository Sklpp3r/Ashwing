// Lists the themes and game profiles this account can use. Runs after session.js.
const { profile_themes: list = [] } = await get('GetProfileThemesAvailable', {});
return {
  themes: list.map((t) => ({ id: t.theme_id || '', title: t.title || '' })),
  modifiers: (owned.profile_modifiers || []).map((o) => ({
    id: String(o.communityitemid),
    appid: Number(o.appid),
    type: Number(o.item_type),
    name: o.item_title || o.name || '',
    image: o.image_large || '',
    movie: o.movie_webm || o.movie_mp4 || '',
    tiled: !!o.tiled,
    colors: (o.profile_colors || []).map((c) => [c.style_name || '', c.color || '']),
  })),
};
