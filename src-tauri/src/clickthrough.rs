use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State, WebviewWindow};

use crate::overlay::Overlay;
use crate::shake_summon::{Config as ShakeConfig, ShakeDetector};

/// Hit rectangles are grown by this much so a click that lands on a can's
/// edge is not lost to the polling interval.
const PAD: f64 = 8.0;
const TICK: Duration = Duration::from_millis(8);

/// Interactive rectangle in an overlay window's logical coordinates.
#[derive(Clone, Copy, Deserialize)]
pub struct Region {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

impl Region {
    fn contains(&self, px: f64, py: f64) -> bool {
        px >= self.x - PAD
            && px <= self.x + self.w + PAD
            && py >= self.y - PAD
            && py <= self.y + self.h + PAD
    }
}

#[derive(Default)]
pub struct HitState {
    /// Interactive rectangles per overlay window, by window label.
    regions: Mutex<HashMap<String, Vec<Region>>>,
    /// Label of the overlay a drag is in progress on. Held so a fast cursor
    /// cannot escape the object and drop that window back to click-through
    /// mid-gesture.
    dragging: Mutex<Option<String>>,
    /// Set when the user has turned off wiggle-to-summon.
    shake_off: AtomicBool,
}

#[derive(Clone, Serialize)]
struct CursorEvent {
    /// Position in the receiving overlay's own coordinates.
    x: f64,
    y: f64,
    hit: bool,
    /// Whether the cursor is on this overlay's display.
    inside: bool,
}

#[derive(Clone, Serialize)]
struct Point {
    x: f64,
    y: f64,
}

#[tauri::command]
pub fn set_hit_regions(window: WebviewWindow, state: State<Arc<HitState>>, regions: Vec<Region>) {
    state.regions.lock().unwrap().insert(window.label().to_string(), regions);
}

#[tauri::command]
pub fn set_drag_lock(window: WebviewWindow, state: State<Arc<HitState>>, locked: bool) {
    let mut dragging = state.dragging.lock().unwrap();
    if locked {
        *dragging = Some(window.label().to_string());
    } else if dragging.as_deref() == Some(window.label()) {
        *dragging = None;
    }
}

#[tauri::command]
pub fn set_shake_summon(state: State<Arc<HitState>>, enabled: bool) {
    state.shake_off.store(!enabled, Ordering::SeqCst);
}

/// Polls the global cursor and flips each overlay between click-through and
/// interactive. The hit test runs here rather than in the webview so the
/// toggle does not wait on an IPC round trip.
pub fn spawn(app: AppHandle, overlays: Vec<Overlay>, state: Arc<HitState>) {
    std::thread::spawn(move || {
        let mut interactive = vec![false; overlays.len()];
        let mut last = (f64::NAN, f64::NAN);
        let mut ticks = 0u32;
        let started = std::time::Instant::now();
        let mut shake = ShakeDetector::new(ShakeConfig::default());
        let mut space = crate::spaces::active_space();
        loop {
            std::thread::sleep(TICK);
            // A few times a second, notice the user switching desktops.
            if ticks % 16 == 8 {
                let now = crate::spaces::active_space();
                if now != space {
                    space = now;
                    let _ = app.emit("space-changed", ());
                }
            }
            ticks = ticks.wrapping_add(1);

            let Some((gx, gy)) = cursor_location(&app) else { continue };
            let dragging = state.dragging.lock().unwrap().clone();
            let moved = (gx, gy) != last;
            last = (gx, gy);

            // Shaking a held can builds pressure instead of summoning.
            let summon = if dragging.is_some() || state.shake_off.load(Ordering::SeqCst) {
                shake.reset();
                false
            } else {
                shake.push(started.elapsed().as_secs_f64(), gx)
            };

            for (i, overlay) in overlays.iter().enumerate() {
                let (x, y) = (gx - overlay.x, gy - overlay.y);
                let inside = x >= 0.0 && y >= 0.0 && x < overlay.width && y < overlay.height;
                let label = overlay.window.label();
                let hit = dragging.as_deref() == Some(label)
                    || (inside
                        && state
                            .regions
                            .lock()
                            .unwrap()
                            .get(label)
                            .is_some_and(|regions| regions.iter().any(|r| r.contains(x, y))));
                if hit != interactive[i] {
                    interactive[i] = hit;
                    let _ = overlay.window.set_ignore_cursor_events(!hit);
                }
                if moved {
                    let _ = app.emit_to(label, "cursor", CursorEvent { x, y, hit, inside });
                }
                if summon && inside {
                    let _ = app.emit_to(label, "summon-at", Point { x, y });
                }
            }
        }
    });
}

/// Global cursor position in logical points, origin at the top-left of the
/// primary display.
#[cfg(target_os = "macos")]
fn cursor_location(_app: &AppHandle) -> Option<(f64, f64)> {
    use std::ffi::c_void;

    #[repr(C)]
    struct CGPoint {
        x: f64,
        y: f64,
    }
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreate(source: *const c_void) -> *mut c_void;
        fn CGEventGetLocation(event: *mut c_void) -> CGPoint;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
    }
    unsafe {
        let event = CGEventCreate(std::ptr::null());
        if event.is_null() {
            return None;
        }
        let p = CGEventGetLocation(event);
        CFRelease(event);
        Some((p.x, p.y))
    }
}

#[cfg(not(target_os = "macos"))]
fn cursor_location(app: &AppHandle) -> Option<(f64, f64)> {
    let p = app.cursor_position().ok()?;
    let scale = app.primary_monitor().ok()??.scale_factor();
    Some((p.x / scale, p.y / scale))
}
