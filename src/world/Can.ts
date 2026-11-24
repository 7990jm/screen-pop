// Rules for one can, independent of physics and drawing.
//
//   sealed ──open() while calm──▶ open ──(poured dry)──▶ empty ──crush()──▶ binned
//      └──open() while swollen, hit hard while swollen, or shaken on
//         well past full──▶ burst ───────────────────────────────────────┘
//
// Shaking swells a can, whoever or whatever does the shaking. Shaken on past
// full it strains, and past its limit it goes off by itself. A burst can
// vents its drink as a jet over the next moments (see World).

export type CanState = "sealed" | "open" | "empty" | "burst";

/** Acceleration (px/s²) below this does not build pressure, so merely
 *  carrying a can around, or letting it fall, is safe. */
export const SHAKE_THRESHOLD = 30_000;
/** Pressure gained per px/s² over the threshold per second. Tuned so about
 *  two and a half seconds of hard shaking swells a can fully. */
export const SHAKE_GAIN = 7e-6;
/** Pressure a sealed can loses per second while it is left alone. */
export const PRESSURE_DECAY = 0.008;
/** How far past full a can may be shaken (in the same units as pressure)
 *  before it bursts by itself. A threshold well beyond full: it takes about
 *  two more seconds of hard shaking. */
export const STRAIN_LIMIT = 0.85;
/** Share of a full can that pours out per second when fully inverted. */
export const POUR_RATE = 0.8;
/** Opening a can shaken past this sprays instead of just hissing. */
export const FOUNTAIN_FROM = 0.15;
/** Opening a can swollen past this bursts it. */
export const BURST_FROM = 0.45;
/** A can swollen past this goes off when a flying can slams into it. */
export const CHAIN_FROM = 0.3;
/** A crush is felt and heard each time it passes one of this many steps. */
export const CRUSH_STEPS = 5;
/** Trackpad force (1 at a normal click, about 3 pressed as hard as it goes)
 *  at which each step gives. */
const CRUSH_FORCES = [1.3, 1.7, 2.1, 2.5, 2.85];
/** How many steps a press of this force crushes a can to. */
export function crushStage(force: number) {
  let stage = 0;
  while (stage < CRUSH_FORCES.length && force >= CRUSH_FORCES[stage]) stage++;
  return stage;
}
/** How dented a can is straight after bursting. */
export const BURST_DENT = 0.25;

export class Can {
  state: CanState = "sealed";
  /** How full, 0 to 1. */
  fill = 1;
  /** Built-up fizz, 0 to 1. */
  pressure = 0;
  /** How far past full it has been shaken; at STRAIN_LIMIT it bursts. */
  strain = 0;
  /** How flattened, 0 to 1. Never goes back down. */
  crushed = 0;

  constructor(readonly brand: number, pressure = 0) {
    this.pressure = pressure;
  }

  /** Feed how hard the can is being thrown about (px/s²), by a hand, by
   *  other cans or by the laptop being shaken; it swells. Returns the power
   *  it burst with if this pushed it past its limit, otherwise 0. */
  shake(accel: number, dt: number): number {
    if (this.state !== "sealed") return 0;
    const gain = SHAKE_GAIN * Math.max(0, accel - SHAKE_THRESHOLD) * dt;
    const room = 1 - this.pressure;
    this.pressure = Math.min(1, this.pressure + gain);
    this.strain += Math.max(0, gain - room);
    return this.strain >= STRAIN_LIMIT ? this.goOff() : 0;
  }

  private goOff(): number {
    const power = this.pressure;
    this.pressure = 0;
    this.strain = 0;
    this.state = "burst";
    this.crushed = BURST_DENT;
    return power;
  }

  /** A hard knock from a flying can. Returns the burst power (0 to 1), or 0
   *  if the can was not swollen enough to go off. */
  knock(): number {
    return this.state === "sealed" && this.pressure >= CHAIN_FROM ? this.goOff() : 0;
  }

  /** Let pressure bleed off while nobody is shaking the can. */
  rest(dt: number) {
    if (this.state !== "sealed") return;
    this.pressure = Math.max(0, this.pressure - PRESSURE_DECAY * dt);
    this.strain = Math.max(0, this.strain - PRESSURE_DECAY * 2 * dt);
  }

  /** Crack the tab. Null if it was not sealed. Otherwise `burst` is the
   *  power (0 to 1) it went off with, or else `spray` is the share of the can
   *  that fizzes out (0 for a calm can). */
  open(): { burst: number; spray: number } | null {
    if (this.state !== "sealed") return null;
    if (this.pressure >= BURST_FROM) return { burst: this.goOff(), spray: 0 };
    this.state = "open";
    const spray = this.pressure > FOUNTAIN_FROM ? Math.min(this.fill, this.pressure * 0.7) : 0;
    this.pressure = 0;
    this.drain(spray);
    return { burst: 0, spray };
  }

  /** Lose up to `amount` through the jet of a burst can. Returns what left. */
  vent(amount: number): number {
    const out = Math.min(this.fill, amount);
    this.fill -= out;
    return out;
  }

  /** Pour for `dt` with the mouth tipped `tip` below level (0 level, 1
   *  straight down). Returns the share of a full can that came out. `share`
   *  overrides how much would leave, for when the mouth decides that. */
  pour(tip: number, dt: number, share = POUR_RATE * tip * dt): number {
    if (this.state !== "open" || tip <= 0) return 0;
    const out = Math.min(this.fill, share);
    this.drain(out);
    return out;
  }

  /** Only a can with nothing left in it gives way. */
  get crushable() {
    return this.state === "empty" || this.state === "burst";
  }

  /** Squeeze toward `level` (0 to 1). Returns how many steps were passed,
   *  or 0 if the can did not give. */
  crush(level: number): number {
    if (!this.crushable) return 0;
    const to = Math.min(1, level);
    if (to <= this.crushed) return 0;
    const steps = Math.floor(to * CRUSH_STEPS + 1e-9) - Math.floor(this.crushed * CRUSH_STEPS + 1e-9);
    this.crushed = to;
    return steps;
  }

  private drain(amount: number) {
    this.fill = Math.max(0, this.fill - amount);
    if (this.fill === 0 && this.state === "open") this.state = "empty";
  }
}
