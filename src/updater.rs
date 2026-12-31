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

/// The versions named in a Windows program's resources (VS_FIXEDFILEINFO). The program also holds
/// Microsoft's WebView2 loader, so there can be more than its own.
fn file_versions(exe: &[u8]) -> Vec<[u32; 3]> {
    const MARK: [u8; 8] = [0xbd, 0x04, 0xef, 0xfe, 0, 0, 1, 0];
    let part = |i: usize| Some(u16::from_le_bytes(exe.get(i..i + 2)?.try_into().ok()?) as u32);
    exe.windows(MARK.len())
        .enumerate()
        .filter(|(_, w)| *w == MARK)
        .filter_map(|(at, _)| Some([part(at + 10)?, part(at + 8)?, part(at + 14)?]))
        .collect()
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
    // A release can hold the wrong file. Installing it would offer the same update again forever.
    let inside = file_versions(&data);
    if !inside.is_empty() && parse(tag).is_some_and(|wanted| !inside.contains(&wanted)) {
        return Err(format!("The file published as {tag} is a different version."));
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

/// The program itself and what an update may have left next to it.
pub fn program_files() -> Res<Vec<PathBuf>> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(vec![exe.with_extension("old"), exe.with_extension("new"), exe])
}

/// Removes what the previous update left behind.
pub fn clean() {
    if let Some(old) = old_exe() {
        let _ = std::fs::remove_file(old);
    }
}
