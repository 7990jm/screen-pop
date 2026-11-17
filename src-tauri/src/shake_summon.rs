//! Detects the "wiggle the cursor to summon a can" gesture from the global
//! cursor stream. Pure and clock-free so it can be tested with scripted input.

use std::collections::VecDeque;

#[derive(Clone, Copy)]
pub struct Config {
    /// How far back to look, seconds.
    pub window: f64,
    /// Left/right direction changes required inside the window.
    pub reversals: u32,
    /// A direction change only counts after the cursor has come back this
    /// far, so hand tremor and slow corrections are ignored. Pixels.
    pub swing: f64,
    /// Mean horizontal speed required over the window, px/s.
    pub speed: f64,
    /// Quiet time after firing, seconds.
    pub cooldown: f64,
}

impl Default for Config {
    fn default() -> Self {
        Config { window: 0.5, reversals: 4, swing: 40.0, speed: 1400.0, cooldown: 0.6 }
    }
}

pub struct ShakeDetector {
    cfg: Config,
    samples: VecDeque<(f64, f64)>,
    last_fire: f64,
}

impl ShakeDetector {
    pub fn new(cfg: Config) -> Self {
        ShakeDetector { cfg, samples: VecDeque::new(), last_fire: f64::NEG_INFINITY }
    }

    /// Forget recent motion, e.g. while a can is being dragged.
    pub fn reset(&mut self) {
        self.samples.clear();
    }

    /// Feed the cursor's x at time `t` (seconds). True when a shake completes.
    pub fn push(&mut self, t: f64, x: f64) -> bool {
        self.samples.push_back((t, x));
        while self.samples.front().is_some_and(|&(t0, _)| t - t0 > self.cfg.window) {
            self.samples.pop_front();
        }
        if t - self.last_fire < self.cfg.cooldown || self.samples.len() < 3 {
            return false;
        }

        let mut travel = 0.0;
        let mut reversals = 0;
        // Direction of travel (+1 / -1) and the furthest point reached in it.
        let mut heading = 0.0;
        let mut extreme = self.samples[0].1;
        let mut prev = extreme;
        for &(_, x) in self.samples.iter().skip(1) {
            travel += (x - prev).abs();
            prev = x;
            if heading == 0.0 {
                if (x - extreme).abs() >= self.cfg.swing {
                    heading = (x - extreme).signum();
                    extreme = x;
                }
            } else if (x - extreme) * heading > 0.0 {
                extreme = x;
            } else if (extreme - x) * heading >= self.cfg.swing {
                reversals += 1;
                heading = -heading;
                extreme = x;
            }
        }

        let fired = reversals >= self.cfg.reversals && travel / self.cfg.window >= self.cfg.speed;
        if fired {
            self.last_fire = t;
            self.samples.clear();
        }
        fired
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HZ: f64 = 125.0;

    /// Triangle wave of the given half-width and swing time, sampled at HZ.
    fn zigzag(det: &mut ShakeDetector, from: f64, seconds: f64, half_width: f64, swing_time: f64) -> u32 {
        let mut fires = 0;
        for i in 0..(seconds * HZ) as usize {
            let t = i as f64 / HZ;
            let phase = (t / swing_time) % 2.0;
            let x = 800.0 + half_width * if phase < 1.0 { 2.0 * phase - 1.0 } else { 3.0 - 2.0 * phase };
            fires += det.push(from + t, x) as u32;
        }
        fires
    }

    #[test]
    fn fast_wiggle_fires() {
        let mut det = ShakeDetector::new(Config::default());
        assert_eq!(zigzag(&mut det, 0.0, 0.6, 120.0, 0.07), 1);
    }

    #[test]
    fn straight_fast_move_does_not_fire() {
        let mut det = ShakeDetector::new(Config::default());
        let fired = (0..200).any(|i| det.push(i as f64 / HZ, i as f64 * 30.0));
        assert!(!fired);
    }

    #[test]
    fn slow_back_and_forth_does_not_fire() {
        let mut det = ShakeDetector::new(Config::default());
        assert_eq!(zigzag(&mut det, 0.0, 3.0, 120.0, 0.4), 0);
    }

    #[test]
    fn tiny_jitter_does_not_fire() {
        let mut det = ShakeDetector::new(Config::default());
        assert_eq!(zigzag(&mut det, 0.0, 2.0, 8.0, 0.02), 0);
    }

    #[test]
    fn continuous_shaking_respects_the_cooldown() {
        let mut det = ShakeDetector::new(Config::default());
        let fires = zigzag(&mut det, 0.0, 2.4, 120.0, 0.07);
        assert!((2..=4).contains(&fires), "{fires}");
    }
}
