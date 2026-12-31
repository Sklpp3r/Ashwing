//! Requests from the UI. They are answered inside the process; no port is ever opened.

use crate::{gifenc, net, store, Ev};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    borrow::Cow,
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use wry::http::{Method, Request, Response};

type Body = Cow<'static, [u8]>;

static JOBS: Mutex<Option<HashMap<u64, gifenc::Job>>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);

/// Only plain file names made by the UI are accepted, never paths.
fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() < 80
        && !name.starts_with('.')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Path of an image the user picked, if it exists.
pub fn media_file(name: &str) -> Option<PathBuf> {
    let path = store::dir().join("media").join(name);
    (safe_name(name) && path.is_file()).then_some(path)
}

/// Path of a prepared image, if it exists.
pub fn out_file(name: &str) -> Option<PathBuf> {
    let path = store::dir().join("out").join(name);
    (safe_name(name) && path.is_file()).then_some(path)
}

fn mime(name: &str) -> &'static str {
    match Path::new(name).extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "webm" => "video/webm",
        "mp4" => "video/mp4",
        _ => "application/octet-stream",
    }
}

fn reply(status: u16, kind: &str, body: impl Into<Body>) -> Response<Body> {
    Response::builder()
        .status(status)
        .header("Content-Type", kind)
        .header("Cache-Control", "no-store")
        .body(body.into())
        .unwrap_or_else(|_| Response::new(Cow::Borrowed(&[])))
}

fn as_json(v: &Value) -> Response<Body> {
    reply(200, "application/json", v.to_string().into_bytes())
}

pub fn handle(req: Request<Vec<u8>>) -> Response<Body> {
    match route(&req) {
        Ok(r) => r,
        Err(e) => reply(400, "text/plain; charset=utf-8", e.into_bytes()),
    }
}

fn route(req: &Request<Vec<u8>>) -> net::Res<Response<Body>> {
    let query: HashMap<String, String> = req
        .uri()
        .query()
        .unwrap_or("")
        .split('&')
        .filter_map(|p| p.split_once('='))
        .map(|(k, v)| (k.to_string(), net::decode(v)))
        .collect();
    let q = |k: &str| query.get(k).map(String::as_str).unwrap_or("");
    let num = |k: &str| q(k).parse::<u32>().unwrap_or(0);
    let post = req.method() == Method::POST;
    let bad = |_| "Bad request".to_string();

    Ok(match req.uri().path() {
        "/" => reply(200, mime("a.html"), &include_bytes!("../ui/index.html")[..]),
        "/app.css" => reply(200, mime("a.css"), &include_bytes!("../ui/app.css")[..]),
        "/i18n.js" => reply(200, mime("a.js"), &include_bytes!("../ui/i18n.js")[..]),
        "/wall.js" => reply(200, mime("a.js"), &include_bytes!("../ui/wall.js")[..]),
        "/scene.js" => reply(200, mime("a.js"), &include_bytes!("../ui/scene.js")[..]),
        "/demux.js" => reply(200, mime("a.js"), &include_bytes!("../ui/demux.js")[..]),
        "/render.js" => reply(200, mime("a.js"), &include_bytes!("../ui/render.js")[..]),
        "/app.js" => reply(200, mime("a.js"), &include_bytes!("../ui/app.js")[..]),
        "/icon.png" => reply(200, mime("a.png"), &include_bytes!("../assets/icon.png")[..]),

        "/api/boot" => {
            let design: Value = std::fs::read(store::dir().join("design.json"))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or(Value::Null);
            as_json(&json!({
                "version": env!("CARGO_PKG_VERSION"),
                "repo": crate::updater::REPO,
                "settings": store::Settings::load(),
                "design": design,
            }))
        }
        "/api/settings" if post => {
            let s: store::Settings = serde_json::from_slice(req.body()).map_err(bad)?;
            s.save();
            as_json(&json!(true))
        }
        "/api/design" if post => {
            let v: Value = serde_json::from_slice(req.body()).map_err(bad)?;
            store::write_atomic(&store::dir().join("design.json"), v.to_string().as_bytes())
                .map_err(|e| e.to_string())?;
            as_json(&json!(true))
        }
        "/api/profile" => as_json(&net::profile(q("q"), q("fresh") == "1")?),
        "/api/mini" => reply(200, "application/json", net::miniprofile(q("id"), q("fresh") == "1")?),
        "/api/artworks" => reply(200, mime("a.html"), net::uploads(q("id"), num("p"), false)?),
        "/api/workshop" => reply(200, mime("a.html"), net::uploads(q("id"), num("p"), true)?),
        "/api/items" => reply(
            200,
            "application/json",
            net::items(num("class"), num("filter"), q("search"), q("cursor"))?,
        ),
        "/api/details" if post => {
            let ids: Vec<String> = serde_json::from_slice(req.body()).map_err(bad)?;
            as_json(&json!(net::details(&ids)?))
        }
        "/api/apps" if post => {
            let ids: Vec<String> = serde_json::from_slice(req.body()).map_err(bad)?;
            as_json(&json!(net::apps(&ids)?))
        }
        "/api/uploads" => as_json(&json!(store::uploads())),

        // Images the user drops in are copied, so a saved design still opens after they move.
        "/api/media" if post => {
            let ext = match q("ext") {
                e @ ("png" | "jpg" | "gif" | "webp" | "webm" | "mp4") => e,
                _ => return Err("Use a PNG, JPG, GIF, WEBP, WEBM or MP4 file.".into()),
            };
            let name = format!("{}.{ext}", store::hash(req.body()));
            let path = store::sub("media").join(&name);
            if !path.is_file() {
                std::fs::write(path, req.body()).map_err(|e| e.to_string())?;
            }
            as_json(&json!(format!("/media/{name}")))
        }
        // A finished still image, or any file that is used as it is.
        "/api/out" if post => {
            let (kind, ext) = (q("name"), q("ext"));
            let name = format!("{kind}-{}.{ext}", store::hash(req.body()));
            if !safe_name(&name) {
                return Err("Bad name".into());
            }
            std::fs::write(store::sub("out").join(&name), req.body()).map_err(|e| e.to_string())?;
            as_json(&json!({ "file": name, "size": req.body().len(), "fits": true }))
        }

        "/api/gif/begin" if post => {
            #[derive(Deserialize)]
            struct Begin {
                name: String,
                w: usize,
                h: usize,
                delay: u16,
                limit: u64,
                hex: bool,
                keep_rate: bool,
            }
            let b: Begin = serde_json::from_slice(req.body()).map_err(bad)?;
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            if !safe_name(&b.name) {
                return Err("Bad name".into());
            }
            let job = gifenc::Job::new(id, b.w, b.h, b.delay, b.limit, b.hex, b.keep_rate, b.name)?;
            JOBS.lock().map_err(|e| e.to_string())?.get_or_insert_with(HashMap::new).insert(id, job);
            as_json(&json!(id))
        }
        "/api/gif/frame" if post => {
            let id = num("id") as u64;
            // Taken out while in use, so several GIFs can be fed at the same time.
            let mut job = take_job(id)?;
            let result = job.push(req.body());
            JOBS.lock().map_err(|e| e.to_string())?.get_or_insert_with(HashMap::new).insert(id, job);
            result?;
            as_json(&json!(true))
        }
        // A build that was cancelled or failed. Its frames can take up gigabytes.
        "/api/gif/drop" if post => {
            if let Ok(job) = take_job(num("id") as u64) {
                job.discard();
            }
            as_json(&json!(true))
        }
        "/api/gif/end" if post => {
            let done = take_job(num("id") as u64)?.finish(&store::sub("out"))?;
            as_json(&json!(done))
        }

        "/api/export" if post => {
            #[derive(Deserialize)]
            struct Export {
                files: Vec<String>,
                /// Text saved next to the images, such as how to upload them.
                #[serde(default)]
                note: String,
            }
            let Export { files, note } = serde_json::from_slice(req.body()).map_err(bad)?;
            let dir = export_dir(q("folder"));
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            for (i, f) in files.iter().enumerate() {
                let from = out_file(f).ok_or("The prepared image is missing.")?;
                std::fs::copy(from, dir.join(format!("{:02}-{f}", i + 1))).map_err(|e| e.to_string())?;
            }
            if !note.is_empty() {
                std::fs::write(dir.join("README.txt"), note).map_err(|e| e.to_string())?;
            }
            crate::open(&dir.to_string_lossy());
            as_json(&json!(dir.to_string_lossy()))
        }

        path => {
            for folder in ["media", "out"] {
                if let Some(name) = path.strip_prefix(&format!("/{folder}/")).filter(|n| safe_name(n)) {
                    let data = std::fs::read(store::dir().join(folder).join(name)).map_err(|e| e.to_string())?;
                    return Ok(reply(200, mime(name), data));
                }
            }
            reply(404, "text/plain", &b"Not found"[..])
        }
    })
}

fn take_job(id: u64) -> net::Res<gifenc::Job> {
    JOBS.lock()
        .map_err(|e| e.to_string())?
        .as_mut()
        .and_then(|m| m.remove(&id))
        .ok_or_else(|| "Unknown GIF job".into())
}

/// Where finished files are saved for the user.
pub fn export_base() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .map(|p| PathBuf::from(p).join("Pictures"))
        .unwrap_or_else(store::dir)
        .join("Ashwing")
}

fn export_dir(folder: &str) -> PathBuf {
    let base = export_base();
    if safe_name(folder) {
        base.join(folder)
    } else {
        base
    }
}

/// Clears leftovers from earlier runs.
pub fn clean() {
    // "bin" and "content" belonged to versions before 0.0.8.
    for folder in ["temp", "out", "bin", "content"] {
        let _ = std::fs::remove_dir_all(store::dir().join(folder));
    }
    // Images picked long ago that the saved design does not use.
    let design = std::fs::read_to_string(store::dir().join("design.json")).unwrap_or_default();
    for file in std::fs::read_dir(store::sub("media")).into_iter().flatten().flatten() {
        let used = file.file_name().to_str().is_none_or(|name| design.contains(name));
        let age = file.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
        if !used && age.is_some_and(|a| a.as_secs() > 7 * 86400) {
            let _ = std::fs::remove_file(file.path());
        }
    }
    // Profiles nobody opened for a month.
    for file in std::fs::read_dir(store::sub("cache")).into_iter().flatten().flatten() {
        let age = file.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
        if age.is_some_and(|a| a.as_secs() > 30 * 86400) {
            let _ = std::fs::remove_file(file.path());
        }
    }
}

/// Looks for a newer release and installs it. `manual` also reports when there is nothing new.
pub fn update(proxy: tao::event_loop::EventLoopProxy<Ev>, manual: bool) {
    std::thread::spawn(move || {
        let say = |v: Value| {
            let _ = proxy.send_event(Ev::ui(v));
        };
        match crate::updater::check() {
            Ok(Some(tag)) => {
                say(json!({ "ev": "update", "state": "downloading", "tag": tag }));
                match crate::updater::install(&tag) {
                    Ok(()) => say(json!({ "ev": "update", "state": "ready", "tag": tag })),
                    Err(e) => say(json!({ "ev": "update", "state": "failed", "error": e, "quiet": !manual })),
                }
            }
            Ok(None) if manual => say(json!({ "ev": "update", "state": "none" })),
            Err(e) if manual => say(json!({ "ev": "update", "state": "failed", "error": e })),
            _ => {}
        }
    });
}
