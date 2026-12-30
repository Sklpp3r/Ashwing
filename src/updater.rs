//! Updates from GitHub Releases without the GitHub API: the "latest" page redirects to the newest
//! tag, and that redirect is all we need to read.

use crate::net::{self, Res};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

pub const REPO: &str = "https://github.com/Sklpp3r/Ashwing";
const EXE: &str = "Ashwing.exe";

fn parse(tag: &str) -> Option<[u32; 3]> {
    let mut it = tag.trim().trim_start_matches(['v', 'V']).split('.');
    let mut next = || it.next().and_then(|p| p.parse().ok());
    Some([next()?, next()?, next()?])
}

/// Returns the newer version's tag, if there is one.
pub fn check() -> Res<Option<String>> {
    let res = net::agent_no_redirect()
        .get(format!("{REPO}/releases/latest"))
        .call()
        .map_err(|e| e.to_string())?;
    let Some(target) = res.headers().get("location").and_then(|v| v.to_str().ok()) else {
        return Ok(None); // No repository or no release yet.
    };
    let Some((_, tag)) = target.rsplit_once("/tag/") else {
        return Ok(None);
    };
    let newer = match (parse(tag), parse(env!("CARGO_PKG_VERSION"))) {
        (Some(new), Some(now)) => new > now,
        _ => false,
    };
    Ok(newer.then(|| tag.to_string()))
}

fn old_exe() -> Option<PathBuf> {
    Some(std::env::current_exe().ok()?.with_extension("old"))
}

/// Downloads the release, checks its SHA-256 and swaps the program file. Takes effect on restart.
pub fn install(tag: &str) -> Res<()> {
    let base = format!("{REPO}/releases/download/{tag}/{EXE}");
    let sum = net::get(&format!("{base}.sha256"), 4096)?;
    let want = String::from_utf8_lossy(&sum)
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let data = net::get(&base, 128 << 20)?;
    let have: String = Sha256::digest(&data).iter().map(|b| format!("{b:02x}")).collect();
    if want.len() != 64 || have != want || !data.starts_with(b"MZ") {
        return Err("The downloaded update did not match its checksum.".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let old = old_exe().ok_or("Unknown program path")?;
    let new = exe.with_extension("new");
    std::fs::write(&new, &data).map_err(|e| format!("Could not save the update: {e}"))?;
    let _ = std::fs::remove_file(&old);
    std::fs::rename(&exe, &old).map_err(|e| e.to_string())?;
    if let Err(e) = std::fs::rename(&new, &exe) {
        let _ = std::fs::rename(&old, &exe);
        return Err(e.to_string());
    }
    Ok(())
}

/// Removes what the previous update left behind.
pub fn clean() {
    if let Some(old) = old_exe() {
        let _ = std::fs::remove_file(old);
    }
}
