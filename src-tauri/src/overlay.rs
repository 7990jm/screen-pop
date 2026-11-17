use serde::Serialize;
use tauri::{AppHandle, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// Usable area of the overlay's display in window coordinates: `top` is the
/// underside of the menu bar and `floor` the top of the Dock or taskbar.
#[derive(Serialize)]
pub struct Layout {
    /// Where this overlay's display sits on the desktop; other apps' window
    /// positions are given in the same desktop coordinates.
    x: f64,
    y: f64,
    /// Whether this is the main display's overlay.
    primary: bool,
    width: f64,
    height: f64,
    top: f64,
    floor: f64,
}

#[tauri::command]
pub fn layout(window: WebviewWindow) -> Result<Layout, String> {
    let monitor = window
        .current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("overlay is not on a monitor")?;
    let scale = monitor.scale_factor();
    let size = monitor.size().to_logical::<f64>(scale);
    let area = monitor.work_area();
    let top = (area.position.y - monitor.position().y) as f64 / scale;
    let origin = monitor.position().to_logical::<f64>(scale);
    Ok(Layout {
        x: origin.x,
        y: origin.y,
        primary: window.label() == crate::OVERLAY,
        width: size.width,
        height: size.height,
        top,
        floor: top + area.size.height as f64 / scale,
    })
}

/// An overlay window and the area of the desktop it covers, in logical
/// points from the top-left of the primary display.
pub struct Overlay {
    pub window: WebviewWindow,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// One transparent, borderless, always-on-top window per display. Each is
/// its own playground: macOS confines a window to a single display, so cans
/// do not cross from one screen to the next. Click-through is toggled per
/// cursor position by `clickthrough`.
pub fn create_all(app: &AppHandle) -> tauri::Result<Vec<Overlay>> {
    let primary = app.primary_monitor()?.map(|m| *m.position());
    let mut monitors = app.available_monitors()?;
    // The primary display keeps the plain label; it hosts the first-run guide.
    monitors.sort_by_key(|m| Some(*m.position()) != primary);
    // "Logical" must mean one thing across displays, so everything is
    // measured in the primary display's scale, as the cursor and the window
    // list are.
    let unit = monitors.first().map(|m| m.scale_factor()).unwrap_or(1.0);

    let mut overlays = Vec::new();
    for (i, monitor) in monitors.iter().enumerate() {
        let scale = if cfg!(target_os = "macos") { monitor.scale_factor() } else { unit };
        let size = monitor.size().to_logical::<f64>(scale);
        let pos = monitor.position().to_logical::<f64>(scale);
        let label = if i == 0 { crate::OVERLAY.to_string() } else { format!("{}-{i}", crate::OVERLAY) };
        let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
            .title("Screen Pop")
            .transparent(true)
            .decorations(false)
            .shadow(false)
            .resizable(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .focused(false)
            .accept_first_mouse(true)
            .visible_on_all_workspaces(true)
            .inner_size(size.width, size.height)
            .position(pos.x, pos.y)
            .build()?;
        window.set_ignore_cursor_events(true)?;

        #[cfg(target_os = "macos")]
        unsafe {
            make_nonactivating_panel(window.ns_window()? as *mut objc2::runtime::AnyObject);
        }
        overlays.push(Overlay { window, x: pos.x, y: pos.y, width: size.width, height: size.height });
    }
    Ok(overlays)
}

/// Clicking a normal window activates its app, which pulls keyboard focus
/// away from whatever the user was typing in. Only an `NSPanel` with the
/// non-activating style avoids that, so the window's class is swapped.
#[cfg(target_os = "macos")]
unsafe fn make_nonactivating_panel(win: *mut objc2::runtime::AnyObject) {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};

    const NONACTIVATING_PANEL: usize = 1 << 7;
    const STATUS_WINDOW_LEVEL: isize = 25; // above normal windows and the menu bar, below menus
    const CAN_JOIN_ALL_SPACES: usize = 1 << 0;
    const STATIONARY: usize = 1 << 4;
    const IGNORES_CYCLE: usize = 1 << 6;
    const FULL_SCREEN_AUXILIARY: usize = 1 << 8;

    AnyObject::set_class(&*win, class!(NSPanel));
    let mask: usize = msg_send![win, styleMask];
    let _: () = msg_send![win, setStyleMask: mask | NONACTIVATING_PANEL];
    let _: () = msg_send![win, setHidesOnDeactivate: false];
    let _: () = msg_send![win, setBecomesKeyOnlyIfNeeded: true];
    let _: () = msg_send![win, setLevel: STATUS_WINDOW_LEVEL];
    // Record what the window turned out to be, so a run can be checked.
    let mask: usize = msg_send![win, styleMask];
    let key: bool = msg_send![win, canBecomeKeyWindow];
    let main: bool = msg_send![win, canBecomeMainWindow];
    let class: *const objc2::runtime::AnyClass = msg_send![win, class];
    println!(
        "[overlay] class={} nonactivating={} canBecomeKey={key} canBecomeMain={main}",
        (*class).name().to_string_lossy(),
        mask & NONACTIVATING_PANEL != 0
    );
    let _: () = msg_send![
        win,
        setCollectionBehavior: CAN_JOIN_ALL_SPACES | STATIONARY | IGNORES_CYCLE | FULL_SCREEN_AUXILIARY
    ];
}
