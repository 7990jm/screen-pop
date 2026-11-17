//! Device motion: which way is down, and slaps on the chassis. Read straight
//! from the built-in accelerometer; if macOS refuses (or the Mac has no such
//! sensor) the feature simply stays off.

use tauri::AppHandle;

#[cfg(not(target_os = "macos"))]
pub fn start(_app: AppHandle) {}

#[cfg(target_os = "macos")]
pub fn start(app: AppHandle) {
    use screenpop_sensor::detector::{Config, Detector};
    use screenpop_sensor::spu;
    use serde::Serialize;
    use std::time::Instant;
    use tauri::Emitter;

    /// The sensor reports near 800 Hz; half that still catches a slap's onset.
    const KEEP_ONE_IN: u32 = 2;
    const GRAVITY_INTERVAL: f64 = 1.0 / 30.0;

    #[derive(Clone, Serialize)]
    struct Slap {
        /// Peak strength in g.
        a: f32,
    }
    #[derive(Clone, Serialize)]
    struct Gravity {
        x: f32,
        y: f32,
        z: f32,
    }

    std::thread::spawn(move || {
        let started = Instant::now();
        let mut detector = Detector::new(Config::default());
        let mut skipped = 0;
        let mut last_gravity = f64::NEG_INFINITY;
        let emitter = app.clone();
        let result = spu::run(move |a| {
            skipped += 1;
            if skipped < KEEP_ONE_IN {
                return;
            }
            skipped = 0;
            let t = started.elapsed().as_secs_f64();
            if let Some(peak) = detector.push(t, a).slap {
                let _ = emitter.emit("slap", Slap { a: peak });
            }
            if t - last_gravity >= GRAVITY_INTERVAL {
                last_gravity = t;
                let [x, y, z] = detector.gravity();
                let _ = emitter.emit("gravity", Gravity { x, y, z });
            }
        });
        let Err(why) = result;
        eprintln!("[motion] disabled: {why}");
        let _ = app.emit("motion-unavailable", why.to_string());
    });
}
