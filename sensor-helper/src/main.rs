//! Screen Pop sensor helper.
//!
//! Reading the MacBook's motion sensor needs root, so this small program is
//! the only part of Screen Pop that runs privileged. It reads the
//! accelerometer and publishes two things on a local socket, one JSON object
//! per line:
//!
//!   {"t":"g","x":0.01,"y":-0.02,"z":-1.00}   gravity direction, ~60 Hz
//!   {"t":"slap","a":0.84}                    a hit, with its strength in g
//!
//! It accepts no input from clients.
//!
//!   screenpop-sensor-helper                  serve on the socket
//!   screenpop-sensor-helper --record 10      print 10 s of samples as CSV
//!   screenpop-sensor-helper --check          report whether a sensor exists
//!   --threshold 0.12                         slap sensitivity in g

#[cfg(target_os = "macos")]
use screenpop_sensor::{detector, spu};

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("the motion sensor helper only runs on macOS");
    std::process::exit(2);
}

#[cfg(target_os = "macos")]
fn main() {
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::sync::{Arc, Mutex};
    use std::time::Instant;

    use detector::{Config, Detector};

    const SOCKET: &str = "/tmp/screenpop-sensor.sock";
    /// The sensor reports at roughly 800 Hz; half of that is plenty to catch
    /// the onset of a slap.
    const KEEP_ONE_IN: u32 = 2;
    const GRAVITY_INTERVAL: f64 = 1.0 / 60.0;

    let args: Vec<String> = std::env::args().skip(1).collect();
    let value_of = |flag: &str| {
        args.iter()
            .position(|a| a == flag)
            .and_then(|i| args.get(i + 1))
            .and_then(|v| v.parse::<f64>().ok())
    };

    if args.iter().any(|a| a == "--check") {
        let present = spu::present();
        println!("{}", if present { "sensor: present" } else { "sensor: absent" });
        std::process::exit(if present { 0 } else { 1 });
    }

    let mut cfg = Config::default();
    if let Some(threshold) = value_of("--threshold") {
        cfg.threshold = threshold as f32;
    }
    let record = value_of("--record");

    let clients: Arc<Mutex<Vec<UnixStream>>> = Arc::default();
    if record.is_none() {
        let _ = std::fs::remove_file(SOCKET);
        let listener = UnixListener::bind(SOCKET).unwrap_or_else(|e| {
            eprintln!("cannot bind {SOCKET}: {e}");
            std::process::exit(1);
        });
        // The app runs as the logged-in user, not root.
        let _ = std::fs::set_permissions(SOCKET, std::fs::Permissions::from_mode(0o666));
        let clients = clients.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let _ = stream.set_nonblocking(true);
                clients.lock().unwrap().push(stream);
            }
        });
        eprintln!("serving on {SOCKET} (threshold {} g)", cfg.threshold);
    } else {
        println!("t_ms,x,y,z,dynamic,slap");
    }

    let start = Instant::now();
    let mut detector = Detector::new(cfg);
    let mut skipped = 0;
    let mut last_gravity = f64::NEG_INFINITY;

    let broadcast = move |line: String| {
        clients
            .lock()
            .unwrap()
            .retain_mut(|c| c.write_all(line.as_bytes()).is_ok());
    };

    let result = spu::run(move |a| {
        skipped += 1;
        if skipped < KEEP_ONE_IN {
            return;
        }
        skipped = 0;
        let t = start.elapsed().as_secs_f64();
        let out = detector.push(t, a);

        if let Some(seconds) = record {
            println!(
                "{:.1},{:.4},{:.4},{:.4},{:.4},{}",
                t * 1000.0,
                a[0],
                a[1],
                a[2],
                out.dynamic,
                out.slap.map(|p| format!("{p:.3}")).unwrap_or_default()
            );
            if t >= seconds {
                std::process::exit(0);
            }
            return;
        }
        if let Some(peak) = out.slap {
            broadcast(format!("{{\"t\":\"slap\",\"a\":{peak:.3}}}\n"));
        }
        if t - last_gravity >= GRAVITY_INTERVAL {
            last_gravity = t;
            let g = detector.gravity();
            broadcast(format!(
                "{{\"t\":\"g\",\"x\":{:.4},\"y\":{:.4},\"z\":{:.4}}}\n",
                g[0], g[1], g[2]
            ));
        }
    });

    let Err(e) = result;
    {
        eprintln!("{e}");
        std::process::exit(1);
    }
}
