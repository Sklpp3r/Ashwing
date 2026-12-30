// Runs on the user's own profile, opened the way the Points Shop previews a game profile on it, and
// reads the colours Steam gives the page. Nothing is changed on the account.
const P = __PARAMS__;
for (let i = 0; i < 30 && !window.g_steamID; i++) await new Promise((r) => setTimeout(r, 100));
if (String(window.g_steamID || '') !== P.steamid) return { signed: false };
const style = getComputedStyle(document.body);
const names = ['--gradient-right', '--gradient-left', '--gradient-background', '--gradient-background-right',
  '--gradient-background-left', '--color-showcase-header', '--gradient-showcase-header-left',
  '--btn-background', '--btn-background-hover', '--btn-outline'];
return {
  signed: true,
  theme: ([...document.body.classList].find((c) => c.endsWith('Theme')) || '').replace(/Theme$/, ''),
  colors: names.map((n) => [n, style.getPropertyValue(n).trim()]).filter(([, value]) => value),
};
