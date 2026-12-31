//! Public Steam data. No API key and no login are needed for anything here.

use crate::store;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use ureq::Agent;

pub type Res<T> = Result<T, String>;

pub const UA: &str = concat!(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Ashwing/",
    env!("CARGO_PKG_VERSION")
);

fn build(redirects: u32) -> Agent {
    Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .https_only(true)
        .user_agent(UA)
        .max_redirects(redirects)
        .max_redirects_will_error(false)
        .http_status_as_error(false)
        .timeout_connect(Some(Duration::from_secs(10)))
        .timeout_global(Some(Duration::from_secs(120)))
        .build()
        .new_agent()
}

pub fn agent() -> &'static Agent {
    static A: OnceLock<Agent> = OnceLock::new();
    A.get_or_init(|| build(8))
}

/// An agent that reports a redirect instead of following it.
pub fn agent_no_redirect() -> &'static Agent {
    static A: OnceLock<Agent> = OnceLock::new();
    A.get_or_init(|| build(0))
}

pub fn get(url: &str, limit: u64) -> Res<Vec<u8>> {
    // A connection that went quiet can fail on first use, which says nothing about Steam.
    let secs = if limit > 64 << 20 { 300 } else { 30 };
    let ask = || agent().get(url).config().timeout_global(Some(Duration::from_secs(secs))).build().call();
    let mut res = ask()
        .or_else(|_| {
            std::thread::sleep(Duration::from_millis(700));
            ask()
        })
        .map_err(|e| format!("Steam could not be reached. Check your connection. ({e})"))?;
    let status = res.status().as_u16();
    if status == 429 {
        return Err(RATE_LIMIT.into());
    }
    if status >= 400 {
        return Err(format!("The server answered with HTTP {status}."));
    }
    res.body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|e| format!("Network error: {e}"))
}

pub const RATE_LIMIT: &str = "Steam is rate limiting requests. Wait a minute and try again.";

/// Until when steamcommunity.com is left alone after it refused a request, and how often in a row.
/// Asking again too early only makes it last longer. The limit counts all of its pages together.
static LIMITED: Mutex<(Option<Instant>, u64)> = Mutex::new((None, 0));

/// Notes that Steam refused a page, here or in the Steam window.
pub fn limited() {
    if let Ok(mut l) = LIMITED.lock() {
        l.1 = (l.1 + 1).min(3);
        l.0 = Some(Instant::now() + Duration::from_secs(60 * l.1));
    }
}

/// Seconds until steamcommunity.com may be asked again.
pub fn wait() -> u64 {
    let until = LIMITED.lock().ok().and_then(|l| l.0);
    until.map_or(0, |t| t.saturating_duration_since(Instant::now()).as_secs())
}

/// Like `get`, for the pages of steamcommunity.com.
fn community(url: &str, limit: u64) -> Res<Vec<u8>> {
    if wait() > 0 {
        return Err(RATE_LIMIT.into());
    }
    let result = get(url, limit);
    match &result {
        Ok(_) => {
            if let Ok(mut l) = LIMITED.lock() {
                *l = (None, 0);
            }
        }
        Err(e) if e == RATE_LIMIT => limited(),
        Err(_) => {}
    }
    result
}

pub fn encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub fn decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3])
                .ok()
                .and_then(|h| u8::from_str_radix(h, 16).ok());
            if let Some(b) = hex {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

const BASE_ID: u64 = 76_561_197_960_265_728;

/// Turns whatever the user typed (link, custom name, any SteamID format) into a profile path.
pub fn profile_path(input: &str) -> Res<String> {
    let mut s = input.trim();
    if let Some(i) = s.find("steamcommunity.com/") {
        s = &s[i + "steamcommunity.com/".len()..];
    }
    let s = s.split(['?', '#']).next().unwrap_or("").trim_matches('/');
    let bad = || "That does not look like a Steam profile.".to_string();
    let mut parts = s.split('/');
    let first = parts.next().unwrap_or("");
    let (kind, value) = match (first, parts.next()) {
        ("id", Some(v)) => ("id", v.to_string()),
        ("profiles", Some(v)) => ("profiles", v.to_string()),
        (_, Some(_)) => return Err(bad()),
        (v, None) => {
            if v.len() == 17 && v.starts_with("7656") && v.bytes().all(|b| b.is_ascii_digit()) {
                ("profiles", v.to_string())
            } else if let Some(n) = v.strip_prefix("[U:1:").and_then(|r| r.strip_suffix(']')) {
                let id: u32 = n.parse().map_err(|_| bad())?;
                ("profiles", (BASE_ID + id as u64).to_string())
            } else if v.to_ascii_uppercase().starts_with("STEAM_") {
                let n: Vec<u32> = v[6..].split(':').filter_map(|x| x.parse().ok()).collect();
                if n.len() != 3 {
                    return Err(bad());
                }
                ("profiles", (BASE_ID + n[2] as u64 * 2 + n[1] as u64).to_string())
            } else {
                ("id", v.to_string())
            }
        }
    };
    if value.is_empty() {
        return Err(bad());
    }
    Ok(format!("{kind}/{}", encode(&value)))
}

/// The showcases an account shows, in order, and which extra ones it has bought. Public data.
pub fn showcases(steamid: &str) -> Res<Value> {
    let url = format!(
        "https://api.steampowered.com/IPlayerService/GetProfileCustomization/v1/?steamid={steamid}&include_purchased_customizations=true"
    );
    let v: Value = serde_json::from_slice(&get(&url, 8 << 20)?).map_err(|e| e.to_string())?;
    let r = &v["response"];
    let id = |v: &Value| v.as_str().unwrap_or("0").to_string();
    let list = |key: &str| r[key].as_array().cloned().unwrap_or_default();
    let current: Vec<Value> = list("customizations")
        .iter()
        .filter(|c| c["active"] == true)
        .map(|c| {
            let slots = c["slots"].as_array().cloned().unwrap_or_default();
            let files: Vec<String> = slots.iter().filter_map(|s| s["publishedfileid"].as_str()).map(String::from).collect();
            // What each place of the showcase holds, for changing single ones.
            let slots: Vec<Value> = slots
                .iter()
                .map(|s| {
                    json!({
                        "slot": s["slot"].as_u64().unwrap_or(0),
                        "appid": s["appid"].as_u64().unwrap_or(0).to_string(),
                        "id": id(&s["publishedfileid"]),
                        "title": s["title"].as_str().unwrap_or(""),
                        "text": s["notes"].as_str().unwrap_or(""),
                    })
                })
                .collect();
            json!({ "type": c["customization_type"], "purchase": id(&c["purchaseid"]), "files": files, "slots": slots, "level": c["level"].as_u64().unwrap_or(1) })
        })
        .collect();
    let purchased: Vec<Value> = list("purchased_customizations")
        .iter()
        .map(|c| json!({ "type": c["customization_type"], "purchase": id(&c["purchaseid"]) }))
        .collect();
    Ok(json!({
        "slots": r["slots_available"].as_u64().unwrap_or(0),
        "current": current,
        "purchased": purchased,
    }))
}

/// Names and pictures of games, by app id. Not part of the community's request limit.
pub fn apps(ids: &[String]) -> Res<Vec<Value>> {
    let mut out = Vec::new();
    for ids in ids.chunks(80) {
        let ids: Vec<Value> = ids.iter().filter_map(|i| i.parse::<u32>().ok()).map(|i| json!({ "appid": i })).collect();
        let input = json!({
            "ids": ids,
            "context": { "language": "english", "country_code": "US" },
            "data_request": { "include_assets": true },
        });
        let url = format!("https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json={}", encode(&input.to_string()));
        let v: Value = serde_json::from_slice(&get(&url, 8 << 20)?).map_err(|_| "Steam sent an unreadable answer.")?;
        for item in v["response"]["store_items"].as_array().into_iter().flatten() {
            let (path, file) = (item["assets"]["asset_url_format"].as_str(), item["assets"]["small_capsule"].as_str());
            if let (Some(path), Some(file), Some(app)) = (path, file, item["appid"].as_u64()) {
                out.push(json!({
                    "appid": app.to_string(),
                    "name": item["name"],
                    "image": format!("https://shared.fastly.steamstatic.com/store_item_assets/{}", path.replace("${FILENAME}", file)),
                }));
            }
        }
    }
    Ok(out)
}

/// What Steam shows everybody about uploaded items: {id, public, gone, image, title, creator, appid}. This server is
/// not part of the community site's limit, and one request answers for up to 100 items.
pub fn details(ids: &[String]) -> Res<Vec<Value>> {
    let mut out = Vec::new();
    for ids in ids.chunks(100) {
        let mut form = format!("itemcount={}", ids.len());
        for (i, id) in ids.iter().enumerate() {
            form += &format!("&publishedfileids%5B{i}%5D={}", encode(id));
        }
        let mut res = agent()
            .post("https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/")
            .config()
            .timeout_global(Some(Duration::from_secs(30)))
            .build()
            .header("Content-Type", "application/x-www-form-urlencoded")
            .send(form)
            .map_err(|e| format!("Steam could not be reached. Check your connection. ({e})"))?;
        let data = res.body_mut().read_to_vec().map_err(|e| e.to_string())?;
        let v: Value = serde_json::from_slice(&data).map_err(|_| "Steam sent an unreadable answer.")?;
        for d in v["response"]["publishedfiledetails"].as_array().into_iter().flatten() {
            out.push(json!({
                "id": d["publishedfileid"],
                "public": d["result"] == 1 && d["visibility"].as_i64().unwrap_or(0) == 0,
                "gone": d["result"] == 9,
                "image": d["preview_url"].as_str().unwrap_or(""),
                "title": d["title"].as_str().unwrap_or(""),
                "creator": d["creator"].as_str().unwrap_or(""),
                "appid": d["consumer_app_id"].as_u64().unwrap_or(0).to_string(),
            }));
        }
    }
    Ok(out)
}

/// Whether an uploaded item was clearly removed from Steam. When in doubt the answer is no, because
/// uploading the same image twice is worse.
pub fn file_gone(id: &str) -> bool {
    details(&[id.to_string()]).is_ok_and(|l| l.first().is_some_and(|d| d["gone"] == true))
}

/// Something fetched earlier: its data, its age in seconds, and whether newer data could not be had.
struct Kept {
    data: Vec<u8>,
    age: u64,
    stale: bool,
}

/// Fetches once and keeps the answer on this computer. Steam allows only about 15 profile pages in a
/// short time, so a kept copy is used until `fresh` data is really needed, and also when Steam refuses.
fn keep(key: &str, fresh: bool, fetch: impl FnOnce() -> Res<Vec<u8>>) -> Res<Kept> {
    let path = store::sub("cache").join(store::hash(key.as_bytes()));
    let old = || {
        let data = std::fs::read(&path).ok()?;
        let age = std::fs::metadata(&path).ok()?.modified().ok()?.elapsed().map_or(0, |d| d.as_secs());
        Some((data, age))
    };
    if !fresh {
        if let Some((data, age)) = old() {
            return Ok(Kept { data, age, stale: false });
        }
    }
    match fetch() {
        Ok(data) => {
            let _ = store::write_atomic(&path, &data);
            Ok(Kept { data, age: 0, stale: false })
        }
        Err(e) => old().map(|(data, age)| Kept { data, age, stale: true }).ok_or(e),
    }
}

fn profile_page(path: &str) -> Res<String> {
    let page = community(&format!("https://steamcommunity.com/{path}/?l=english"), 16 << 20)?;
    Ok(String::from_utf8_lossy(&page).into_owned())
}

/// Reads who a profile page belongs to.
fn describe(html: &str) -> Res<Value> {
    let data = html
        .split_once("g_rgProfileData = ")
        .and_then(|(_, rest)| serde_json::Deserializer::from_str(rest).into_iter::<Value>().next()?.ok())
        .ok_or("No Steam profile was found at that address.")?;
    let avatar = html
        .match_indices("https://avatars.")
        .filter_map(|(i, _)| html[i..].split(['"', '\'', ' ']).next())
        .find(|url| url.ends_with("_full.jpg"))
        .unwrap_or("");
    Ok(json!({
        "steamid": data["steamid"].as_str().filter(|v| v.len() == 17).ok_or("No Steam profile was found at that address.")?,
        "name": data["personaname"],
        "avatar": avatar,
        "privacy": if html.contains("profile_private_info") { "private" } else { "public" },
    }))
}

/// A profile with everything the preview needs. Comes from the kept copy unless `fresh` is set.
pub fn profile(input: &str, fresh: bool) -> Res<Value> {
    let path = profile_path(input)?;
    // Custom names are kept separately, so both ways to write an address share one copy.
    let name = store::sub("cache").join(store::hash(format!("name {}", path.to_lowercase()).as_bytes()));
    let id = match path.strip_prefix("profiles/") {
        Some(id) => Some(id.to_string()),
        None => std::fs::read_to_string(&name).ok(),
    };
    let key = |id: &str| format!("profile {id}");
    let miss = || Err(String::new());

    let kept = id.as_ref().filter(|_| !fresh).and_then(|id| keep(&key(id), false, miss).ok());
    let kept = match kept {
        Some(k) => k,
        None => {
            let loaded = profile_page(&path).and_then(|html| {
                let mut v = describe(&html)?;
                v["html"] = json!(html);
                Ok(v)
            });
            match (loaded, id) {
                (Ok(mut v), _) => {
                    let id = v["steamid"].as_str().unwrap_or("").to_string();
                    v["showcases"] = showcases(&id).unwrap_or(Value::Null);
                    if !path.starts_with("profiles/") {
                        let _ = store::write_atomic(&name, id.as_bytes());
                    }
                    keep(&key(&id), true, || Ok(v.to_string().into_bytes()))?
                }
                (Err(e), Some(id)) => keep(&key(&id), true, || Err(e))?,
                (Err(e), None) => return Err(e),
            }
        }
    };
    let mut v: Value = serde_json::from_slice(&kept.data).map_err(|e| e.to_string())?;
    // Also asked again for copies kept by an older version, which know less about each showcase.
    let old = v["showcases"]["current"].as_array().is_some_and(|l| l.iter().any(|c| c["slots"].is_null()));
    if old || v["showcases"].is_null() {
        // This list comes from another server without that limit, so a failure is not kept.
        v["showcases"] = showcases(v["steamid"].as_str().unwrap_or("")).unwrap_or(Value::Null);
    }
    v["age"] = json!(kept.age);
    v["stale"] = json!(kept.stale);
    v["wait"] = json!(wait());
    Ok(v)
}

/// Mini profile data of an account, for the hover card preview.
pub fn miniprofile(steamid: &str, fresh: bool) -> Res<Vec<u8>> {
    let id: u64 = steamid.parse().map_err(|_| "Bad SteamID")?;
    let account = id.checked_sub(BASE_ID).ok_or("Bad SteamID")?;
    let url = format!("https://steamcommunity.com/miniprofile/{account}/json");
    Ok(keep(&format!("mini {id}"), fresh, || community(&url, 1 << 20))?.data)
}

/// One page of the public "Artwork" or "Workshop items" list of an account.
pub fn uploads(steamid: &str, page: u32, workshop: bool) -> Res<Vec<u8>> {
    if steamid.len() != 17 || !steamid.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Bad SteamID".into());
    }
    let list = if workshop {
        format!("myworkshopfiles/?p={page}&numperpage=30")
    } else {
        format!("images/?p={page}&sort=newestfirst&view=grid")
    };
    community(&format!("https://steamcommunity.com/profiles/{steamid}/{list}"), 16 << 20)
}

/// Sends a file to the storage address Steam handed out for it.
pub fn store_file(place: &Value, data: &[u8]) -> Res<()> {
    let host = place["host"].as_str().unwrap_or("");
    let path = place["path"].as_str().unwrap_or("");
    if place["https"] != true || !is_steam_storage(host) || !path.starts_with('/') {
        return Err(format!("Steam sent an unexpected upload address ({host})."));
    }
    let mut req = agent_no_redirect().put(format!("https://{host}{path}"));
    for h in place["headers"].as_array().into_iter().flatten() {
        let (name, value) = (h[0].as_str().unwrap_or(""), h[1].as_str().unwrap_or(""));
        if !name.is_empty() && !name.eq_ignore_ascii_case("host") && !name.eq_ignore_ascii_case("content-length") {
            req = req.header(name, value);
        }
    }
    let status = req.send(data).map_err(|e| format!("Steam's storage could not be reached. ({e})"))?.status().as_u16();
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(format!("Steam's storage refused the image (HTTP {status})."))
    }
}

/// Steam keeps uploads with Google, Amazon or Azure, always in a place named "steamcloud...".
fn is_steam_storage(host: &str) -> bool {
    host.starts_with("steamcloud")
        && host.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.')
        && [".storage.googleapis.com", ".amazonaws.com", ".blob.core.windows.net"].iter().any(|end| host.ends_with(end))
}

/// Points Shop catalogue. `class`: 3 background, 13 mini background, 14 frame, 15 animated avatar.
/// `filter`: 0 all, 1 animated, 2 still, 4 tiled.
pub fn items(class: u32, filter: u32, search: &str, cursor: &str) -> Res<Vec<u8>> {
    let mut url = format!(
        "https://api.steampowered.com/ILoyaltyRewardsService/QueryRewardItems/v1/?language=english&count=48&community_item_classes%5B0%5D={class}"
    );
    if filter > 0 {
        url += &format!("&filters%5B0%5D={filter}");
    }
    if !search.is_empty() {
        url += &format!("&search_term={}", encode(search));
    }
    if !cursor.is_empty() {
        url += &format!("&cursor={}", encode(cursor));
    }
    // The catalogue hardly changes, so each page is asked for once per start.
    static SEEN: Mutex<BTreeMap<String, Vec<u8>>> = Mutex::new(BTreeMap::new());
    if let Some(data) = SEEN.lock().ok().and_then(|m| m.get(&url).cloned()) {
        return Ok(data);
    }
    let data = get(&url, 8 << 20)?;
    if let Ok(mut m) = SEEN.lock() {
        m.insert(url, data.clone());
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_profile_page() {
        let html = r#"<img src="https://avatars.x/ab_full.jpg"><script>g_rgProfileData = {"url":"https:\/\/x\/","steamid":"76561197960287930","personaname":"Pl\u00e1yer \"x\"; y","summary":""};
            var a = 1;</script>"#;
        let v = describe(html).unwrap();
        assert_eq!(v["steamid"], "76561197960287930");
        assert_eq!(v["name"], "Pl\u{e1}yer \"x\"; y");
        assert_eq!(v["avatar"], "https://avatars.x/ab_full.jpg");
        assert_eq!(v["privacy"], "public");
        assert!(describe("<html>error</html>").is_err());
    }

    #[test]
    fn keeps_what_it_fetched() {
        let key = format!("test {}", std::process::id());
        let bad = || Err(RATE_LIMIT.to_string());
        assert!(keep(&key, false, bad).is_err());
        assert_eq!(keep(&key, false, || Ok(b"1".to_vec())).unwrap().data, b"1");
        assert_eq!(keep(&key, false, || panic!("asked again")).unwrap().data, b"1");
        let k = keep(&key, true, bad).unwrap();
        assert!(k.stale && k.data == b"1");
        assert_eq!(keep(&key, true, || Ok(b"2".to_vec())).unwrap().data, b"2");
    }

    #[test]
    fn storage_addresses() {
        assert!(is_steam_storage("steamcloud-us-west1.storage.googleapis.com"));
        assert!(is_steam_storage("steamcloudsyd2.blob.core.windows.net"));
        assert!(!is_steam_storage("steamcloud.example.com"));
        assert!(!is_steam_storage("steamcloud@evil.com/.amazonaws.com"));
        assert!(!is_steam_storage("evil.storage.googleapis.com"));
    }

    #[test]
    fn addresses() {
        let ok = |s: &str, want: &str| assert_eq!(profile_path(s).unwrap(), want, "{s}");
        ok("https://steamcommunity.com/id/example/?l=turkish", "id/example");
        ok("steamcommunity.com/profiles/76561197960287930", "profiles/76561197960287930");
        ok("76561197960287930", "profiles/76561197960287930");
        ok("[U:1:22202]", "profiles/76561197960287930");
        ok("STEAM_0:0:11101", "profiles/76561197960287930");
        ok("  gaben ", "id/gaben");
        assert!(profile_path("").is_err());
        assert!(profile_path("https://steamcommunity.com/app/730").is_err());
        assert_eq!(decode(&encode("a b+ç/ü")), "a b+ç/ü");
    }

    #[test]
    fn oversized_account_ids_do_not_panic() {
        assert!(profile_path("[U:1:18446744073709551615]").is_err());
        assert!(profile_path("STEAM_0:1:18446744073709551615").is_err());
    }
}
