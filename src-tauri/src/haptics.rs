use tauri::AppHandle;

/// Trackpad haptics. On macOS the Taptic Engine is driven straight through
/// the private MultitouchSupport actuator, which works whichever app is in
/// front (the public NSHapticFeedbackManager only plays for the active app,
/// and the overlay never becomes active). If the actuator cannot be loaded,
/// it falls back to NSHapticFeedbackManager. Only felt while a finger is on
/// the trackpad. No-op off macOS.
///
/// Actuation strengths used: 3 weak, 4 medium, 6 strong.
#[cfg(target_os = "macos")]
mod taptic {
    use std::ffi::{c_void, CString};
    use std::sync::OnceLock;

    type CreateDefault = unsafe extern "C" fn() -> *mut c_void;
    type GetId = unsafe extern "C" fn(*mut c_void, *mut u64) -> i32;
    type ActCreate = unsafe extern "C" fn(u64) -> *mut c_void;
    type ActOpen = unsafe extern "C" fn(*mut c_void) -> i32;
    type Actuate = unsafe extern "C" fn(*mut c_void, i32, u32, f32, f32) -> i32;

    struct Taptic {
        actuator: usize,
        actuate: Actuate,
    }

    static TAPTIC: OnceLock<Option<Taptic>> = OnceLock::new();

    const FRAMEWORK: &str =
        "/System/Library/PrivateFrameworks/MultitouchSupport.framework/MultitouchSupport";

    unsafe fn sym(lib: *mut c_void, name: &str) -> *mut c_void {
        let c = CString::new(name).unwrap();
        libc::dlsym(lib, c.as_ptr())
    }

    fn load() -> Option<Taptic> {
        unsafe {
            let path = CString::new(FRAMEWORK).ok()?;
            let lib = libc::dlopen(path.as_ptr(), libc::RTLD_LAZY);
            if lib.is_null() {
                return None;
            }
            let names = [
                "MTDeviceCreateDefault",
                "MTDeviceGetDeviceID",
                "MTActuatorCreateFromDeviceID",
                "MTActuatorOpen",
                "MTActuatorActuate",
            ];
            let ptrs: Vec<*mut c_void> = names.iter().map(|n| sym(lib, n)).collect();
            if ptrs.iter().any(|p| p.is_null()) {
                return None;
            }
            let create_default: CreateDefault = std::mem::transmute(ptrs[0]);
            let get_id: GetId = std::mem::transmute(ptrs[1]);
            let act_create: ActCreate = std::mem::transmute(ptrs[2]);
            let act_open: ActOpen = std::mem::transmute(ptrs[3]);
            let actuate: Actuate = std::mem::transmute(ptrs[4]);
            let device = create_default();
            if device.is_null() {
                return None;
            }
            let mut id: u64 = 0;
            if get_id(device, &mut id) != 0 || id == 0 {
                return None;
            }
            let actuator = act_create(id);
            if actuator.is_null() || act_open(actuator) != 0 {
                return None;
            }
            Some(Taptic { actuator: actuator as usize, actuate })
        }
    }

    /// One click of the Taptic Engine. False if the actuator is unavailable.
    pub fn actuate(strength: i32) -> bool {
        match TAPTIC.get_or_init(load) {
            Some(t) => unsafe { (t.actuate)(t.actuator as *mut c_void, strength, 0, 0.0, 2.0) == 0 },
            None => false,
        }
    }
}

#[cfg(target_os = "macos")]
fn fallback(app: &AppHandle, pattern: isize) {
    let _ = app.run_on_main_thread(move || unsafe {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        const PERFORM_NOW: usize = 1;
        let performer: *mut AnyObject = msg_send![class!(NSHapticFeedbackManager), defaultPerformer];
        if !performer.is_null() {
            let _: () = msg_send![
                performer,
                performFeedbackPattern: pattern.clamp(0, 2),
                performanceTime: PERFORM_NOW
            ];
        }
    });
}

/// Trackpad haptic. `pattern`: 0 generic (strong click), 1 alignment
/// (medium click), 2 levelChange (a crunch: strong click then a short rattle).
#[tauri::command]
pub fn haptic(app: AppHandle, pattern: isize) {
    #[cfg(target_os = "macos")]
    {
        let ok = match pattern {
            0 => taptic::actuate(6),
            1 => taptic::actuate(4),
            _ => {
                let ok = taptic::actuate(6);
                if ok {
                    // The rattle of metal giving way: a few quick weaker clicks.
                    std::thread::spawn(|| {
                        for s in [4, 3, 4, 3] {
                            std::thread::sleep(std::time::Duration::from_millis(22));
                            taptic::actuate(s);
                        }
                    });
                }
                ok
            }
        };
        if !ok {
            fallback(&app, pattern);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, pattern);
}

/// One click of a given strength (3 weak, 4 medium, 6 strong), for texture
/// while pressing. Nothing happens if the actuator is unavailable.
#[tauri::command]
pub fn haptic_tick(strength: i32) {
    #[cfg(target_os = "macos")]
    let _ = taptic::actuate(strength.clamp(1, 16));
    #[cfg(not(target_os = "macos"))]
    let _ = strength;
}
