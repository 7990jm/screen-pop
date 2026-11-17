//! Other apps' windows on Windows, through the Win32 API directly (declared
//! by hand to avoid a large bindings crate for seven functions).
//!
//! Written against the documented API and type-checked, but not yet run on
//! a Windows machine.

use std::ffi::c_void;

use super::WindowRect;

type Hwnd = *mut c_void;

#[repr(C)]
#[derive(Default)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

const GWL_EXSTYLE: i32 = -20;
const WS_EX_TOOLWINDOW: isize = 0x80;
/// The window's real frame, without the invisible resize border.
const DWMWA_EXTENDED_FRAME_BOUNDS: u32 = 9;
/// Non-zero for windows that exist but are not shown (other virtual
/// desktops, suspended store apps).
const DWMWA_CLOAKED: u32 = 14;
const DEFAULT_DPI: f64 = 96.0;

#[link(name = "user32")]
extern "system" {
    fn EnumWindows(callback: extern "system" fn(Hwnd, isize) -> i32, param: isize) -> i32;
    fn IsWindowVisible(window: Hwnd) -> i32;
    fn IsIconic(window: Hwnd) -> i32;
    fn GetWindowThreadProcessId(window: Hwnd, pid: *mut u32) -> u32;
    fn GetWindowLongPtrW(window: Hwnd, index: i32) -> isize;
    fn GetWindowTextLengthW(window: Hwnd) -> i32;
    fn GetDpiForSystem() -> u32;
}

#[link(name = "dwmapi")]
extern "system" {
    fn DwmGetWindowAttribute(window: Hwnd, attribute: u32, out: *mut c_void, size: u32) -> i32;
}

struct Scan {
    own_pid: u32,
    /// Physical pixels per logical point on the main display.
    scale: f64,
    found: Vec<WindowRect>,
}

/// Called once per top-level window, front-most first.
extern "system" fn visit(window: Hwnd, param: isize) -> i32 {
    let scan = unsafe { &mut *(param as *mut Scan) };
    unsafe {
        if IsWindowVisible(window) == 0 || IsIconic(window) != 0 || GetWindowTextLengthW(window) == 0 {
            return 1;
        }
        if GetWindowLongPtrW(window, GWL_EXSTYLE) & WS_EX_TOOLWINDOW != 0 {
            return 1;
        }
        let mut cloaked = 0u32;
        DwmGetWindowAttribute(window, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut c_void, 4);
        if cloaked != 0 {
            return 1;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(window, &mut pid);
        if pid == scan.own_pid {
            return 1;
        }
        let mut frame = Rect::default();
        let size = std::mem::size_of::<Rect>() as u32;
        if DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, &mut frame as *mut Rect as *mut c_void, size) != 0 {
            return 1;
        }
        scan.found.push(WindowRect {
            id: window as usize as u32,
            pid: pid as i32,
            x: frame.left as f64 / scan.scale,
            y: frame.top as f64 / scan.scale,
            w: (frame.right - frame.left) as f64 / scan.scale,
            h: (frame.bottom - frame.top) as f64 / scan.scale,
        });
    }
    1
}

/// Visible, non-minimised windows of other apps, front to back, in logical
/// points of the main display.
pub fn list() -> Vec<WindowRect> {
    let mut scan = Scan {
        own_pid: std::process::id(),
        scale: unsafe { GetDpiForSystem() } as f64 / DEFAULT_DPI,
        found: Vec::new(),
    };
    unsafe { EnumWindows(visit, &mut scan as *mut Scan as isize) };
    scan.found
}
