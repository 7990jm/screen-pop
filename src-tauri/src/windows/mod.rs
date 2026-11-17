#[cfg(target_os = "macos")]
mod macos;
// `check-win32` lets the Windows code be type-checked from another platform.
#[cfg(any(windows, feature = "check-win32"))]
#[cfg_attr(not(windows), allow(dead_code))]
mod win32;

use serde::Serialize;

/// Bounds of another app's on-screen window, in logical points with the
/// origin at the top-left of the primary display. Ordered front to back.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct WindowRect {
    pub id: u32,
    pub pid: i32,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[tauri::command]
pub fn list_windows() -> Vec<WindowRect> {
    #[cfg(target_os = "macos")]
    return macos::list();
    #[cfg(windows)]
    return win32::list();
    #[cfg(not(any(target_os = "macos", windows)))]
    Vec::new()
}

/// Watches other apps' windows and emits the full list whenever anything
/// moves. Polls slowly while the desktop is still and fast for a short while
/// after any change, so a window being dragged is followed smoothly without
/// paying for it the rest of the time.
pub fn spawn(app: tauri::AppHandle) {
    use std::time::{Duration, Instant};
    use tauri::Emitter;

    const IDLE: Duration = Duration::from_millis(120);
    const ACTIVE: Duration = Duration::from_millis(16);
    const STAY_ACTIVE: Duration = Duration::from_millis(600);

    std::thread::spawn(move || {
        let mut last: Vec<WindowRect> = Vec::new();
        let mut changed_at = Instant::now() - STAY_ACTIVE;
        loop {
            let now = list_windows();
            if now != last {
                changed_at = Instant::now();
                let _ = app.emit("windows", &now);
                last = now;
            }
            std::thread::sleep(if changed_at.elapsed() < STAY_ACTIVE { ACTIVE } else { IDLE });
        }
    });
}
