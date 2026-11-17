//! Raw trackpad finger tracking. The webview cannot see how many fingers are
//! down, and the overlay gets no input at all while it is click-through, so
//! finger frames are read straight from the trackpad through the private
//! MultitouchSupport framework. It is loaded at runtime so a missing or
//! changed framework only disables the three-finger gesture.

#[cfg(not(target_os = "macos"))]
use tauri::AppHandle;

#[cfg(not(target_os = "macos"))]
pub fn start(_app: AppHandle) {}

#[cfg(target_os = "macos")]
pub use imp::start;

#[cfg(target_os = "macos")]
mod imp {
    use std::ffi::{c_int, c_void, CString};
    use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
    use std::sync::OnceLock;

    use serde::Serialize;
    use tauri::{AppHandle, Emitter};

    const FRAMEWORK: &str =
        "/System/Library/PrivateFrameworks/MultitouchSupport.framework/MultitouchSupport";

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Vector {
        x: f32,
        y: f32,
        vx: f32,
        vy: f32,
    }

    /// Layout used by every public reverse-engineering of the framework.
    #[repr(C)]
    struct Touch {
        frame: c_int,
        timestamp: f64,
        identifier: c_int,
        state: c_int,
        finger_id: c_int,
        hand_id: c_int,
        normalized: Vector,
        size: f32,
        zero1: c_int,
        angle: f32,
        major_axis: f32,
        minor_axis: f32,
        absolute: Vector,
        zero2: [c_int; 2],
        density: f32,
    }

    type FrameCallback = extern "C" fn(*mut c_void, *const Touch, c_int, f64, c_int) -> c_int;

    #[derive(Clone, Serialize)]
    struct Fingers {
        /// Fingers currently on the trackpad.
        n: i32,
        /// Mean finger position across the pad, 0 (left) to 1 (right).
        x: f32,
        y: f32,
    }

    static APP: OnceLock<AppHandle> = OnceLock::new();
    static LAST_N: AtomicI32 = AtomicI32::new(0);
    static LAST_EMIT_MS: AtomicU64 = AtomicU64::new(0);

    extern "C" fn on_frame(
        _device: *mut c_void,
        touches: *const Touch,
        n: c_int,
        timestamp: f64,
        _frame: c_int,
    ) -> c_int {
        let Some(app) = APP.get() else { return 0 };
        let ms = (timestamp * 1000.0) as u64;
        let changed = LAST_N.swap(n, Ordering::Relaxed) != n;
        // Finger-count changes always go out; positions are capped near 60 Hz
        // and only sent while a three-finger gesture could be in progress.
        if !changed && (n < 3 || ms.wrapping_sub(LAST_EMIT_MS.load(Ordering::Relaxed)) < 16) {
            return 0;
        }
        LAST_EMIT_MS.store(ms, Ordering::Relaxed);
        let (mut x, mut y) = (0.0, 0.0);
        if n > 0 && !touches.is_null() {
            let slice = unsafe { std::slice::from_raw_parts(touches, n as usize) };
            for t in slice {
                x += t.normalized.x;
                y += t.normalized.y;
            }
            x /= n as f32;
            y /= n as f32;
        }
        let _ = app.emit("fingers", Fingers { n, x, y });
        0
    }

    pub fn start(app: AppHandle) {
        let _ = APP.set(app);
        match unsafe { register() } {
            Ok(count) => println!("[multitouch] listening on {count} device(s)"),
            Err(why) => eprintln!("[multitouch] unavailable: {why}"),
        }
    }

    unsafe fn register() -> Result<isize, &'static str> {
        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
            fn CFArrayGetCount(array: *const c_void) -> isize;
            fn CFArrayGetValueAtIndex(array: *const c_void, index: isize) -> *const c_void;
        }

        let path = CString::new(FRAMEWORK).unwrap();
        let lib = libc::dlopen(path.as_ptr(), libc::RTLD_LAZY);
        if lib.is_null() {
            return Err("framework not found");
        }
        let sym = |name: &str| {
            let c = CString::new(name).unwrap();
            libc::dlsym(lib, c.as_ptr())
        };
        let (create_list, register, start) = (
            sym("MTDeviceCreateList"),
            sym("MTRegisterContactFrameCallback"),
            sym("MTDeviceStart"),
        );
        if create_list.is_null() || register.is_null() || start.is_null() {
            return Err("framework symbols missing");
        }
        let create_list: extern "C" fn() -> *const c_void = std::mem::transmute(create_list);
        let register: extern "C" fn(*mut c_void, FrameCallback) = std::mem::transmute(register);
        let start: extern "C" fn(*mut c_void, c_int) = std::mem::transmute(start);

        let devices = create_list();
        if devices.is_null() {
            return Err("no multitouch devices");
        }
        // The device list is deliberately leaked: the devices must outlive
        // the callbacks, which run for the life of the process.
        let count = CFArrayGetCount(devices);
        for i in 0..count {
            let device = CFArrayGetValueAtIndex(devices, i) as *mut c_void;
            register(device, on_frame);
            start(device, 0);
        }
        Ok(count)
    }
}
