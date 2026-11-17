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
    const GRAVITY_INTERVAL: f64 = 1.0 / 60.0;
    /// Time constant (s) of the gravity estimate sent for tilting.
    const TILT_TAU: f64 = 0.08;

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
        let mut last_sample = 0.0f64;
        let mut tilt = [0.0f32, 0.0, -1.0];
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
            // Which way is down, for tilting the liquid. The detector's own
            // estimate is deliberately slow (it is what a slap is measured
            // against); turning the laptop over quickly has to show up as
            // quick, so a faster one is kept here.
            let step = (t - last_sample).clamp(0.0, 0.1);
            last_sample = t;
            let blend = (step / TILT_TAU).min(1.0) as f32;
            for k in 0..3 {
                tilt[k] += (a[k] - tilt[k]) * blend;
            }
            if t - last_gravity >= GRAVITY_INTERVAL {
                last_gravity = t;
                let [x, y, z] = tilt;
                let _ = emitter.emit("gravity", Gravity { x, y, z });
            }
        });
        let Err(why) = result;
        eprintln!("[motion] disabled: {why}");
        let _ = app.emit("motion-unavailable", why.to_string());
    });
}
