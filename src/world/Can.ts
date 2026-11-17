// Rules for one can, independent of physics and drawing.
//
//   sealed ──open() while calm──▶ open ──(poured dry)──▶ empty ──crush()──▶ binned
//      └──open() while swollen, or hit hard while swollen──▶ burst ──────┘
//
// Shaking never bursts a can by itself: it only swells it. A burst can vents
// its drink as a jet over the next moments (see World).

export type CanState = "sealed" | "open" | "empty" | "burst";

/** Hand acceleration (px/s²) below this does not build pressure, so merely
 *  carrying a can around is safe. */
export const SHAKE_THRESHOLD = 30_000;
/** Pressure gained per px/s² over the threshold per second. Tuned so about
 *  two and a half seconds of hard shaking swells a can fully. */
export const SHAKE_GAIN = 7e-6;
/** Pressure a sealed can loses per second while it is left alone. */
export const PRESSURE_DECAY = 0.04;
/** Share of a full can that pours out per second when fully inverted. */
export const POUR_RATE = 0.8;
/** Opening a can shaken past this sprays instead of just hissing. */
export const FOUNTAIN_FROM = 0.15;
/** Opening a can swollen past this bursts it. */
export const BURST_FROM = 0.45;
/** A can swollen past this goes off when a flying can slams into it. */
export const CHAIN_FROM = 0.3;
/** A crush is felt and heard each time it passes one of this many steps. */
export const CRUSH_STEPS = 4;
/** How dented a can is straight after bursting. */
export const BURST_DENT = 0.25;

export class Can {
  state: CanState = "sealed";
  /** How full, 0 to 1. */
  fill = 1;
  /** Built-up fizz, 0 to 1. */
  pressure = 0;
  /** How flattened, 0 to 1. Never goes back down. */
  crushed = 0;

  constructor(readonly brand: number, pressure = 0) {
    this.pressure = pressure;
  }

  /** Feed the acceleration of the hand holding the can; it swells. */
  shake(accel: number, dt: number) {
    if (this.state !== "sealed") return;
    this.pressure = Math.min(1, this.pressure + SHAKE_GAIN * Math.max(0, accel - SHAKE_THRESHOLD) * dt);
  }

  private goOff(): number {
    const power = this.pressure;
    this.pressure = 0;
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
    if (this.state === "sealed") this.pressure = Math.max(0, this.pressure - PRESSURE_DECAY * dt);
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
   *  straight down). Returns the share of a full can that came out. */
  pour(tip: number, dt: number): number {
    if (this.state !== "open" || tip <= 0) return 0;
    const out = Math.min(this.fill, POUR_RATE * tip * dt);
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
