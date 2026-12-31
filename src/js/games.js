// Lists the games of the signed-in account, most played first. Runs after session.js.
const { games = [] } = await get('GetOwnedGames', {
  steamid: String(window.g_steamID), include_appinfo: true, include_played_free_games: true, language: 'english',
});
return games.sort((a, b) => (b.playtime_forever || 0) - (a.playtime_forever || 0)).map((g) => ({ appid: String(g.appid), name: g.name || String(g.appid) }));
