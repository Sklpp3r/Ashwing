//! Only for builds made with the MinGW toolchain, where the WebView2 loader cannot be linked
//! statically. These functions stand in for the loader's and forward to a copy unpacked from the
//! exe, so the program stays a single file. MSVC builds link the loader statically and skip this.
#![allow(non_snake_case)]

use std::{ffi::c_void, sync::OnceLock};

static DLL: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/WebView2Loader.dll"));
const FAIL: i32 = 0x8000_4005_u32 as i32;

fn lib() -> Option<&'static libloading::Library> {
    static LIB: OnceLock<Option<libloading::Library>> = OnceLock::new();
    LIB.get_or_init(|| {
        let path = crate::store::sub("bin").join("WebView2Loader.dll");
        if std::fs::read(&path).ok().as_deref() != Some(DLL) {
            std::fs::write(&path, DLL).ok()?;
        }
        unsafe { libloading::Library::new(path) }.ok()
    })
    .as_ref()
}

macro_rules! forward {
    ($($name:ident($($a:ident),*);)*) => {$(
        #[no_mangle]
        pub unsafe extern "system" fn $name($($a: *const c_void),*) -> i32 {
            type F = unsafe extern "system" fn($(forward!(@t $a)),*) -> i32;
            match lib().and_then(|l| l.get::<F>(concat!(stringify!($name), "\0").as_bytes()).ok()) {
                Some(f) => f($($a),*),
                None => FAIL,
            }
        }
    )*};
    (@t $a:ident) => { *const c_void };
}

// Every argument is a pointer, so forwarding them untyped is exact.
forward! {
    CreateCoreWebView2EnvironmentWithOptions(browser, data, options, handler);
    CreateCoreWebView2Environment(handler);
    GetAvailableCoreWebView2BrowserVersionString(browser, version);
    GetAvailableCoreWebView2BrowserVersionStringWithOptions(browser, options, version);
    CompareBrowserVersions(a, b, result);
}
