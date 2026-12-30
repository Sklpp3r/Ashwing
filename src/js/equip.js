// Runs on steamcommunity.com while signed in. Equips items the account already owns through the
// same Web API calls Steam's profile editor makes. See session.js.
const P = __PARAMS__;
const KINDS = {
  background: ['profile_backgrounds', 'SetProfileBackground', 'profile_background'],
  mini: ['mini_profile_backgrounds', 'SetMiniProfileBackground', 'mini_profile_background'],
  frame: ['avatar_frames', 'SetAvatarFrame', 'avatar_frame'],
  avatar: ['animated_avatars', 'SetAnimatedAvatar', 'animated_avatar'],
};
const done = [];
const missing = [];
const failed = [];
const expected = {};

// Of a game profile only the theme is wanted. If turning it on swaps other items, they are put back.
const setModifier = (item, on) =>
  post('ActivateProfileModifierItem', { appid: item.appid, communityitemid: item.communityitemid, activate: on ? 'true' : 'false' }, 'IQuestService');
if (P.modifier) {
  const item = (owned.profile_modifiers || []).find((o) => String(o.communityitemid) === P.modifier.id
    || (Number(o.appid) === P.modifier.appid && Number(o.item_type) === P.modifier.type));
  try {
    if (!item) missing.push('modifier');
    else {
      const look = () => get('GetProfileItemsEquipped', { steamid: P.steamid, language: 'english' });
      const before = await look();
      await setModifier(item, true);
      const after = await look();
      for (const [kind, [, method, key]] of Object.entries(KINDS)) {
        const [was, is] = [before, after].map((x) => String(x[key]?.communityitemid || '0'));
        if (was !== is && !P.items[kind]) await post(method, { communityitemid: was });
      }
      expected.modifier = ['profile_modifier', String(item.communityitemid)];
    }
  } catch (e) {
    failed.push(`theme: ${e.message}`);
  }
}

for (const [kind, want] of Object.entries(P.items)) {
  const [list, method, equippedKey] = KINDS[kind];
  if (want === 'none') {
    try {
      await post(method, { communityitemid: '0' });
      done.push(kind);
    } catch (e) {
      failed.push(`${kind}: ${e.message}`);
    }
    continue;
  }
  const item = (owned[list] || []).find(
    (o) =>
      (Number(o.appid) === want.appid && Number(o.item_type) === want.type) ||
      (want.image && String(o.image_large || '').endsWith(want.image))
  );
  if (!item) {
    missing.push(kind);
    continue;
  }
  try {
    await post(method, { communityitemid: item.communityitemid });
    expected[kind] = [equippedKey, String(item.communityitemid)];
  } catch (e) {
    failed.push(`${kind}: ${e.message}`);
  }
}

if (P.theme !== null) {
  try {
    // A game profile hides the theme, so it has to go first.
    const { profile_modifier: active } = await get('GetProfileItemsEquipped', { steamid: P.steamid, language: 'english' });
    if (active?.communityitemid) await setModifier(active, false);
    await post('SetProfileTheme', { theme_id: P.theme });
    done.push('theme');
  } catch (e) {
    failed.push(`theme: ${e.message}`);
  }
}

// Read back what is equipped instead of trusting the calls above.
if (Object.keys(expected).length) {
  const now = await get('GetProfileItemsEquipped', { steamid: P.steamid, language: 'english' });
  for (const [kind, [key, id]] of Object.entries(expected)) {
    if (String(now[key]?.communityitemid) === id) done.push(kind);
    else failed.push(`${kind}: Steam did not keep the change`);
  }
}
return { done, missing, failed };
