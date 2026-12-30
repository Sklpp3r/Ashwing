/// MinGW cannot link Microsoft's static WebView2 loader, so those builds embed the DLL instead
/// (see src/wv2_shim.rs). The DLL ships inside the webview2-com-sys crate.
fn copy_webview2_loader() {
    let home = std::env::var_os("CARGO_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
            Some(std::path::PathBuf::from(home).join(".cargo"))
        })
        .expect("cargo home not found");
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    for index in std::fs::read_dir(home.join("registry/src")).expect("cargo registry not found").flatten() {
        for krate in std::fs::read_dir(index.path()).into_iter().flatten().flatten() {
            if krate.file_name().to_string_lossy().starts_with("webview2-com-sys-") {
                let dll = krate.path().join("x64/WebView2Loader.dll");
                if dll.is_file() {
                    std::fs::copy(dll, out.join("WebView2Loader.dll")).expect("copy failed");
                    return;
                }
            }
        }
    }
    panic!("WebView2Loader.dll not found in the cargo registry");
}

fn main() {
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("gnu")
        && std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
    {
        copy_webview2_loader();
    }
    println!("cargo:rerun-if-changed=ui");
    println!("cargo:rerun-if-changed=assets");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("assets/icon.ico");
        res.set("ProductName", "Ashwing");
        res.set("FileDescription", "Ashwing");
        res.set("LegalCopyright", "MIT - github.com/Sklpp3r");
        res.set_manifest(include_str!("assets/app.manifest"));
        res.compile().expect("could not embed Windows resources");
    }
}
