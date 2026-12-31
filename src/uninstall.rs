//! Removes Ashwing from this computer: its data folder, the program file and, if wanted, the saved pictures.

use crate::{net::Res, server, store, updater};
use std::path::PathBuf;

/// Exactly what gets deleted. Only paths this app made itself, never the folder the program is in.
fn targets(pictures: bool) -> Res<Vec<PathBuf>> {
    let mut list = vec![store::dir()];
    if pictures {
        list.push(server::export_base());
    }
    // A wrong path here would delete something else.
    if !list.iter().all(|p| p.is_absolute() && p.file_name().is_some_and(|n| n == "Ashwing")) {
        return Err("Unknown data folder".into());
    }
    list.extend(updater::program_files()?);
    Ok(list)
}

/// Starts a hidden helper that waits for this program to end and then deletes everything, because a
/// running program cannot delete itself. The caller has to close the app right after.
pub fn start(pictures: bool, left_text: &str) -> Res<()> {
    let list: Vec<String> = targets(pictures)?.iter().map(|p| p.to_string_lossy().into_owned()).collect();
    let windows = PathBuf::from(std::env::var_os("SystemRoot").ok_or("Unknown Windows folder")?);
    let mut helper = std::process::Command::new(windows.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"));
    helper
        .args(["-NoProfile", "-NonInteractive", "-Command", include_str!("uninstall.ps1")])
        // Paths go in as data, so no character in them can change the script.
        .env("ASHWING_PID", std::process::id().to_string())
        .env("ASHWING_TARGETS", list.join("|"))
        .env("ASHWING_LEFT", left_text)
        .current_dir(windows);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        helper.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    helper.spawn().map(|_| ()).map_err(|e| e.to_string())
}
