// The deep part of the pool as a water height per column (shallow water).
//
// The particle engine cannot keep a deep pool still and slows with every
// particle, so below the live surface layer the liquid is kept only as how
// deep it is in each column of the screen, with a sideways speed between
// columns. Higher water pushes toward lower water, so the deep part still
// sloshes, leans when the screen is tipped, and runs to the drain. Its top
// is made solid to the particles riding on it, and it is drawn as the same
// liquid. After Chentanez & Müller, "Real-time Simulation of Large Bodies
// of Water with Small Scale Details", SCA 2010, eqs. 4-9 (depth and
// velocity on a staggered grid, upwind flux), as used before in
// src/gpu/PoolFluid.ts.

/** Width of a column, px. */
export const DEEP_CELL = 20;
/** Speed lost per second, as a share: so a slosh dies away. */
const DAMPING = 0.7;
/** Most a step may move the water, in columns. */
const MAX_COURANT = 0.4;

export class Deep {
  cols = 0;
  /** Depth of each column, px. */
  h = new Float32Array(0);
  /** Sideways speed at the face left of each column (px/s); cols + 1. */
  u = new Float32Array(0);
  /** How far each column's water has drifted sideways, px: so what is drawn
   *  inside it moves with it. */
  drift = new Float32Array(0);
  /** Colour of each column, 0..1. */
  rgb = new Float32Array(0);
  private flux = new Float32Array(0);

  constructor(width: number) {
    this.resize(width);
  }

  resize(width: number) {
    this.cols = Math.max(1, Math.ceil(width / DEEP_CELL));
    this.h = new Float32Array(this.cols);
    this.u = new Float32Array(this.cols + 1);
    this.drift = new Float32Array(this.cols);
    this.rgb = new Float32Array(this.cols * 3).fill(1);
    this.flux = new Float32Array(this.cols + 1);
  }

  clear() {
    this.h.fill(0);
    this.u.fill(0);
  }

  /** Area of liquid held, px². */
  get area() {
    let s = 0;
    for (let i = 0; i < this.cols; i++) s += this.h[i];
    return s * DEEP_CELL;
  }

  col(x: number) {
    return Math.min(this.cols - 1, Math.max(0, Math.floor(x / DEEP_CELL)));
  }

  /** Depth at x, blended between column centres so the top is smooth. */
  depthAt(x: number) {
    const f = x / DEEP_CELL - 0.5;
    const i = Math.floor(f);
    const t = f - i;
    const a = this.h[Math.min(this.cols - 1, Math.max(0, i))];
    const c = this.h[Math.min(this.cols - 1, Math.max(0, i + 1))];
    return a + (c - a) * t;
  }

  /** Pour `area` px² of liquid of colour (r, g, b) into a column. */
  add(i: number, area: number, r: number, g: number, b: number) {
    const was = this.h[i];
    const more = area / DEEP_CELL;
    const now = was + more;
    if (now <= 0) return;
    const k = more / now;
    this.rgb[i * 3] += (r - this.rgb[i * 3]) * k;
    this.rgb[i * 3 + 1] += (g - this.rgb[i * 3 + 1]) * k;
    this.rgb[i * 3 + 2] += (b - this.rgb[i * 3 + 2]) * k;
    this.h[i] = now;
  }

  /** Advance by dt. (gx, gy): gravity, px/s², y down. `drain`: the columns
   *  the open drain takes from and how fast (px of depth a second), or
   *  null. Returns the area that went down the drain. */
  step(dt: number, gx: number, gy: number, drain: { from: number; to: number; rate: number } | null) {
    const n = this.cols;
    const h = this.h;
    const u = this.u;
    let deepest = 0;
    for (let i = 0; i < n; i++) deepest = Math.max(deepest, h[i]);
    const g = Math.max(1, gy);
    const wave = Math.sqrt(g * deepest);
    const steps = Math.min(16, Math.max(1, Math.ceil((wave * dt) / (MAX_COURANT * DEEP_CELL))));
    const sdt = dt / steps;
    const most = (MAX_COURANT * DEEP_CELL) / sdt;
    let drained = 0;
    for (let s = 0; s < steps; s++) {
      // Speeds: pushed from the higher column toward the lower, plus the
      // sideways pull of a tipped screen.
      for (let i = 1; i < n; i++) {
        if (h[i] <= 0 && h[i - 1] <= 0) {
          u[i] = 0;
          continue;
        }
        let v = u[i] + (-g * (h[i] - h[i - 1]) / DEEP_CELL + gx) * sdt;
        v *= 1 - DAMPING * sdt;
        u[i] = Math.max(-most, Math.min(most, v));
      }
      u[0] = u[n] = 0;
      // What crosses each face, taken from the column it leaves.
      const f = this.flux;
      f[0] = f[n] = 0;
      for (let i = 1; i < n; i++) f[i] = u[i] * (u[i] > 0 ? h[i - 1] : h[i]);
      // No column gives more than it has.
      for (let i = 0; i < n; i++) {
        const out = (Math.max(0, f[i + 1]) - Math.min(0, f[i])) * (sdt / DEEP_CELL);
        if (out > h[i] && out > 0) {
          const k = h[i] / out;
          if (f[i + 1] > 0) f[i + 1] *= k;
          if (f[i] < 0) f[i] *= k;
        }
      }
      for (let i = 0; i < n; i++) {
        // Colour goes along with what flows in.
        const inL = Math.max(0, f[i]) * (sdt / DEEP_CELL);
        const inR = Math.max(0, -f[i + 1]) * (sdt / DEEP_CELL);
        const next = Math.max(0, h[i] - (f[i + 1] - f[i]) * (sdt / DEEP_CELL));
        if (next > 0 && (inL > 0 || inR > 0)) {
          for (let c = 0; c < 3; c++) {
            const own = this.rgb[i * 3 + c];
            const l = i > 0 ? this.rgb[(i - 1) * 3 + c] : own;
            const r = i < n - 1 ? this.rgb[(i + 1) * 3 + c] : own;
            this.rgb[i * 3 + c] = own + ((l - own) * inL + (r - own) * inR) / next;
          }
        }
        this.drift[i] += ((u[i] + u[i + 1]) / 2) * sdt;
        h[i] = next;
      }
      if (drain) {
        for (let i = Math.max(0, drain.from); i <= Math.min(n - 1, drain.to); i++) {
          const take = Math.min(h[i], drain.rate * sdt);
          h[i] -= take;
          drained += take * DEEP_CELL;
        }
      }
    }
    return drained;
  }
}
