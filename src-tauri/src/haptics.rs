use tauri::AppHandle;

/// Trackpad haptic tick. `pattern`: 0 generic, 1 alignment, 2 levelChange.
/// Only felt while a finger is resting on the trackpad. No-op off macOS.
#[tauri::command]
pub fn haptic(app: AppHandle, pattern: isize) {
    #[cfg(target_os = "macos")]
    let _ = app.run_on_main_thread(move || unsafe {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        const PERFORM_NOW: usize = 1;
        let performer: *mut AnyObject =
            msg_send![class!(NSHapticFeedbackManager), defaultPerformer];
        if !performer.is_null() {
            let _: () = msg_send![
                performer,
                performFeedbackPattern: pattern.clamp(0, 2),
                performanceTime: PERFORM_NOW
            ];
        }
    });
    #[cfg(not(target_os = "macos"))]
    let _ = (app, pattern);
}
