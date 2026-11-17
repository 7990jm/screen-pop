//! Turns raw accelerometer samples into a slow gravity estimate and discrete
//! slap events. Pure and clock-free so recorded waveforms can be replayed in
//! tests.

#[derive(Clone, Copy, Debug)]
pub struct Config {
    /// Dynamic acceleration (g) a hit must exceed.
    pub threshold: f32,
    /// Minimum time between two slaps, seconds.
    pub cooldown: f64,
    /// After the onset, keep watching this long to find the hit's true peak.
    pub capture: f64,
    /// How fast the chassis stops ringing after a hit. A new hit only counts
    /// if it is stronger than what is left of the previous one, which is what
    /// keeps a 0.1 s cooldown from double-counting one slap.
    pub ring_tau: f64,
    /// Time constant of the gravity estimate that is subtracted to get the
    /// dynamic part.
    pub gravity_tau: f64,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            threshold: 0.12,
            cooldown: 0.1,
            capture: 0.012,
            ring_tau: 0.08,
            gravity_tau: 0.5,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Output {
    /// Acceleration with gravity removed, in g.
    pub dynamic: f32,
    /// Peak strength in g, set on the one sample where a slap is confirmed.
    pub slap: Option<f32>,
}

pub struct Detector {
    cfg: Config,
    gravity: Option<[f32; 3]>,
    last_t: f64,
    ringing: f32,
    last_onset: f64,
    capturing: Option<(f64, f32)>,
}

impl Detector {
    pub fn new(cfg: Config) -> Self {
        Detector {
            cfg,
            gravity: None,
            last_t: 0.0,
            ringing: 0.0,
            last_onset: f64::NEG_INFINITY,
            capturing: None,
        }
    }

    /// Slow-moving acceleration, i.e. which way is down, in g.
    pub fn gravity(&self) -> [f32; 3] {
        self.gravity.unwrap_or([0.0; 3])
    }

    /// Feed one sample. `t` is seconds on any monotonic clock, `a` is in g.
    pub fn push(&mut self, t: f64, a: [f32; 3]) -> Output {
        let Some(gravity) = self.gravity.as_mut() else {
            self.gravity = Some(a);
            self.last_t = t;
            return Output::default();
        };
        let dt = (t - self.last_t).max(0.0);
        self.last_t = t;

        let blend = (1.0 - (-dt / self.cfg.gravity_tau).exp()) as f32;
        let mut sq = 0.0;
        for i in 0..3 {
            let d = a[i] - gravity[i];
            sq += d * d;
            gravity[i] += blend * d;
        }
        let dynamic = sq.sqrt();
        self.ringing *= (-dt / self.cfg.ring_tau).exp() as f32;

        let mut slap = None;
        match self.capturing {
            Some((start, peak)) => {
                let peak = peak.max(dynamic);
                if t - start >= self.cfg.capture {
                    self.capturing = None;
                    self.ringing = peak;
                    slap = Some(peak);
                } else {
                    self.capturing = Some((start, peak));
                }
            }
            None => {
                if dynamic > self.cfg.threshold
                    && dynamic > self.ringing
                    && t - self.last_onset >= self.cfg.cooldown
                {
                    self.capturing = Some((t, dynamic));
                    self.last_onset = t;
                }
            }
        }
        Output { dynamic, slap }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: f64 = 400.0;

    /// Resting flat with gravity on z, plus a decaying 60 Hz ring of the
    /// given strength starting at each time in `hits`.
    fn run(seconds: f64, noise: f32, hits: &[(f64, f32)]) -> Vec<(f64, f32)> {
        let mut det = Detector::new(Config::default());
        let mut slaps = Vec::new();
        for i in 0..(seconds * RATE) as usize {
            let t = i as f64 / RATE;
            let mut z = -1.0 + noise * ((i * 7919) % 13) as f32 / 13.0 - noise / 2.0;
            for &(at, strength) in hits {
                let since = t - at;
                if since >= 0.0 {
                    let ring = (-since / 0.03).exp() * (since * 60.0 * std::f64::consts::TAU).cos();
                    z += strength * ring as f32;
                }
            }
            if let Some(peak) = det.push(t, [0.0, 0.0, z]).slap {
                slaps.push((t, peak));
            }
        }
        slaps
    }

    #[test]
    fn resting_and_typing_do_not_trigger() {
        assert!(run(3.0, 0.0, &[]).is_empty());
        assert!(run(3.0, 0.05, &[]).is_empty());
    }

    #[test]
    fn one_hit_is_one_slap_despite_ringing() {
        let slaps = run(2.0, 0.01, &[(1.0, 0.8)]);
        assert_eq!(slaps.len(), 1, "{slaps:?}");
        assert!((slaps[0].0 - 1.0).abs() < 0.03);
        assert!(slaps[0].1 > 0.5);
    }

    #[test]
    fn rapid_hits_are_counted_separately() {
        let hits = [(1.0, 0.8), (1.15, 0.8), (1.30, 0.8), (1.45, 0.8)];
        assert_eq!(run(2.0, 0.01, &hits).len(), 4);
    }

    #[test]
    fn hits_inside_the_cooldown_merge() {
        assert_eq!(run(2.0, 0.01, &[(1.0, 0.8), (1.04, 0.8)]).len(), 1);
    }

    #[test]
    fn harder_hits_report_larger_peaks() {
        let soft = run(2.0, 0.0, &[(1.0, 0.3)])[0].1;
        let hard = run(2.0, 0.0, &[(1.0, 1.5)])[0].1;
        assert!(hard > soft * 3.0);
    }

    #[test]
    fn slow_tilt_moves_gravity_without_a_slap() {
        let mut det = Detector::new(Config::default());
        let mut slapped = false;
        for i in 0..(4.0 * RATE) as usize {
            let t = i as f64 / RATE;
            let roll = (t / 4.0) as f32 * 0.6;
            slapped |= det.push(t, [roll.sin(), 0.0, -roll.cos()]).slap.is_some();
        }
        assert!(!slapped);
        assert!(det.gravity()[0] > 0.4);
    }
}
