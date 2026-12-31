//! Drives a real Steam page in its own WebView2 window. The user signs in on Steam's own login
//! page; the cookies stay in a local browser profile and this program never sees the password.

use crate::{net::Res, store, Ev, SteamCmd};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    hash::{BuildHasher, Hasher},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{Receiver, RecvTimeoutError},
        Arc,
    },
    time::{Duration, Instant},
};
use tao::event_loop::EventLoopProxy;

pub enum Signal {
    Loaded(String),
    Message(String),
    /// The user closed the Steam window.
    Closed,
    Opened,
    /// The Steam window could not be made.
    Failed,
}

pub struct Session {
    pub proxy: EventLoopProxy<Ev>,
    pub rx: Receiver<Signal>,
    pub cancel: Arc<AtomicBool>,
    /// A page that finished loading while something else was being waited for.
    pub loaded: RefCell<Option<String>>,
    /// The step shown now, to show it again after a wait.
    pub last: RefCell<(String, String)>,
}

#[derive(Deserialize)]
pub struct Plan {
    steamid: String,
    items: Value,
    /// The user's own profile picture, a file in the media folder.
    picture: Option<String>,
    showcases: Vec<Showcase>,
    #[serde(rename = "placeShowcases")]
    place: bool,
    visibility: i32,
    /// The user ticked "I made this or may upload it".
    certified: bool,
}

#[derive(Deserialize)]
struct Showcase {
    existing: Option<usize>,
    /// Changes to one that is already on the profile: its full new content.
    #[serde(default)]
    edit: Value,
    #[serde(rename = "type", default)]
    kind: u32,
    #[serde(default)]
    files: Vec<PlanFile>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    text: String,
}

/// What is known before the files are built.
#[derive(Deserialize)]
pub struct Start {
    steamid: String,
    /// Showcase types on the profile when the user designed this, to notice changes made since.
    existing: Vec<u32>,
    place: bool,
}

/// A change to several artworks at once. Without an action it only lists them.
#[derive(Deserialize)]
pub struct Manage {
    steamid: String,
    /// "workshop", or artwork when empty.
    #[serde(default)]
    kind: String,
    /// How many Workshop items the profile counts.
    #[serde(default)]
    total: usize,
    action: Option<String>,
    #[serde(default)]
    ids: Vec<String>,
    /// The app each one belongs to, by id.
    #[serde(default)]
    apps: std::collections::BTreeMap<String, String>,
    /// The ones only the account itself can see.
    #[serde(default)]
    hidden: Vec<String>,
}

/// Artwork uploaded from the Artwork tab, without placing it anywhere.
#[derive(Deserialize)]
pub struct Batch {
    steamid: String,
    files: Vec<PlanFile>,
    visibility: i32,
    /// Keep the full height, for artwork made for a profile.
    long: bool,
    certified: bool,
}

#[derive(Deserialize)]
struct PlanFile {
    #[serde(default)]
    slot: u32,
    file: String,
    title: String,
}

/// Uploads made since the program started, by prepared file. File names contain a hash of the
/// content, so the same image is recognised again and a retry skips what already went up.
static SENT: std::sync::Mutex<std::collections::BTreeMap<String, (String, Instant)>> =
    std::sync::Mutex::new(std::collections::BTreeMap::new());

fn sent(file: &str, visibility: i32) -> Option<String> {
    let known = SENT.lock().ok()?.get(file).cloned();
    if let Some((id, at)) = &known {
        if at.elapsed() < Duration::from_secs(600) {
            return Some(id.clone());
        }
    }
    let id = known.map(|k| k.0).or_else(|| store::uploads().into_iter().rev().find(|u| u.file == file).map(|u| u.id))?;
    // The user may have deleted it on Steam since. Only public items can be checked from outside.
    if visibility == 0 && crate::net::file_gone(&id) {
        forget(&id);
        return None;
    }
    SENT.lock().ok()?.insert(file.into(), (id.clone(), Instant::now()));
    Some(id)
}

fn remember(kind: &str, file: &str, id: &str) {
    if let Ok(mut map) = SENT.lock() {
        map.insert(file.into(), (id.into(), Instant::now()));
    }
    store::edit_uploads(|l| l.push(store::Upload { id: id.into(), kind: kind.into(), file: file.into() }));
}

/// Forgets an upload the user removed.
pub fn forget(id: &str) {
    if let Ok(mut map) = SENT.lock() {
        map.retain(|_, v| v.0 != id);
    }
    store::edit_uploads(|l| l.retain(|u| u.id != id));
}

/// Set while the Steam window has a usable Steam page open, or on its way, that the next job can start from.
pub static WARM: AtomicBool = AtomicBool::new(false);
/// Shows who is signed in. Not the profile itself, because Steam limits how often that is opened.
pub const ACCOUNT_PAGE: &str = "https://steamcommunity.com/my/images/";
/// The list that also holds the form for deleting several at once.
pub const WALL_PAGE: &str = "https://steamcommunity.com/my/images/?p=1&sort=newestfirst&view=grid";
pub const SHOWCASE_PAGE: &str = "https://steamcommunity.com/my/edit/showcases";
const CANCELLED: &str = "Cancelled";
const MY_WORKSHOP: u32 = 12;

fn nonce() -> String {
    // RandomState is seeded from the operating system's random source.
    let mut out = String::new();
    for _ in 0..2 {
        let h = std::collections::hash_map::RandomState::new().build_hasher();
        out += &format!("{:016x}", h.finish());
    }
    out
}

fn base64(data: &[u8]) -> String {
    const SET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= c.len() {
                out.push(SET[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

enum Page {
    Ready(String),
    /// Steam answered with its "too many requests" page.
    Limited,
    /// Nothing came at all.
    Silent,
}

impl Session {
    fn ui(&self, message: Value) {
        let _ = self.proxy.send_event(Ev::ui(message));
    }

    fn step(&self, key: &str, detail: impl Into<String>) {
        let detail = detail.into();
        self.ui(json!({ "ev": "step", "key": key, "detail": detail }));
        self.last.replace((key.into(), detail));
    }

    fn send(&self, cmd: SteamCmd) -> Res<()> {
        self.proxy.send_event(Ev::Steam(cmd)).map_err(|_| CANCELLED.to_string())
    }

    /// Next signal, or None once `until` has passed.
    fn next(&self, until: Instant) -> Res<Option<Signal>> {
        loop {
            if self.cancel.load(Ordering::Relaxed) {
                return Err(CANCELLED.into());
            }
            let now = Instant::now();
            if now >= until {
                return Ok(None);
            }
            match self.rx.recv_timeout((until - now).min(Duration::from_millis(200))) {
                Ok(Signal::Closed) => return Err(CANCELLED.into()),
                Ok(s) => return Ok(Some(s)),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Err(CANCELLED.into()),
            }
        }
    }

    fn wait_loaded(&self, secs: u64) -> Res<Option<String>> {
        if let Some(url) = self.loaded.take() {
            return Ok(Some(url));
        }
        let until = Instant::now() + Duration::from_secs(secs);
        while let Some(signal) = self.next(until)? {
            if let Signal::Loaded(url) = signal {
                return Ok(Some(url));
            }
        }
        Ok(None)
    }

    /// Makes sure the Steam window exists.
    fn open(&self) -> Res<()> {
        for _ in 0..8 {
            self.send(SteamCmd::Open)?;
            let until = Instant::now() + Duration::from_secs(20);
            loop {
                match self.next(until)? {
                    Some(Signal::Opened) => return Ok(()),
                    Some(Signal::Failed) | None => break,
                    Some(_) => {}
                }
            }
            self.pause(800)?;
        }
        Err("The Steam window could not be opened. Close Ashwing and start it again.".into())
    }

    /// Opens a page. Waits when Steam limits requests, and once starts over with a new window when
    /// the old one no longer reacts.
    fn goto(&self, url: &str) -> Res<String> {
        let mut renewed = false;
        for _ in 0..8 {
            match self.load(url)? {
                Page::Ready(url) => return Ok(url),
                Page::Limited => {
                    crate::net::limited();
                    self.ui(json!({ "ev": "step", "key": "limited", "detail": "" }));
                    self.pause(45_000)?;
                    let (key, detail) = self.last.borrow().clone();
                    self.ui(json!({ "ev": "step", "key": key, "detail": detail }));
                }
                Page::Silent if !renewed => {
                    renewed = true;
                    self.send(SteamCmd::Close)?;
                    self.pause(2000)?;
                    self.open()?;
                }
                Page::Silent => return Err("Steam's page did not load in time. Check your connection and try again.".into()),
            }
        }
        Err(crate::net::RATE_LIMIT.into())
    }

    fn load(&self, url: &str) -> Res<Page> {
        while self.rx.try_recv().is_ok() {}
        self.loaded.take();
        // The page being left may still report itself as ready, so it is marked to tell them apart.
        self.send(SteamCmd::Eval("window.__left=true".into()))?;
        self.send(SteamCmd::Nav(url.into()))?;
        let until = Instant::now() + Duration::from_secs(60);
        if self.wait_loaded(45)?.is_none() {
            return Ok(Page::Silent);
        }
        let js = "if(window.__left)return '';const t=document.body?document.body.innerText:'';\
                  return [location.href,t.length<3000&&/too many requests/i.test(t)]";
        while Instant::now() < until {
            match self.eval(js, 5) {
                Ok(Value::Array(page)) => {
                    self.loaded.take();
                    return Ok(match page[1] == true {
                        true => Page::Limited,
                        false => Page::Ready(page[0].as_str().unwrap_or("").into()),
                    });
                }
                Ok(_) => {
                    self.wait_loaded(2)?;
                }
                Err(e) if e == CANCELLED => return Err(e),
                Err(_) => self.pause(200)?,
            }
        }
        Ok(Page::Silent)
    }

    /// Runs an async function body in the page, once its own scripts have run, and returns its result.
    fn eval(&self, body: &str, secs: u64) -> Res<Value> {
        let id = nonce();
        self.send(SteamCmd::Eval(format!(
            "(async()=>{{const send=(ok,r)=>window.ipc.postMessage(JSON.stringify({{n:\"{id}\",ok,r}}));\
             for(let i=0;i<150&&document.readyState==='loading';i++)await new Promise(r=>setTimeout(r,100));\
             try{{const r=await(async()=>{{{body}\n}})();send(true,r===undefined?null:r)}}\
             catch(e){{send(false,String(e&&e.message||e))}}}})();"
        )))?;
        let mut until = Instant::now() + Duration::from_secs(secs);
        while let Some(signal) = self.next(until)? {
            let text = match signal {
                Signal::Message(text) => text,
                Signal::Loaded(url) => {
                    // Kept for the next wait_loaded. A new page also means the script is probably
                    // gone with the old one, so there is no point in waiting for it much longer.
                    self.loaded.replace(Some(url));
                    until = until.min(Instant::now() + Duration::from_secs(3));
                    continue;
                }
                _ => continue,
            };
            let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
            if v["n"] != id.as_str() {
                continue;
            }
            return if v["ok"] == true {
                Ok(v["r"].clone())
            } else {
                Err(v["r"].as_str().unwrap_or("Steam's page reported an error.").to_string())
            };
        }
        Err("Steam's page did not answer in time.".into())
    }

    /// Makes sure somebody is signed in and returns their SteamID64.
    pub fn sign_in(&self) -> Res<String> {
        self.sign_in_at(ACCOUNT_PAGE)
    }

    /// The same on a page the job needs anyway, which saves a request.
    fn sign_in_at(&self, page: &str) -> Res<String> {
        self.step("session", "");
        self.open()?;
        // The page may already be open or on its way, asked for while the user was still deciding.
        let mut url = String::new();
        if WARM.swap(false, Ordering::Relaxed) {
            // Either it is ready already, or it says so itself once it is (see READY in main.rs).
            match self.eval("return document.readyState!=='loading'?location.href:''", 1) {
                Ok(Value::String(open)) if open.starts_with("https://") => url = open,
                Err(e) if e == CANCELLED => return Err(e),
                _ => url = self.wait_loaded(20)?.unwrap_or_default(),
            }
            // Anything but a signed-in page is opened again the careful way.
            if !matches!(self.eval("return !!window.g_steamID", 5), Ok(Value::Bool(true))) {
                url.clear();
            }
        }
        if url.is_empty() {
            url = self.goto(page)?;
        }
        let mut shown = false;
        let until = Instant::now() + Duration::from_secs(600);
        loop {
            let path = url.split(['?', '#']).next().unwrap_or("");
            if path.starts_with("https://steamcommunity.com/") && !path.contains("/login") {
                let id = self.eval("return String(window.g_steamID||'')", 20).unwrap_or(Value::Null);
                if let Some(id) = id.as_str().filter(|s| s.len() == 17 && s.bytes().all(|b| b.is_ascii_digit())) {
                    if shown {
                        self.send(SteamCmd::Show(false))?;
                    }
                    self.ui(json!({ "ev": "signed_in", "steamid": id }));
                    return Ok(id.to_string());
                }
            }
            if !shown {
                self.step("login", "");
                self.send(SteamCmd::Show(true))?;
                shown = true;
            }
            let left = until.saturating_duration_since(Instant::now()).as_secs();
            url = self.wait_loaded(left)?.ok_or("Sign-in timed out.")?;
        }
    }

    /// Saves the page's structure next to the app's data after a step failed. Never fails itself.
    fn write_report(&self, step: &str, error: &str) {
        let page = match self.eval(include_str!("js/report.js"), 15) {
            Ok(Value::String(text)) => text,
            _ => "page could not be read".into(),
        };
        let text = format!(
            "Ashwing {}\nstep: {step}\nerror: {error}\n\n{page}\n",
            env!("CARGO_PKG_VERSION")
        );
        let _ = std::fs::write(store::sub("report").join("report.txt"), text);
    }

    /// Opens Steam's showcase page unless it is still open.
    fn show_showcases(&self) -> Res<()> {
        if self.eval("return location.pathname.includes('/edit/showcases')", 20)? != true {
            self.goto(SHOWCASE_PAGE)?;
        }
        Ok(())
    }

    /// Opens Steam's showcase page and checks that it can be filled in, without changing anything.
    fn check_page(&self, steamid: &str, info: &Value) -> Res<Value> {
        self.show_showcases()?;
        let params = json!({ "steamid": steamid, "info": info, "showcases": [], "dry": true });
        let js = include_str!("js/place.js").replacen("__PARAMS__", &params.to_string(), 1);
        let result = self.eval(&js, 60);
        result.inspect_err(|e| {
            if e != CANCELLED {
                self.write_report("check", e);
            }
        })
    }

    /// Gives a file to the open page, as base64 pieces in `window.__rs`.
    fn hand_over(&self, data: &[u8]) -> Res<()> {
        // Chunks are a multiple of 3 bytes, so their base64 can simply be joined.
        self.eval("window.__rs=[]", 20)?;
        for chunk in data.chunks(300_000) {
            self.eval(&format!("window.__rs.push(\"{}\")", base64(chunk)), 30)?;
        }
        Ok(())
    }

    /// Changes the profile picture. Needs a page of steamcommunity.com to be open.
    fn set_picture(&self, steamid: &str, name: &str) -> Res<()> {
        let path = crate::server::media_file(name).ok_or("The profile picture is missing. Choose it again.")?;
        let data = std::fs::read(&path).map_err(|e| e.to_string())?;
        self.hand_over(&data)?;
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("png");
        let params = json!({ "steamid": steamid, "name": format!("avatar.{ext}"), "mime": image_type(&path) });
        self.eval(&include_str!("js/avatar.js").replacen("__PARAMS__", &params.to_string(), 1), 60)?;
        Ok(())
    }

    fn upload_artwork(&self, file: &PlanFile, visibility: i32, long: bool) -> Res<String> {
        let path = crate::server::out_file(&file.file).ok_or("The prepared image is missing.")?;
        let data = std::fs::read(&path).map_err(|e| e.to_string())?;
        let url = self.goto("https://steamcommunity.com/sharedfiles/edititem/767/3/")?;
        if url.contains("/login") {
            return Err("Steam signed you out. Try again.".into());
        }
        self.hand_over(&data)?;
        let mime = image_type(&path);
        let params = json!({
            "name": file.file, "mime": mime, "title": file.title,
            "visibility": visibility, "long": long,
        });
        self.eval(&include_str!("js/upload.js").replacen("__PARAMS__", &params.to_string(), 1), 60)?;

        // Generous, because a slow connection needs minutes for 5 MB. The user can always cancel.
        let until = Instant::now() + Duration::from_secs(600);
        let mut unclear: Option<Instant> = None;
        let mut dialog: Option<(String, Instant)> = None;
        while Instant::now() < until {
            if let Some(url) = self.wait_loaded(4)? {
                if let Some(id) = file_id(&url) {
                    return Ok(id);
                }
                if !url.starts_with("https://steamcommunity.com/") {
                    let place = url.split(['?', '#']).next().unwrap_or("");
                    return Err(format!("Steam's upload server refused the file ({place})."));
                }
            }
            let state = match self.eval(include_str!("js/progress.js"), 15) {
                Ok(v) => v,
                Err(e) if e == CANCELLED => return Err(e),
                Err(_) => continue, // The page changed meanwhile; its address comes next.
            };
            if let Some(id) = state["url"].as_str().and_then(file_id) {
                return Ok(id);
            }
            // The marker is gone once the form has really been sent and a new page has loaded.
            if state["same"] != true {
                let text = state["text"].as_str().unwrap_or("");
                if !text.is_empty() {
                    return Err(text.to_string());
                }
                // Steam may still be on its way to the finished item.
                if unclear.get_or_insert_with(Instant::now).elapsed() > Duration::from_secs(15) {
                    return Err("Steam did not confirm the upload. Check your Artwork page before trying again.".into());
                }
                continue;
            }
            // A dialog can also be a progress window. It only counts as a refusal when it says so,
            // or when it just stays there waiting for an answer.
            let text = state["dialog"].as_str().unwrap_or("");
            if text.is_empty() {
                dialog = None;
            } else if state["refused"] == true {
                return Err(text.to_string());
            } else {
                match &dialog {
                    Some((known, since)) if known == text => {
                        if since.elapsed() > Duration::from_secs(45) {
                            return Err(text.to_string());
                        }
                    }
                    _ => dialog = Some((text.to_string(), Instant::now())),
                }
            }
        }
        Err("Steam did not finish the upload in time.".into())
    }

    fn sign_in_as(&self, steamid: &str) -> Res<()> {
        self.is_me(self.sign_in()?, steamid)
    }

    fn is_me(&self, id: String, steamid: &str) -> Res<()> {
        if id != steamid {
            return Err("You are signed in to a different account than the profile you loaded.".into());
        }
        Ok(())
    }

    /// The games the account owns.
    pub fn games(&self, steamid: &str) -> Res<Value> {
        self.sign_in_as(steamid)?;
        self.step("games", "");
        self.eval(&format!("{}\n{}", include_str!("js/session.js"), include_str!("js/games.js")), 60)
    }

    fn run_manage(&self, params: Value) -> Res<Value> {
        let js = include_str!("js/manage.js").replacen("__PARAMS__", &params.to_string(), 1);
        self.eval(&format!("{}\n{js}", include_str!("../ui/wall.js")), 180)
    }

    /// Lists the user's artwork, or deletes or hides the chosen ones.
    pub fn manage(&self, m: Manage) -> Res<Value> {
        let action = m.action.as_deref();
        if !matches!(action, None | Some("delete" | "public" | "friendsonly" | "private"))
            || !m.ids.iter().all(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
        {
            return Err("Bad request".into());
        }
        let workshop = m.kind == "workshop";
        if workshop && !matches!(action, None | Some("delete")) {
            return Err("Bad request".into());
        }
        self.is_me(self.sign_in_at(WALL_PAGE)?, &m.steamid)?;
        if workshop && action.is_some() {
            return self.delete_pieces(&m);
        }
        if workshop {
            return self.list_pieces(&m);
        }
        self.step(if action == Some("delete") { "delete" } else { "artworks" }, "");
        let result = self.run_manage(json!({ "steamid": m.steamid, "action": action, "ids": m.ids, "apps": m.apps, "hidden": m.hidden }))?;
        if let (Some("delete"), Some(left)) = (action, result["left"].as_array()) {
            for id in m.ids.iter().filter(|id| !left.iter().any(|l| l == id.as_str())) {
                forget(id);
            }
        }
        Ok(result)
    }

    /// Lists the user's Workshop items, hidden ones included. Steam's own page may leave out the pieces
    /// made for a profile, so they are asked for in other ways too, the slow one only when needed.
    fn list_pieces(&self, m: &Manage) -> Res<Value> {
        self.step("shop", "");
        let mut found: Vec<Value> = Vec::new();
        let mut read = false;
        let mut error = String::new();
        let mut add = |answer: Res<Value>| -> Res<usize> {
            match answer {
                Ok(v) => {
                    read = true;
                    for item in v["items"].as_array().into_iter().flatten() {
                        if !found.iter().any(|f| f["id"] == item["id"]) {
                            found.push(item.clone());
                        }
                    }
                }
                Err(e) if e == CANCELLED => return Err(e),
                Err(e) => error = e,
            }
            Ok(found.len())
        };
        let params = json!({ "steamid": m.steamid, "kind": m.kind });
        add(self.run_manage(params.clone()))?;
        let js = include_str!("js/shop.js").replacen("__PARAMS__", &params.to_string(), 1);
        let mut count = add(self.eval(&format!("{}\n{js}", include_str!("js/session.js")), 60))?;
        if count < m.total || count == 0 {
            match self.connect_client() {
                Err(e) => count = add(Err(e))?,
                Ok(()) => {
                    for page in 1..=20 {
                        let answer = self.client(json!({ "op": "list", "steamid": m.steamid, "page": page }));
                        let answer = answer.and_then(|v| accepted(&v).map(|()| v));
                        let more = answer.as_ref().is_ok_and(|v| v["more"] == true);
                        count = add(answer)?;
                        if !more {
                            break;
                        }
                    }
                }
            }
        }
        if !error.is_empty() && count < m.total {
            self.write_report("workshop list", &error);
        }
        if !read {
            return Err(error);
        }
        // Newest first, like Steam. Ids only ever grow.
        found.sort_by_key(|i| std::cmp::Reverse(i["id"].as_str().and_then(|s| s.parse::<u64>().ok())));
        Ok(json!({ "items": found }))
    }

    /// Deletes Workshop items one after another. Reports what is left even when it stops half way.
    fn delete_pieces(&self, m: &Manage) -> Res<Value> {
        self.step("delete", "");
        self.connect_client()?;
        let mut left = Vec::new();
        let mut error = Value::Null;
        for (i, id) in m.ids.iter().enumerate() {
            self.step("delete", format!("{}/{}", i + 1, m.ids.len()));
            // Pieces of a showcase are all in one app. Items of real games name theirs.
            let app = m.apps.get(id).and_then(|a| a.parse::<u32>().ok()).filter(|a| *a != 480);
            let reply = self.client(json!({ "op": "delete", "steamid": m.steamid, "id": id, "appid": app }));
            let result = match &reply {
                Ok(done) if done["result"] == 9 => Ok(()), // Already gone.
                Ok(done) => accepted(done),
                Err(e) => Err(e.clone()),
            };
            match result {
                Ok(()) => forget(id),
                Err(e) => {
                    error = json!(e);
                    left.push(id);
                    // Without a connection, or when Steam wants a break, the others would fail too.
                    if reply.map_or(true, |r| r["result"] == 84) {
                        left.extend(&m.ids[i + 1..]);
                        break;
                    }
                }
            }
        }
        Ok(json!({ "left": left, "error": error }))
    }

    /// Uploads files one after another. Reports what went up even when a later one fails.
    pub fn upload_all(&self, b: Batch) -> Res<Value> {
        if !b.certified {
            return Err("Confirm that you may upload this artwork first.".into());
        }
        self.sign_in_as(&b.steamid)?;
        let mut done = Vec::new();
        let mut error = Value::Null;
        for f in &b.files {
            self.step("upload", format!("{}/{}", done.len() + 1, b.files.len()));
            match self.upload_artwork(f, b.visibility, b.long) {
                Ok(id) => {
                    remember("artwork", &f.file, &id);
                    done.push(id);
                }
                Err(e) => {
                    if e != CANCELLED {
                        self.write_report("upload", &e);
                    }
                    error = json!(e);
                    break;
                }
            }
        }
        Ok(json!({ "done": done, "error": error }))
    }

    /// One step on Steam's chat page. See client.js.
    fn client(&self, params: Value) -> Res<Value> {
        self.eval(&include_str!("js/client.js").replacen("__PARAMS__", &params.to_string(), 1), 60)
    }

    /// Opens Steam's web chat and waits until it is connected.
    fn connect_client(&self) -> Res<()> {
        let url = self.goto("https://steamcommunity.com/chat/")?;
        if url.contains("/login") {
            return Err("Steam signed you out. Try again.".into());
        }
        let until = Instant::now() + Duration::from_secs(45);
        while Instant::now() < until {
            // Fails while the page is still starting, which only means "not yet".
            match self.client(json!({ "op": "status" })) {
                Ok(v) if v["ready"] == true => return Ok(()),
                Err(e) if e == CANCELLED => return Err(e),
                _ => {}
            }
            self.pause(300)?;
        }
        Err("Steam's chat page did not connect, and Workshop uploads need it. Try again.".into())
    }

    /// Waits, but notices Cancel.
    fn pause(&self, ms: u64) -> Res<()> {
        let until = Instant::now() + Duration::from_millis(ms);
        while let Some(signal) = self.next(until)? {
            if let Signal::Loaded(url) = signal {
                self.loaded.replace(Some(url));
            }
        }
        Ok(())
    }

    /// Creates one Workshop item. Returns its id and whether Steam wants the agreement accepted.
    fn upload_piece(&self, plan: &Plan, f: &PlanFile) -> Res<(String, bool)> {
        let path = crate::server::out_file(&f.file).ok_or("The prepared image is missing.")?;
        let data = std::fs::read(&path).map_err(|e| e.to_string())?;
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("png");
        let name = format!("showcase_{}.{ext}", &nonce()[..16]);
        let sha = store::sha1(&data);
        let me = &plan.steamid;

        let place = self.client(json!({ "op": "begin", "steamid": me, "size": data.len(), "sha": sha, "name": name }))?;
        accepted(&place)?;
        let stored = crate::net::store_file(&place, &data);
        // Steam wants to know either way.
        let kept = self.client(json!({ "op": "commit", "steamid": me, "sha": sha, "name": name, "stored": stored.is_ok() }))?;
        stored?;
        accepted(&kept)?;
        if kept["committed"] != true {
            return Err("Steam did not keep the uploaded image. Try again.".into());
        }

        let item = self.client(json!({
            "op": "publish", "steamid": me, "name": name, "title": f.title, "visibility": plan.visibility,
        }))?;
        let agreement = item["agreement"] == true;
        let id = item["id"].as_str().unwrap_or("0");
        if id == "0" || id == u64::MAX.to_string() {
            if agreement {
                self.ui(json!({ "ev": "agreement" }));
                return Err("Steam needs you to accept the Workshop agreement first. Then try again.".into());
            }
            accepted(&item)?;
            return Err("Steam did not create the Workshop item.".into());
        }
        accepted(&item)?;
        Ok((id.to_string(), agreement))
    }

    fn upload_workshop(&self, sc: &Showcase, plan: &Plan) -> Res<Vec<Value>> {
        let mut items = Vec::new();
        let mut last: Option<Instant> = None;
        let mut agreement = false;
        for (i, f) in sc.files.iter().enumerate() {
            self.step("workshop", format!("{}/{}", i + 1, sc.files.len()));
            let id = match sent(&f.file, plan.visibility) {
                Some(id) => id,
                None => {
                    match last {
                        // Steam limits how fast items may be made. Time spent uploading counts too.
                        Some(at) => self.pause(1500u64.saturating_sub(at.elapsed().as_millis() as u64))?,
                        None => self.connect_client()?,
                    }
                    last = Some(Instant::now());
                    let (id, wants) = self.upload_piece(plan, f)?;
                    agreement |= wants;
                    remember("workshop", &f.file, &id);
                    id
                }
            };
            items.push(json!({ "slot": f.slot, "id": id, "appid": 480 }));
        }
        if agreement {
            self.ui(json!({ "ev": "agreement" }));
        }
        Ok(items)
    }

    /// Workshop pieces have no delete button on Steam's site, so the app offers one.
    pub fn delete_piece(&self, steamid: &str, id: &str) -> Res<Value> {
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
            return Err("Bad item id".into());
        }
        self.sign_in_as(steamid)?;
        self.step("delete", "");
        self.connect_client()?;
        let done = self.client(json!({ "op": "delete", "steamid": steamid, "id": id }))?;
        // 9: it is already gone.
        if done["result"] != 9 {
            accepted(&done)?;
        }
        forget(id);
        Ok(Value::Null)
    }

    /// Signs in and checks the profile while the files are still being built, then applies the plan.
    pub fn begin(&self, start: Start, plans: Receiver<Plan>) -> Res<Value> {
        self.is_me(self.sign_in_at(SHOWCASE_PAGE)?, &start.steamid)?;
        let mut info = Value::Null;
        if start.place {
            // Look before uploading: if the page cannot be filled in, nothing is sent to Steam at all.
            self.step("check", "");
            info = crate::net::showcases(&start.steamid)?;
            let now: Vec<u64> = info["current"]
                .as_array()
                .map(|l| l.iter().filter_map(|c| c["type"].as_u64()).collect())
                .unwrap_or_default();
            if !now.iter().copied().eq(start.existing.iter().map(|t| *t as u64)) {
                return Err("PROFILE_CHANGED".into()); // The UI loads it again.
            }
            self.check_page(&start.steamid, &info)?;
        }
        self.step("ready", "");
        let plan = loop {
            if self.cancel.load(Ordering::Relaxed) {
                return Err(CANCELLED.into());
            }
            match plans.recv_timeout(Duration::from_millis(100)) {
                Ok(plan) => break plan,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Err("The design could not be read.".into()),
            }
        };
        if plan.steamid != start.steamid || plan.place != start.place {
            return Err("The design changed while it was being applied. Try again.".into());
        }
        self.apply(plan, info)
    }

    /// Applies a whole design. Each stage reports back, so the user sees how far it got.
    fn apply(&self, mut plan: Plan, info: Value) -> Res<Value> {
        let has_files = plan.showcases.iter().any(|s| !s.files.is_empty());
        if has_files && !plan.certified {
            return Err("Confirm that you may upload this artwork first.".into());
        }
        let mut report = json!({ "equip": Value::Null, "warnings": [], "uploaded": 0 });
        let mut picture = Value::Null;
        if let Some(name) = &plan.picture {
            self.step("picture", "");
            picture = match self.set_picture(&plan.steamid, name) {
                Ok(()) => json!(true),
                Err(e) if e == CANCELLED => return Err(e),
                Err(e) => {
                    // Keep the animated avatar if there is no new picture to show instead.
                    if let Some(items) = plan.items.as_object_mut() {
                        items.remove("avatar");
                    }
                    json!(e)
                }
            };
        }
        if plan.items.as_object().is_some_and(|o| !o.is_empty()) {
            self.step("equip", "");
            // The page Steam's own editor makes these calls from.
            if self.eval("return location.pathname.includes('/edit/')", 20)? != true {
                self.goto("https://steamcommunity.com/my/edit/info")?;
            }
            let params = json!({ "steamid": plan.steamid, "items": plan.items });
            let js = include_str!("js/equip.js").replacen("__PARAMS__", &params.to_string(), 1);
            let js = format!("{}\n{js}", include_str!("js/session.js"));
            report["equip"] = match self.eval(&js, 60) {
                Ok(v) => v,
                Err(e) if e == CANCELLED => return Err(e),
                Err(e) => json!({ "done": [], "missing": [], "failed": [e] }),
            };
        }
        report["picture"] = picture;
        if !plan.place {
            return Ok(report);
        }

        let total: usize = plan.showcases.iter().filter(|s| s.kind != MY_WORKSHOP).map(|s| s.files.len()).sum();
        let mut count = 0;
        let mut uploaded = 0;
        let mut placed = Vec::new();
        for sc in &plan.showcases {
            if let Some(index) = sc.existing {
                placed.push(json!({ "existing": index, "edit": sc.edit }));
                continue;
            }
            let mut items = Vec::new();
            if sc.kind == MY_WORKSHOP {
                items = self.upload_workshop(sc, &plan).inspect_err(|e| {
                    if e != CANCELLED {
                        self.write_report("workshop", e);
                    }
                })?;
            } else {
                for f in &sc.files {
                    count += 1;
                    self.step("upload", format!("{count}/{total}"));
                    let id = match sent(&f.file, plan.visibility) {
                        Some(id) => id,
                        None => {
                            let id = self.upload_artwork(f, plan.visibility, true).inspect_err(|e| {
                                if e != CANCELLED {
                                    self.write_report("upload", e);
                                }
                            })?;
                            remember("artwork", &f.file, &id);
                            id
                        }
                    };
                    items.push(json!({ "slot": f.slot, "id": id, "appid": 767 }));
                }
            }
            uploaded += items.len();
            placed.push(json!({ "type": sc.kind, "items": items, "title": sc.title, "text": sc.text }));
        }
        report["uploaded"] = json!(uploaded);

        self.step("place", "");
        self.show_showcases()?;
        let params = json!({ "steamid": plan.steamid, "info": info, "showcases": placed, "dry": false });
        let js = include_str!("js/place.js").replacen("__PARAMS__", &params.to_string(), 1);
        match self.eval(&js, 120) {
            Ok(v) => {
                report["warnings"] = v["warnings"].clone();
                // Steam accepted it. Whether the profile shows it is checked without making the user wait.
                report["verifying"] = json!(true);
                let (proxy, steamid) = (self.proxy.clone(), plan.steamid.clone());
                std::thread::spawn(move || {
                    let ok = verify(&steamid, &placed);
                    let _ = proxy.send_event(Ev::ui(json!({ "ev": "verified", "ok": ok, "steamid": steamid })));
                });
            }
            Err(e) if e == CANCELLED => return Err(e),
            Err(e) => {
                self.write_report("place", &e);
                report["place_error"] = json!(e);
            }
        }
        Ok(report)
    }
}

/// Asks Steam's API whether the new showcases are really on the profile.
fn verify(steamid: &str, placed: &[Value]) -> bool {
    // Steam mostly shows a saved change within seconds, but can take most of a minute.
    for wait in [700, 1000, 2000, 3000, 4000, 5000, 7000, 10000, 12000] {
        std::thread::sleep(Duration::from_millis(wait));
        let Ok(info) = crate::net::showcases(steamid) else { continue };
        let current = info["current"].as_array().cloned().unwrap_or_default();
        let wanted = placed.iter().map(|p| if p["existing"].is_null() { p } else { &p["edit"] });
        let ok = wanted.filter(|p| !p.is_null()).all(|p| {
            current.iter().any(|c| {
                c["type"] == p["type"]
                    && p["items"].as_array().is_none_or(|items| {
                        items.iter().all(|i| match i["id"].as_str() {
                            Some("0") => true, // Emptied, or a showcase of games.
                            _ => c["files"].as_array().is_some_and(|f| f.contains(&i["id"])),
                        }) && (c["type"] != 2 && c["type"] != 6 || items.iter().all(|i| {
                            c["slots"].as_array().is_some_and(|l| l.iter().any(|s| s["slot"] == i["slot"] && s["appid"] == i["appid"]))
                        }))
                    })
            })
        });
        if ok && current.len() == placed.len() {
            return true;
        }
    }
    false
}

fn image_type(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()) {
        Some("gif") => "image/gif",
        Some("png") => "image/png",
        _ => "image/jpeg",
    }
}

/// Turns Steam's result code into words.
fn accepted(reply: &Value) -> Res<()> {
    Err(match reply["result"].as_i64().unwrap_or(2) {
        1 => return Ok(()),
        2 => "Steam reported a general failure. Try again in a moment.".into(),
        8 => "Steam rejected the image file.".into(),
        15 => "Steam denied this for your account.".into(),
        16 => "Steam timed out. Try again.".into(),
        17 => "This account is banned from uploading.".into(),
        20 => "Steam's upload service is unavailable right now.".into(),
        24 => "This account cannot upload (limited account, or restricted).".into(),
        25 => "Your Steam Cloud space for artwork is full. Delete some old artwork and try again.".into(),
        84 => "Steam is rate limiting uploads. Wait a few minutes.".into(),
        n => format!("Steam error {n}"),
    })
}

/// Item id from the address Steam ends on after an upload.
fn file_id(url: &str) -> Option<String> {
    if !url.starts_with("https://steamcommunity.com/") || !url.contains("filedetails") {
        return None;
    }
    let rest = ["?id=", "&id=", "publishedfileid=", "filedetails/"]
        .iter()
        .filter_map(|key| url.split_once(key).map(|(_, r)| r))
        .find(|r| r.starts_with(|c: char| c.is_ascii_digit()))?;
    Some(rest.chars().take_while(char::is_ascii_digit).collect())
}

#[cfg(test)]
mod tests {
    #[test]
    fn helpers() {
        assert_eq!(super::base64(b"Man"), "TWFu");
        assert_eq!(super::base64(b"Ma"), "TWE=");
        assert_eq!(super::base64(b"M"), "TQ==");
        assert_eq!(
            super::file_id("https://steamcommunity.com/sharedfiles/filedetails/?id=123&x=1").as_deref(),
            Some("123")
        );
        assert_eq!(
            super::file_id("https://steamcommunity.com/sharedfiles/filedetails/456?x=1").as_deref(),
            Some("456")
        );
        assert_eq!(super::file_id("https://steamcommunity.com/sharedfiles/edititem/767/3/"), None);
        assert_eq!(super::file_id("https://steamcommunity.com/sharedfiles/filedetails/?id="), None);
    }
}
