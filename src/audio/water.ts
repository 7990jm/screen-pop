// What the liquid should sound like this frame, worked out from what the
// liquid engine measured. Kept apart from the playing of it (AudioBus) so
// that it can be tested against numbers taken from the engine.

export type WaterInput = {
  /** Drink leaving cans' mouths, in cans per second. */
  pour: number;
  /** The engine's splash measure (see F_SPLASH): thousands of px/s of speed
   *  lost by fast liquid, peak-held. */
  splash: number;
  /** The engine's slosh measure (see F_SLOSH): summed speeds, thousands of px/s. */
  slosh: number;
  /** Particles of liquid there are. */
  count: number;
  /** How fizzy the liquid is, 0 to 1. */
  fizz: number;
  /** Seconds since the last frame. */
  dt: number;
};

export type WaterSound = {
  /** Loudness, 0 to 1, of each continuous sound. */
  pour: number;
  patter: number;
  slosh: number;
  fizz: number;
  /** How bright the slosh is, 0 (dull, slow) to 1. */
  bright: number;
  /** A splash to play now, if liquid has just landed. */
  splash: { size: "small" | "mid" | "big"; gain: number } | null;
};

/** Pouring at this many cans a second is at full loudness. A can tipped
 *  right over empties in about five seconds. */
const POUR_FULL = 0.25;
/** Splash measure at which the patter of a landing stream is at its loudest;
 *  a full stream from one can measures about 17. */
const PATTER_FULL = 30;
const PATTER_MAX = 0.8;
/** Splash measure below which nothing is heard as a separate splash, and
 *  from which a splash is a middling and a big one. Measured: 36 particles
 *  dropped into a pool 17, a full can 60, 225 particles 84, 900 particles 213. */
const SPLASH_FROM = 14;
const SPLASH_MID = 35;
const SPLASH_BIG = 120;
/** A splash must stand this far above the going rate of landing, so that a
 *  steady stream or a rolling pool is not a string of separate splashes. */
const SPLASH_ABOVE = 2;
/** And this far above the last splash heard (which fades from memory over
 *  a quarter of a second), so that one landing is not heard many times. */
const SPLASH_AGAIN = 2.2;
/** Average speed (px/s) of the liquid from which it is heard to slosh and
 *  at which it is loudest. Measured: 15 to 75 at rest, 300 to 500 when the
 *  screen is tilted or turned. */
const SLOSH_FROM = 110;
const SLOSH_FULL = 460;
/** Particles from which a pool sloshes at full loudness. */
const SLOSH_BODY = 2500;

const clamp = (v: number) => Math.max(0, Math.min(1, v));

export class WaterEar {
  private landing = 0;
  private usual = 0;
  private before = 0;
  private heard = 0;
  private quiet = 0;

  hear(m: WaterInput): WaterSound {
    const ease = (seconds: number) => 1 - Math.exp(-m.dt / seconds);
    this.landing += (m.splash - this.landing) * ease(0.15);
    this.usual += (m.splash - this.usual) * ease(0.6);
    this.quiet -= m.dt;

    // A load of liquid lands over several frames, the measure climbing as
    // it does. The first of it is heard at once as a small splash; if it
    // goes on to be well over what was last heard, a bigger one follows.
    let splash: WaterSound["splash"] = null;
    this.heard *= 0.5 ** (m.dt / 0.25);
    const rising = m.splash > this.before * 1.1;
    if (rising && this.quiet <= 0 && m.splash > SPLASH_FROM && m.splash > this.usual * SPLASH_ABOVE && m.splash > this.heard * SPLASH_AGAIN) {
      const size = m.splash < SPLASH_MID ? "small" : m.splash < SPLASH_BIG ? "mid" : "big";
      const [from, to] = size === "small" ? [SPLASH_FROM, SPLASH_MID] : size === "mid" ? [SPLASH_MID, SPLASH_BIG] : [SPLASH_BIG, SPLASH_BIG * 3];
      splash = { size, gain: 0.4 + 0.6 * clamp((m.splash - from) / (to - from)) };
      this.heard = m.splash;
      this.quiet = 0.07;
    }
    this.before = m.splash;

    const speed = m.count > 50 ? (m.slosh * 1000) / m.count : 0;
    const moving = clamp((speed - SLOSH_FROM) / (SLOSH_FULL - SLOSH_FROM));
    return {
      pour: clamp(m.pour / POUR_FULL) ** 0.6,
      patter: PATTER_MAX * clamp(this.landing / PATTER_FULL) ** 0.7,
      slosh: moving * Math.min(1, Math.sqrt(m.count / SLOSH_BODY)),
      bright: moving,
      fizz: m.fizz * clamp(m.count / 800),
      splash,
    };
  }
}
