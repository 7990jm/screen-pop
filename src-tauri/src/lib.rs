mod clickthrough;
mod haptics;
mod motion;
mod multitouch;
mod overlay;
mod shake_summon;
mod shortcuts;
mod spaces;
mod windows;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

pub const OVERLAY: &str = "overlay";
const SETTINGS: &str = "settings";

/// Frontend diagnostics land in the dev terminal so a run can be read back
/// without looking at the screen.
#[tauri::command]
fn diag(msg: String) {
    println!("[diag] {msg}");
}

/// Save a picture of the scene, for checking a build's looks without a
/// person watching. Only honoured during a scripted self-test run.
#[tauri::command]
fn save_shot(name: String, bytes: Vec<u8>) -> Result<String, String> {
    if std::env::var_os("SCREENPOP_SELFTEST").is_none() && std::env::var_os("SCREENPOP_LAB").is_none() {
        return Err("only available during a self-test".into());
    }
    let safe: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    let dir = std::env::temp_dir().join("screenpop-shots");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{safe}.jpg"));
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

/// Lets a scripted run pick the liquid engine without touching the saved
/// preferences: SCREENPOP_ENGINE=gpu or cpu.
/// A liquid look to use instead of the saved one (for comparing them).
#[tauri::command]
fn look_override() -> Option<String> {
    std::env::var("SCREENPOP_LOOK").ok()
}

/// Whether to start with a pool already poured in, for trying the liquid.
#[tauri::command]
fn start_filled() -> bool {
    std::env::var_os("SCREENPOP_FILL").is_some()
}

#[tauri::command]
fn engine_override() -> Option<String> {
    std::env::var("SCREENPOP_ENGINE").ok()
}

struct Panic(AtomicBool);

/// Hide or show everything at once, for screen sharing and presentations.
pub(crate) fn toggle_panic(app: &AppHandle) {
    let hidden = !app.state::<Panic>().0.fetch_xor(true, Ordering::SeqCst);
    for (label, win) in app.webview_windows() {
        if label.starts_with(OVERLAY) {
            let _ = if hidden { win.hide() } else { win.show() };
        }
    }
    let _ = app.emit("panic", hidden);
}

/// The menu-bar glyph: a tall can with a slanted band, drawn here so it
/// needs no image file. Only the alpha matters; macOS tints it to suit the
/// menu bar.
fn tray_icon() -> tauri::image::Image<'static> {
    const SIZE: usize = 44;
    let mut rgba = vec![0u8; SIZE * SIZE * 4];
    for y in 0..SIZE {
        for x in 0..SIZE {
            let (fx, fy) = (x as f32 + 0.5, y as f32 + 0.5);
            let dx = (fx - 22.0).abs();
            let lid = (4.0..7.5).contains(&fy) && dx < 7.0;
            let neck = (7.5..11.0).contains(&fy) && dx < 7.0 + (fy - 7.5);
            // Body with rounded bottom corners.
            let body = (11.0..40.0).contains(&fy) && dx < 10.5 && !(fy > 37.0 && dx > 7.5 + (40.0 - fy));
            // A slanted gap across the body, like a label stripe.
            let band = (fy - 25.0 + (fx - 22.0) * 0.45).abs() < 2.2;
            if lid || neck || (body && !band) {
                let o = (y * SIZE + x) * 4;
                rgba[o + 3] = 255;
            }
        }
    }
    tauri::image::Image::new_owned(rgba, SIZE as u32, SIZE as u32)
}

/// A new menu-bar item is placed at the far left of the others, which on a
/// crowded bar is behind the notch. Unless the user has already put the
/// item somewhere themselves, ask for a place near the right-hand end.
#[cfg(target_os = "macos")]
fn keep_tray_visible() {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    unsafe {
        let defaults: *mut AnyObject = msg_send![class!(NSUserDefaults), standardUserDefaults];
        let cls = class!(NSString);
        let key: *mut AnyObject =
            msg_send![cls, stringWithUTF8String: c"NSStatusItem Preferred Position Item-0".as_ptr()];
        let existing: *mut AnyObject = msg_send![defaults, objectForKey: key];
        if existing.is_null() {
            let _: () = msg_send![defaults, setDouble: 260.0f64, forKey: key];
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn keep_tray_visible() {}

fn open_settings(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(SETTINGS) {
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }
    let built = WebviewWindowBuilder::new(app, SETTINGS, WebviewUrl::App("settings.html".into()))
        .title("Screen Pop 설정")
        .inner_size(480.0, 720.0)
        .min_inner_size(420.0, 400.0)
        .build();
    match built {
        Ok(win) => {
            let _ = win.set_focus();
        }
        Err(e) => eprintln!("settings window: {e}"),
    }
}

/// A separate, ordinary window for trying out a candidate liquid engine.
fn open_lab(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("lab") {
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }
    let built = WebviewWindowBuilder::new(app, "lab", WebviewUrl::App("lab.html".into()))
        .title("Screen Pop 물 시험 (LiquidFun)")
        .inner_size(1200.0, 760.0)
        .build();
    match built {
        Ok(win) => {
            let _ = win.set_focus();
        }
        Err(e) => eprintln!("lab window: {e}"),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let hit = Arc::new(clickthrough::HitState::default());

    tauri::Builder::default()
        .plugin(shortcuts::plugin())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .manage(hit.clone())
        .manage(Panic(AtomicBool::new(false)))
        .manage(shortcuts::Bindings::default())
        .invoke_handler(tauri::generate_handler![
            diag,
            save_shot,
            engine_override,
            start_filled,
            look_override,
            overlay::layout,
            clickthrough::set_hit_regions,
            clickthrough::set_drag_lock,
            clickthrough::set_shake_summon,
            haptics::haptic,
            haptics::haptic_tick,
            windows::list_windows,
            shortcuts::set_shortcuts,
        ])
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let overlays = overlay::create_all(app.handle())?;
            clickthrough::spawn(app.handle().clone(), overlays, hit.clone());
            multitouch::start(app.handle().clone());
            motion::start(app.handle().clone());
            windows::spawn(app.handle().clone());

            // Open the liquid test window straight away (for trying engines).
            if std::env::var_os("SCREENPOP_LAB").is_some() {
                open_lab(app.handle());
            }

            // Scripted check of a build with nobody at the trackpad.
            if std::env::var_os("SCREENPOP_SELFTEST").is_some() {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(5));
                    let _ = handle.emit("selftest", ());
                });
            }

            // The overlay re-sends the user's own bindings once it has loaded.
            let defaults: HashMap<String, String> =
                shortcuts::DEFAULTS.iter().map(|(a, k)| (a.to_string(), k.to_string())).collect();
            let failed = shortcuts::set_shortcuts(app.handle().clone(), app.state(), defaults);
            for (action, why) in failed {
                eprintln!("shortcut for {action} not registered: {why}");
            }

            let item = |id: &str, label: &str| MenuItem::with_id(app, id, label, true, None::<&str>);
            let menu = Menu::with_items(
                app,
                &[
                    &item("settings", "설정…")?,
                    &item("guide", "사용법")?,
                    &PredefinedMenuItem::separator(app)?,
                    &item("panic", "숨기기 / 보이기")?,
                    &item("clear", "전체 청소")?,
                    &item("drain", "배수구 마개 뽑기 / 끼우기")?,
                    &Submenu::with_items(
                        app,
                        "때리기 민감도",
                        true,
                        &[
                            &item("slap:5", "5 · 타자만 쳐도")?,
                            &item("slap:4", "4")?,
                            &item("slap:3", "3 · 기본")?,
                            &item("slap:2", "2")?,
                            &item("slap:1", "1 · 아주 세게 쳐야")?,
                            &item("slap:0", "끔")?,
                        ],
                    )?,
                    &PredefinedMenuItem::separator(app)?,
                    &item("hud", "검증 패널 (개발용)")?,
                    &item("fill", "물 채우기 (시험용)")?,
                    &item("lab", "물 시험 화면 (LiquidFun)")?,
                    &item("quit", "종료")?,
                ],
            )?;
            keep_tray_visible();
            tauri::tray::TrayIconBuilder::new()
                .icon(tray_icon())
                .icon_as_template(true)
                .tooltip("Screen Pop")
                .menu(&menu)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "settings" => open_settings(app),
                    "panic" => toggle_panic(app),
                    "quit" => app.exit(0),
                    "lab" => open_lab(app),
                    "hud" => {
                        let _ = app.emit("toggle-hud", ());
                    }
                    id => {
                        if let Some(level) = id.strip_prefix("slap:") {
                            let _ = app.emit("slap-level", level);
                        } else {
                            let _ = app.emit(id, ());
                        }
                    }
                })
                .build(app)?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Screen Pop")
        // Closing the settings window must not quit the menu-bar app.
        .run(|_app, event| match event {
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                if code.is_none() {
                    api.prevent_exit();
                }
            }
            // Opening the app again while it is running (Finder, Spotlight,
            // Launchpad) is a second way to reach the settings.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => open_settings(_app),
            // Launching makes this the active app, which would take the
            // keyboard away from whatever the user was doing. Hand it back.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Ready => unsafe {
                use objc2::runtime::AnyObject;
                use objc2::{class, msg_send};
                let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
                let _: () = msg_send![app, deactivate];
            },
            _ => {}
        });
}
