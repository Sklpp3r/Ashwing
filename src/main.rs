#![windows_subsystem = "windows"]

mod gifenc;
mod net;
mod server;
mod steam_web;
mod store;
mod uninstall;
mod updater;
#[cfg(all(windows, target_env = "gnu"))]
mod wv2_shim;

use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{channel, Sender},
    Arc, Mutex,
};
use steam_web::{Session, Signal};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget},
    window::{Icon, Theme, Window, WindowBuilder},
};
use wry::{
    http::{Request, Uri},
    NewWindowResponse, PageLoadEvent, WebContext, WebView, WebViewBuilder,
};

/// Messages for the window thread.
pub enum Ev {
    /// Script for the UI.
    Ui(String),
    /// Raw command from the UI.
    Command(String),
    Steam(SteamCmd),
    JobDone,
    /// The Steam window has not been used for a while. The number tells whether that is still true.
    Idle(u64),
}

impl Ev {
    fn ui(message: Value) -> Self {
        Ev::Ui(format!("window.onRust&&window.onRust({message})"))
    }
}

pub enum SteamCmd {
    Open,
    Close,
    Nav(String),
    Eval(String),
    Show(bool),
}

/// Reports a page once its form and scripts are there, without waiting for pictures and the rest.
const READY: &str = "if(window.top===window)document.addEventListener('DOMContentLoaded',()=>\
    setTimeout(()=>window.ipc.postMessage('ready '+location.href),50));";

const UI: &str = "http://rs.localhost/";
const BACK: (u8, u8, u8, u8) = (16, 18, 20, 255);

/// Where page events of the Steam window go while a job is running.
type Listener = Arc<Mutex<Option<Sender<Signal>>>>;

fn notify(listener: &Listener, signal: Signal) {
    if let Ok(guard) = listener.lock() {
        if let Some(tx) = guard.as_ref() {
            let _ = tx.send(signal);
        }
    }
}

/// Lets only one Ashwing run at a time: two would clear and overwrite each other's files. Shows the
/// one that is already open. After an update the old one needs a moment to close.
#[cfg(windows)]
fn only_one() -> bool {
    use windows_sys::Win32::{
        Foundation::{WAIT_ABANDONED, WAIT_OBJECT_0},
        System::Threading::{CreateMutexW, WaitForSingleObject},
        UI::WindowsAndMessaging::{FindWindowW, IsIconic, SetForegroundWindow, ShowWindow, SW_RESTORE},
    };
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let patience = if std::env::args().any(|a| a == RESTARTED) { 20_000 } else { 400 };
    unsafe {
        // Never released on purpose. Windows does that when the program ends.
        let mutex = CreateMutexW(std::ptr::null(), 0, wide("Local\\Ashwing.Running").as_ptr());
        if mutex.is_null() || matches!(WaitForSingleObject(mutex, patience), WAIT_OBJECT_0 | WAIT_ABANDONED) {
            return true;
        }
        let window = FindWindowW(wide(MAIN_CLASS).as_ptr(), std::ptr::null());
        if !window.is_null() {
            if IsIconic(window) != 0 {
                ShowWindow(window, SW_RESTORE);
            }
            SetForegroundWindow(window);
        }
        false
    }
}
#[cfg(not(windows))]
fn only_one() -> bool {
    true
}

const RESTARTED: &str = "--restarted";
#[cfg(windows)]
const MAIN_CLASS: &str = "Ashwing.Main";

fn main() {
    if !only_one() {
        return;
    }
    server::clean();
    updater::clean();
    let _ = std::fs::create_dir_all(store::dir());

    let event_loop: EventLoop<Ev> = EventLoopBuilder::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let builder = WindowBuilder::new();
    #[cfg(windows)]
    let builder = {
        use tao::platform::windows::WindowBuilderExtWindows;
        builder.with_window_classname(MAIN_CLASS)
    };
    let window = builder
        .with_title("Ashwing")
        .with_inner_size(LogicalSize::new(1360.0, 860.0))
        .with_min_inner_size(LogicalSize::new(960.0, 600.0))
        .with_theme(Some(Theme::Dark))
        .with_background_color(BACK)
        .with_window_icon(icon())
        .build(&event_loop)
        .expect("could not create the window");
    paint_title_bar(&window);

    let mut context = WebContext::new(Some(store::sub("ui")));
    let mut make = || {
        let command_proxy = proxy.clone();
        WebViewBuilder::new_with_web_context(&mut context)
        .with_background_color(BACK)
        .with_asynchronous_custom_protocol("rs".into(), |_, request, responder| {
            std::thread::spawn(move || responder.respond(server::handle(request)));
        })
        .with_ipc_handler(move |req: Request<String>| {
            if host(req.uri()) == "rs.localhost" {
                let _ = command_proxy.send_event(Ev::Command(req.into_body()));
            }
        })
        .with_navigation_handler(|url| url.starts_with(UI) || url.starts_with("about:"))
        .with_new_window_req_handler(|url, _| {
            open(&url);
            NewWindowResponse::Deny
        })
        .with_url(UI)
        .build(&window)
    };
    // Right after another Ashwing closed, its browser may still hold on to the files.
    let mut view = make();
    for _ in 0..6 {
        if view.is_ok() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(700));
        view = make();
    }
    let view = match view {
        Ok(v) => v,
        Err(_) => {
            // Windows 10 and 11 ship WebView2, but stripped-down installs may lack it.
            open("https://developer.microsoft.com/microsoft-edge/webview2/#download");
            return;
        }
    };

    if store::Settings::load().auto_update {
        server::update(proxy.clone(), false);
    }

    let listener: Listener = Arc::new(Mutex::new(None));
    let cancel = Arc::new(AtomicBool::new(false));
    let mut steam: Option<SteamWindow> = None;
    // Hands the finished files to the job that signed in while they were being built.
    let mut plan_to: Option<Sender<steam_web::Plan>> = None;
    let mut uses = 0u64;

    event_loop.run(move |event, target, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. } => {
                if window_id == window.id() {
                    cancel.store(true, Ordering::Relaxed);
                    *flow = ControlFlow::Exit;
                } else if let Some(s) = &steam {
                    s.window.set_visible(false);
                    notify(&listener, Signal::Closed);
                }
            }
            Event::UserEvent(Ev::Ui(js)) => {
                let _ = view.evaluate_script(&js);
            }
            Event::UserEvent(Ev::JobDone) => {
                if let Ok(mut l) = listener.lock() {
                    *l = None;
                }
                rest(&steam, &mut uses, &proxy);
            }
            Event::UserEvent(Ev::Idle(n)) => {
                if n == uses && listener.lock().map(|l| l.is_none()).unwrap_or(false) {
                    steam = None; // Frees the second browser's memory.
                    steam_web::WARM.store(false, Ordering::Relaxed);
                }
            }
            Event::UserEvent(Ev::Steam(cmd)) => match cmd {
                SteamCmd::Open => {
                    if steam.is_none() {
                        steam = SteamWindow::new(target, listener.clone());
                    }
                    notify(&listener, if steam.is_some() { Signal::Opened } else { Signal::Failed });
                }
                SteamCmd::Close => steam = None,
                SteamCmd::Nav(url) => {
                    if let Some(s) = &steam {
                        let _ = s.view.load_url(&url);
                    }
                }
                SteamCmd::Eval(js) => {
                    if let Some(s) = &steam {
                        let _ = s.view.evaluate_script(&js);
                    }
                }
                SteamCmd::Show(on) => {
                    if let Some(s) = &steam {
                        s.window.set_visible(on);
                        if on {
                            s.window.set_focus();
                        }
                    }
                }
            },
            Event::UserEvent(Ev::Command(text)) => {
                let Ok(msg) = serde_json::from_str::<Value>(&text) else { return };
                let arg = |k: &str| msg[k].as_str().unwrap_or("").to_string();
                match msg["cmd"].as_str().unwrap_or("") {
                    "open" => open(&arg("url")),
                    "shop" => open_shop(&msg["defid"]),
                    "cancel" => cancel.store(true, Ordering::Relaxed),
                    "update" => server::update(proxy.clone(), true),
                    "restart" => {
                        if let Ok(exe) = std::env::current_exe() {
                            let _ = std::process::Command::new(exe).arg(RESTARTED).spawn();
                        }
                        *flow = ControlFlow::Exit;
                    }
                    "login" => start_job(&proxy, &listener, &cancel, |s| {
                        s.sign_in().map(|id| json!({ "steamid": id }))
                    }),
                    "logout" => {
                        let busy = listener.lock().map(|l| l.is_some()).unwrap_or(true);
                        if !busy {
                            steam = None;
                            steam_web::WARM.store(false, Ordering::Relaxed);
                            // The browser needs a moment to let go of its files.
                            let proxy = proxy.clone();
                            std::thread::spawn(move || {
                                let dir = store::dir().join("steam");
                                let mut ok = !dir.exists();
                                for _ in 0..20 {
                                    if ok {
                                        break;
                                    }
                                    ok = std::fs::remove_dir_all(&dir).is_ok();
                                    std::thread::sleep(std::time::Duration::from_millis(250));
                                }
                                let _ = proxy.send_event(Ev::ui(json!({ "ev": "signed_out", "ok": ok })));
                            });
                        }
                    }
                    "uninstall" => {
                        let idle = listener.lock().map(|l| l.is_none()).unwrap_or(false);
                        let started = match idle {
                            true => uninstall::start(msg["pictures"] == true, &arg("left")),
                            false => Err("Ashwing is still working.".into()),
                        };
                        match started {
                            Ok(()) => {
                                steam = None;
                                *flow = ControlFlow::Exit;
                            }
                            Err(e) => {
                                let _ = proxy.send_event(Ev::ui(json!({ "ev": "uninstall_failed", "error": e })));
                            }
                        }
                    }
                    // Opens Steam unseen, before the user gets to "Apply".
                    "warm" => {
                        let idle = listener.lock().map(|l| l.is_none()).unwrap_or(false);
                        if idle {
                            if steam.is_none() {
                                steam = SteamWindow::new(target, listener.clone());
                            }
                            if let Some(s) = &steam {
                                let wall = msg["page"] == "wall";
                                // Any page of the account will do for a list. Only showcases need their own.
                                let ready = steam_web::WARM.load(Ordering::Relaxed)
                                    && (wall || s.view.url().is_ok_and(|u| u.contains("/edit/showcases")));
                                if !ready {
                                    let _ = s.view.load_url(if wall { steam_web::WALL_PAGE } else { steam_web::SHOWCASE_PAGE });
                                }
                                steam_web::WARM.store(true, Ordering::Relaxed);
                            }
                            linger(&steam, &mut uses, &proxy); // Closed again if nothing follows.
                        }
                    }
                    "cool" => {
                        if listener.lock().map(|l| l.is_none()).unwrap_or(false) {
                            linger(&steam, &mut uses, &proxy);
                        }
                    }
                    // Signs in and checks the profile. "apply" follows once the files are ready.
                    "begin" => match serde_json::from_value(msg["start"].clone()) {
                        Ok(start) => {
                            let (tx, plans) = channel();
                            plan_to = Some(tx);
                            start_job(&proxy, &listener, &cancel, move |s| s.begin(start, plans));
                        }
                        Err(e) => {
                            let _ = proxy.send_event(Ev::ui(json!({ "ev": "done", "ok": false, "error": e.to_string() })));
                        }
                    },
                    // A plan that cannot be read drops the sender, and the waiting job reports that.
                    "apply" => {
                        if let (Some(tx), Ok(plan)) = (plan_to.take(), serde_json::from_value(msg["plan"].clone())) {
                            let _ = tx.send(plan);
                        }
                    }
                    "manage" => match serde_json::from_value(msg["batch"].clone()) {
                        Ok(batch) => start_job(&proxy, &listener, &cancel, move |s| s.manage(batch)),
                        Err(e) => {
                            let _ = proxy.send_event(Ev::ui(json!({ "ev": "done", "ok": false, "error": e.to_string() })));
                        }
                    },
                    "upload" => match serde_json::from_value(msg["batch"].clone()) {
                        Ok(batch) => start_job(&proxy, &listener, &cancel, move |s| s.upload_all(batch)),
                        Err(e) => {
                            let _ = proxy.send_event(Ev::ui(json!({ "ev": "done", "ok": false, "error": e.to_string() })));
                        }
                    },
                    "games" => {
                        let steamid = arg("steamid");
                        start_job(&proxy, &listener, &cancel, move |s| s.games(&steamid))
                    }
                    "report" => open(&store::sub("report").to_string_lossy()),
                    "delete" => {
                        let (steamid, id) = (arg("steamid"), arg("id"));
                        start_job(&proxy, &listener, &cancel, move |s| s.delete_piece(&steamid, &id))
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    });
}

/// Puts the Steam window away after a job. A page that is still good stays open, so the next job need
/// not connect again. The chat would show the user as online, and a filled-in showcase form is used up.
fn rest(steam: &Option<SteamWindow>, uses: &mut u64, proxy: &EventLoopProxy<Ev>) {
    let Some(s) = steam else { return };
    let good = s.view.url().is_ok_and(|u| {
        u.starts_with("https://steamcommunity.com/") && !["/chat", "/login", "/edit/showcases"].iter().any(|p| u.contains(p))
    });
    if !good {
        let _ = s.view.load_url("about:blank");
    }
    steam_web::WARM.store(good, Ordering::Relaxed);
    linger(steam, uses, proxy);
}

/// Hides the Steam window and closes it once it has not been used for a while.
fn linger(steam: &Option<SteamWindow>, uses: &mut u64, proxy: &EventLoopProxy<Ev>) {
    let Some(s) = steam else { return };
    s.window.set_visible(false);
    *uses += 1;
    let (n, proxy) = (*uses, proxy.clone());
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(300));
        let _ = proxy.send_event(Ev::Idle(n));
    });
}

/// Runs one Steam job on its own thread. Only one may run at a time.
fn start_job(
    proxy: &EventLoopProxy<Ev>,
    listener: &Listener,
    cancel: &Arc<AtomicBool>,
    job: impl FnOnce(&Session) -> net::Res<Value> + Send + 'static,
) {
    let (tx, rx) = channel();
    match listener.lock() {
        Ok(mut l) if l.is_none() => *l = Some(tx),
        _ => {
            // Without an answer the UI would wait forever.
            let error = "Another step with Steam is still running. Finish or close it, then try again.";
            let _ = proxy.send_event(Ev::ui(json!({ "ev": "done", "ok": false, "error": error })));
            return;
        }
    }
    cancel.store(false, Ordering::Relaxed);
    let session = Session { proxy: proxy.clone(), rx, cancel: cancel.clone(), loaded: Default::default(), last: Default::default() };
    std::thread::spawn(move || {
        let message = match job(&session) {
            Ok(result) => json!({ "ev": "done", "ok": true, "result": result }),
            Err(e) => json!({ "ev": "done", "ok": false, "error": e }),
        };
        let _ = session.proxy.send_event(Ev::JobDone);
        let _ = session.proxy.send_event(Ev::ui(message));
    });
}

struct SteamWindow {
    // Dropped in this order: view, then its context, then the window.
    view: WebView,
    _context: Box<WebContext>,
    window: Window,
}

impl SteamWindow {
    fn new(target: &EventLoopWindowTarget<Ev>, listener: Listener) -> Option<Self> {
        let window = WindowBuilder::new()
            .with_title("Steam")
            .with_inner_size(LogicalSize::new(1080.0, 780.0))
            .with_theme(Some(Theme::Dark))
            .with_background_color(BACK)
            .with_window_icon(icon())
            .with_visible(false)
            .build(target)
            .ok()?;
        paint_title_bar(&window);
        let mut context = Box::new(WebContext::new(Some(store::sub("steam"))));
        let on_message = listener.clone();
        let builder = WebViewBuilder::new_with_web_context(&mut context);
        // A page nobody sees gets its timers only once a second, later once a minute. All of the work
        // happens in such a page. The first part is what wry sets by itself.
        #[cfg(windows)]
        let builder = {
            use wry::WebViewBuilderExtWindows;
            builder.with_additional_browser_args(
                "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,IntensiveWakeUpThrottling,CalculateNativeWinOcclusion \
                 --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows",
            )
        };
        let view = builder
            .with_background_color(BACK)
            .with_navigation_handler(|url| {
                // If Steam's page offers to sign in through the running client, let it.
                if url.starts_with("steam://") {
                    shell_open(&url);
                    return false;
                }
                url.starts_with("about:") || url.parse::<Uri>().is_ok_and(|u| is_steam(&u) || is_upload_server(&u))
            })
            .with_new_window_req_handler(|url, _| {
                open(&url);
                NewWindowResponse::Deny
            })
            .with_on_page_load_handler(move |event, url| {
                // Steam's own pages report themselves as soon as they can be used, see READY.
                let steam = url.parse::<Uri>().is_ok_and(|u| is_steam(&u));
                if matches!(event, PageLoadEvent::Finished) && url.starts_with("https://") && !steam {
                    notify(&listener, Signal::Loaded(url));
                }
            })
            .with_ipc_handler(move |req: Request<String>| {
                if is_steam(req.uri()) {
                    notify(&on_message, match req.body().strip_prefix("ready ") {
                        Some(url) => Signal::Loaded(url.to_string()),
                        None => Signal::Message(req.into_body()),
                    });
                }
            })
            .with_initialization_script(READY)
            .with_url("about:blank")
            .build(&window)
            .ok()?;
        Some(Self { view, _context: context, window })
    }
}

fn host(uri: &Uri) -> &str {
    uri.host().unwrap_or("")
}

fn is_on(uri: &Uri, domains: &[&str]) -> bool {
    uri.scheme_str() == Some("https")
        && domains.iter().any(|d| host(uri) == *d || host(uri).ends_with(&format!(".{d}")))
}

/// Pages that may be shown and may answer the app.
fn is_steam(uri: &Uri) -> bool {
    is_on(uri, &["steamcommunity.com", "steampowered.com"])
}

/// Steam's artwork form posts the file here, and this server then redirects back to the item.
fn is_upload_server(uri: &Uri) -> bool {
    is_on(uri, &["steamserver.net", "steamcontent.com"])
}

fn icon() -> Option<Icon> {
    // The exe's own icon resource covers the taskbar; this one is for the title bar.
    #[cfg(windows)]
    {
        use tao::platform::windows::IconExtWindows;
        Icon::from_resource(1, None).ok()
    }
    #[cfg(not(windows))]
    None
}

/// Opens a link in the default browser, or a folder in Explorer.
pub fn open(target: &str) {
    let allowed = target.starts_with("https://")
        || target.starts_with("steam://url/")
        || std::path::Path::new(target).is_dir();
    if allowed {
        shell_open(target);
    }
}

/// Shows an item in the Points Shop, inside the Steam client where the user is already signed in.
/// Without Steam installed it opens in the browser instead.
fn open_shop(defid: &Value) {
    let Some(id) = defid.as_u64() else { return };
    let page = format!("https://store.steampowered.com/points/shop/reward/{id}");
    if !shell_open(&format!("steam://openurl/{page}")) {
        shell_open(&page);
    }
}

/// Returns whether Windows found a program for the target.
fn shell_open(target: &str) -> bool {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
        let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
        let code = ShellExecuteW(
            std::ptr::null_mut(),
            wide("open").as_ptr(),
            wide(target).as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        );
        code as isize > 32
    }
    #[cfg(not(windows))]
    {
        let _ = target;
        false
    }
}

/// Matches the title bar to the app's grey (Windows 11; older versions ignore it).
fn paint_title_bar(window: &Window) {
    #[cfg(windows)]
    unsafe {
        use tao::platform::windows::WindowExtWindows;
        use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_CAPTION_COLOR};
        let color: u32 = 0x0014_1210; // 0x00BBGGRR
        DwmSetWindowAttribute(
            window.hwnd() as _,
            DWMWA_CAPTION_COLOR as u32,
            (&color as *const u32).cast(),
            4,
        );
    }
    #[cfg(not(windows))]
    let _ = window;
}
