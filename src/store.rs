//! Everything the app keeps lives in one local folder. Nothing is sent anywhere.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf, sync::Mutex};

pub fn dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("Ashwing")
}

/// Returns a sub-folder of the data folder, creating it if needed.
pub fn sub(name: &str) -> PathBuf {
    let path = dir().join(name);
    let _ = fs::create_dir_all(&path);
    path
}

/// Short content hash for file names.
pub fn hash(data: &[u8]) -> String {
    Sha256::digest(data).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// The checksum Steam asks for with an upload.
pub fn sha1(data: &[u8]) -> String {
    sha1::Sha1::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}

/// Writes through a temporary file so a crash never leaves a half-written one.
pub fn write_atomic(path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    // Its own name each time, so two writes at once cannot mix.
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = path.with_extension(format!("{n}.tmp"));
    fs::write(&tmp, data)?;
    fs::rename(&tmp, path).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub lang: String,
    pub auto_update: bool,
    pub last_profile: String,
    /// 0 = public, 1 = friends only, 2 = hidden (Steam's own numbering).
    pub visibility: i32,
    /// GIF frames per second. 0 = as many as fit. (Called "fps" before 0.1.2, with 12 as default.)
    pub rate: u32,
    /// Hides who the profile belongs to, for screenshots and videos.
    pub anonymous: bool,
    /// SteamID last signed in to from this app. Never leaves this computer.
    pub me: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            lang: String::new(),
            auto_update: true,
            last_profile: String::new(),
            visibility: 0,
            rate: 0,
            anonymous: false,
            me: String::new(),
        }
    }
}

impl Settings {
    pub fn load() -> Self {
        fs::read(dir().join("settings.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    pub fn save(&self) {
        let _ = fs::create_dir_all(dir());
        if let Ok(json) = serde_json::to_vec_pretty(self) {
            let _ = write_atomic(&dir().join("settings.json"), &json);
        }
    }
}

/// One item this app has uploaded, so it can be listed and removed later.
#[derive(Clone, Serialize, Deserialize)]
pub struct Upload {
    pub id: String,
    pub kind: String,
    pub file: String,
}

static UPLOADS: Mutex<()> = Mutex::new(());

pub fn uploads() -> Vec<Upload> {
    fs::read(dir().join("uploads.json"))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

pub fn edit_uploads(change: impl FnOnce(&mut Vec<Upload>)) {
    let _guard = UPLOADS.lock();
    let mut list = uploads();
    change(&mut list);
    let _ = fs::create_dir_all(dir());
    if let Ok(json) = serde_json::to_vec_pretty(&list) {
        let _ = write_atomic(&dir().join("uploads.json"), &json);
    }
}
