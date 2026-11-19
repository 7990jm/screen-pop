// Particle fluid using Position Based Fluids (Macklin & Müller, 2013): each
// step predicts where particles would go, then nudges positions until no
// particle is more crowded than resting liquid, and derives velocities from
// the corrected positions. That makes it stable at large time steps, which
// is why it is the usual choice for real-time liquid.
//
// Everything is in screen pixels with y pointing down.

/** Resting distance between neighbouring particles. */
export const SPACING = 8;
/** Liquid one particle stands for, in square pixels. */
export const PARTICLE_AREA = SPACING * SPACING;
/** Kernel radius: how far a particle "feels" its neighbours. */
const H = 18;
const H2 = H * H;
const RADIUS = SPACING / 2;
const COHESION_REST = SPACING * 0.85;
const ITERATIONS = 4;
/** Softens the constraint so nearly isolated particles are not flung. */
const RELAXATION = 0.03;
/** Blends each particle's velocity toward its neighbours' (XSPH), which
 *  reads as viscosity and keeps the surface from boiling. */
const VISCOSITY = 0.06;
/** The same blend deep inside a pool, reached at BULK_NEIGHBOURS neighbours. */
const BULK_VISCOSITY = 0.75;
const BULK_NEIGHBOURS = 16;
/** Surface tension: neighbours further apart than COHESION_REST pull toward each other, up to the kernel radius. In the bulk the
 *  pulls cancel; at a surface they add up to an inward tug, which is what
 *  holds a falling stream together instead of letting it bead. */
/** Pull (px/s²) between two particles at the kernel radius, and the most
 *  all of a particle's neighbours may pull on it together. */
const COHESION = 900;
/** A particle with fewer neighbours than this is in a thin stream or spray,
 *  where the pull would bunch it into beads; it is left alone. */
const COHESION_NEIGHBOURS = 8;
const COHESION_MAX = 3200;
const MAX_NEIGHBOURS = 64;
/** No correction may move a particle further than this in one iteration. */
const MAX_PUSH = SPACING * 0.6;
const MAX_SPEED = 2600;
/** Share of its speed along a wall that liquid touching the wall keeps each
 *  step. Liquid rushing into a wall is squeezed hard there; on a frictionless
 *  wall that squeeze became a jet climbing to the top of the screen. */
const WALL_GRIP = 0.82;
/** Sideways grip of a ledge on the liquid resting on it, per step. */
const LEDGE_GRIP = 0.985;
/** Same for the floor: without it a thin film would slide forever. */
const BED_GRIP = 0.99;
/** The top of the screen is closed off once the downward share of gravity
 *  falls below this. */
const LID_FROM = 0.5;
/** Space above the screen in which liquid is still simulated. */
const HEADROOM = 2400;
/** Width of the columns used to report where the surface is, and the
 *  height of the slices each column is cut into. */
const COLUMN = 24;
const SLICE = 12;
/** How quickly a particle's colour drifts toward its neighbours', per step.
 *  Different drinks poured together blend instead of staying speckled. */
const COLOUR_MIX = 0.05;
/** A particle counts as part of a body of liquid (rather than spray) once it
 *  has this many neighbours. */
const BODY_NEIGHBOURS = 5;
/** When this full, liquid lying on the floor is folded into the base level. */
const CROWDED = 0.85;
const ABSORB_PER_STEP = 60;
/** Once the average particle is slower than this (px/s) and none is moving
 *  fast, for this many steps, the liquid stops being simulated until
 *  something disturbs it. */
const REST_SPEED = 12;
const REST_FASTEST = 90;
const REST_STEPS = 60;

// 2D smoothing kernels.
const POLY6 = 4 / (Math.PI * H2 * H2 * H2 * H2);
const SPIKY_GRAD = -30 / (Math.PI * H2 * H2 * H);

const PACKING = 0.7;

/** Density of liquid at rest: particles on a square lattice one SPACING apart. */
const REST_DENSITY = (() => {
  let sum = 0;
  const reach = Math.ceil(H / SPACING);
  for (let i = -reach; i <= reach; i++)
    for (let j = -reach; j <= reach; j++) {
      const r2 = (i * i + j * j) * SPACING * SPACING;
      if (r2 < H2) sum += POLY6 * (H2 - r2) ** 3;
    }
  // A few solver passes never quite hold liquid apart against gravity, so a
  // pool settles denser than the lattice. Aiming for a slightly lower
  // density cancels that and keeps the volume on screen honest.
  return sum * PACKING;
})();

/** Half-width of the drain hole, and how far along the floor it draws
 *  liquid toward itself. */
const DRAIN_MOUTH = 40;
const DRAIN_REACH = 700;
/** Pull (px/s²) on liquid right at an open drain, straight toward the hole.
 *  It fades to nothing at DRAIN_FUNNEL pixels away. Pulling down as well as
 *  in is what drags the surface into a funnel over the hole. */
const DRAIN_PULL = 8000;
const DRAIN_FUNNEL = 420;
/** Pull (px/s²) on liquid lying on the floor anywhere else, so that the
 *  last thin film also finds its way out. */
const DRAIN_FILM_PULL = 2200;
/** How fast the settled base level sinks while the drain is open, px/s. */
const DRAIN_BASE = 45;

/** A horizontal ledge liquid can land on from above (a window's top edge). */
export type Ledge = { x1: number; x2: number; y: number };
/** A can, as an oriented box that liquid is pushed out of. */
export type Box = { x: number; y: number; cos: number; sin: number; hw: number; hh: number };
/** What the liquid is doing in a band just around a can: how much of the
 *  band it fills (0..1), its mean velocity (px/s) and the rate it turns
 *  about the can's centre (rad/s, positive turning +x toward +y). */
export type Sample = { wet: number; ux: number; uy: number; omega: number };
export const NO_LIQUID: Sample = Object.freeze({ wet: 0, ux: 0, uy: 0, omega: 0 });
/** Thickness (px) of the band around a can that `sampleAround` looks at. */
const BAND = H;
/** Share of the band's area that liquid must fill for the can to count as
 *  fully wet. A can floating half under fills about half its band. */
const BAND_FULL = 0.45;

/** Layout of the shared readout: [count, baseLevel, r, g, b, load]. `load`
 *  is the share of real time the simulation is using; above 1 it cannot keep
 *  up and everything runs in slow motion. */
export const F_COUNT = 0;
export const F_BASE = 1;
export const F_RGB = 2;
export const F_LOAD = 5;
/** Screen y of the liquid surface over an open drain, or -1 when the drain
 *  is plugged or dry. */
export const F_FUNNEL = 6;
/** What the liquid is doing, for the sound of it (see `listen` in LfSim).
 *  Splash: speed lost this instant by liquid that was moving fast, summed
 *  over the particles, in thousands of px/s; it jumps when liquid lands and
 *  dies away over about a tenth of a second. */
export const F_SPLASH = 7;
/** Slosh: how much liquid is on the move, as the particles' speeds summed
 *  (each counted up to `SLOSH_CAP`), in thousands of px/s. */
export const F_SLOSH = 8;
/** Particles going down the drain, per second. */
export const F_DRAINING = 9;
export const FLUID_INFO = 10;
/** Speed (px/s) above which a particle that slows is heard to have landed,
 *  and the most one particle's speed counts toward the slosh. */
export const SPLASH_FROM = 400;
export const SLOSH_CAP = 600;
/** Per particle in the shared buffer: x, y, vx, vy, then colour r, g, b. */
export const FLUID_STRIDE = 7;

export class Fluid {
  count = 0;
  /** Depth of settled liquid covering the whole floor. Once there are more
   *  particles than can be simulated, the bottom of the pool turns into this
   *  rising level, so the screen can keep filling without limit. */
  baseLevel = 0;
  asleep = true;
  /** Share of real time the simulation is using, passed through to the readout. */
  load = 0;
  ledges: Ledge[] = [];
  /** Pool depth per column as measured by another liquid engine. When set,
   *  it is what `surface` reports instead of this solver's own liquid, and
   *  `cans` (by can id) is what `sampleAround` reports. */
  external: { depths: Float32Array; column: number; cans?: Map<number, Sample> } | null = null;
  /** For the sound of the liquid: each particle's speed a step ago, how
   *  many there were, whether any has been dropped since, and the measures
   *  published. */
  private readonly lastSpeed: Float32Array;
  private lastCount = 0;
  private shuffled = false;
  private splash = 0;
  private slosh = 0;
  private draining = 0;
  private taken = 0;
  /** Where along the floor the drain hole is, or null while it is plugged. */
  drain: number | null = null;
  boxes: Box[] = [];

  private readonly x: Float32Array;
  private readonly y: Float32Array;
  private readonly vx: Float32Array;
  private readonly vy: Float32Array;
  private readonly px: Float32Array;
  private readonly py: Float32Array;
  private readonly lambda: Float32Array;
  private readonly dx: Float32Array;
  private readonly dy: Float32Array;
  /** Colour of each particle, r, g, b in 0..1. */
  private readonly rgb: Float32Array;
  private readonly rgbNext: Float32Array;
  private filled = new Uint8Array(1);
  private slices = 1;
  private readonly near: Int32Array;
  private readonly nearCount: Uint8Array;
  /** Set for particles pressed against a side wall this step. */
  private readonly atWall: Uint8Array;
  private readonly order: Int32Array;
  private cellStart = new Int32Array(1);
  private cols = 1;
  private rows = 1;
  private surfaceY = new Float32Array(1);
  private flowSum = new Float32Array(1);
  private flowN = new Uint16Array(1);
  private flowX = new Float32Array(1);
  private width = 1;
  private floor = 1;
  private restFor = 0;
  private lidded = false;
  private scan = 0;
  private readonly baseTint = [1, 1, 1];

  constructor(
    readonly max: number,
    /** Shared with the renderer; see FLUID_STRIDE and FLUID_INFO. */
    private readonly out: Float32Array,
    private readonly info: Float32Array,
    /** Drink colours by index, as r, g, b triples in 0..1. */
    private readonly palette: number[],
  ) {
    const f = () => new Float32Array(max);
    [this.x, this.y, this.vx, this.vy, this.px, this.py, this.lambda, this.dx, this.dy] = [f(), f(), f(), f(), f(), f(), f(), f(), f()];
    this.lastSpeed = f();
    this.rgb = new Float32Array(max * 3);
    this.rgbNext = new Float32Array(max * 3);
    this.near = new Int32Array(max * MAX_NEIGHBOURS);
    this.nearCount = new Uint8Array(max);
    this.atWall = new Uint8Array(max);
    this.order = new Int32Array(max);
  }

  resize(width: number, floor: number) {
    this.width = width;
    this.floor = floor;
    this.cols = Math.ceil(width / H) + 1;
    this.rows = Math.ceil((floor + HEADROOM) / H) + 1;
    this.cellStart = new Int32Array(this.cols * this.rows + 1);
    this.surfaceY = new Float32Array(Math.ceil(width / COLUMN) + 1).fill(floor);
    this.slices = Math.ceil(floor / SLICE) + 1;
    this.filled = new Uint8Array(this.surfaceY.length * this.slices);
    this.flowSum = new Float32Array(this.surfaceY.length);
    this.flowN = new Uint16Array(this.surfaceY.length);
    this.flowX = new Float32Array(this.surfaceY.length);
    this.wake();
  }

  wake() {
    this.asleep = false;
    this.restFor = 0;
  }

  /** Total liquid on screen in square pixels. */
  get volume() {
    return this.count * PARTICLE_AREA + this.baseLevel * this.width;
  }

  /** Where settled liquid lies: the floor, raised by the base level. */
  private get bed() {
    return this.floor - this.baseLevel;
  }

  /** Screen y of the liquid surface at x (the bed where it is dry). */
  surface(x: number) {
    if (this.external) {
      const { depths, column } = this.external;
      return this.floor - (depths[Math.min(depths.length - 1, Math.max(0, Math.floor(x / column)))] ?? 0);
    }
    const c = Math.min(this.surfaceY.length - 1, Math.max(0, Math.floor(x / COLUMN)));
    return Math.min(this.surfaceY[c], this.bed);
  }

  /** Sideways speed of the pool at x, px/s (0 where it is dry). */
  flow(x: number) {
    if (this.external) return 0;
    return this.flowX[Math.min(this.flowX.length - 1, Math.max(0, Math.floor(x / COLUMN)))];
  }

  private toBase(i: number) {
    const rise = PARTICLE_AREA / this.width;
    const mix = rise / (this.baseLevel + rise);
    for (let k = 0; k < 3; k++) this.baseTint[k] += (this.rgb[i * 3 + k] - this.baseTint[k]) * mix;
    this.baseLevel += rise;
  }

  private drop(i: number) {
    this.shuffled = true;
    const last = --this.count;
    this.x[i] = this.x[last];
    this.y[i] = this.y[last];
    this.vx[i] = this.vx[last];
    this.vy[i] = this.vy[last];
    this.rgb.copyWithin(i * 3, last * 3, last * 3 + 3);
  }

  /** Add particles: x, y, vx, vy, colour index for each. */
  emit(data: Float32Array) {
    for (let k = 0; k + 4 < data.length; k += 5) {
      if (this.count >= this.max) {
        // No room left to simulate it: it still counts, as settled liquid.
        this.rgb.set(this.palette.slice(data[k + 4] * 3, data[k + 4] * 3 + 3), (this.max - 1) * 3);
        this.toBase(this.max - 1);
        continue;
      }
      const i = this.count++;
      this.x[i] = data[k];
      this.y[i] = data[k + 1];
      this.vx[i] = data[k + 2];
      this.vy[i] = data[k + 3];
      this.rgb.set(this.palette.slice(data[k + 4] * 3, data[k + 4] * 3 + 3), i * 3);
    }
    this.wake();
  }

  /** Push all the liquid sideways. */
  shove(vx: number) {
    for (let i = 0; i < this.count; i++) this.vx[i] += vx;
    this.wake();
  }

  /** Toss the liquid upward by up to this speed, as when the desk is hit. */
  jolt(speed: number) {
    for (let i = 0; i < this.count; i++) this.vy[i] -= speed * (0.4 + 0.6 * Math.random());
    this.wake();
  }

  /** Remove this share of the liquid, wherever it is. */
  remove(share: number) {
    for (let i = this.count - 1; i >= 0; i--) if (Math.random() < share) this.drop(i);
    this.baseLevel *= 1 - share;
    this.wake();
  }

  clear() {
    this.count = 0;
    this.baseLevel = 0;
    this.publish();
  }

  private cell(x: number, y: number) {
    const cx = Math.min(this.cols - 1, Math.max(0, Math.floor(x / H)));
    const cy = Math.min(this.rows - 1, Math.max(0, Math.floor((y + HEADROOM) / H)));
    return cy * this.cols + cx;
  }

  /** Sort particles into grid cells and list each one's neighbours. */
  private findNeighbours() {
    const { px, py, order, cellStart, near, nearCount, count, cols, rows } = this;
    cellStart.fill(0);
    for (let i = 0; i < count; i++) cellStart[this.cell(px[i], py[i]) + 1]++;
    for (let c = 0; c < cellStart.length - 1; c++) cellStart[c + 1] += cellStart[c];
    const fill = cellStart.slice(0, -1);
    for (let i = 0; i < count; i++) order[fill[this.cell(px[i], py[i])]++] = i;

    for (let i = 0; i < count; i++) {
      const cx = Math.min(cols - 1, Math.max(0, Math.floor(px[i] / H)));
      const cy = Math.min(rows - 1, Math.max(0, Math.floor((py[i] + HEADROOM) / H)));
      let n = 0;
      const base = i * MAX_NEIGHBOURS;
      // When the list is full the farthest entry gives way to a nearer one.
      // Simply stopping would keep whichever cells are visited first (left
      // and above), and a crowded particle would then be pushed right.
      let far = -1;
      let farD = 0;
      for (let gy = Math.max(0, cy - 1); gy <= Math.min(rows - 1, cy + 1); gy++)
        for (let gx = Math.max(0, cx - 1); gx <= Math.min(cols - 1, cx + 1); gx++) {
          const c = gy * cols + gx;
          for (let k = cellStart[c]; k < cellStart[c + 1]; k++) {
            const j = order[k];
            if (j === i) continue;
            const ddx = px[i] - px[j];
            const ddy = py[i] - py[j];
            const d = ddx * ddx + ddy * ddy;
            if (d >= H2) continue;
            if (n < MAX_NEIGHBOURS) {
              near[base + n++] = j;
              far = -1;
              continue;
            }
            if (far < 0) {
              farD = 0;
              for (let m = 0; m < n; m++) {
                const q = near[base + m];
                const qx = px[i] - px[q];
                const qy = py[i] - py[q];
                const qd = qx * qx + qy * qy;
                if (qd > farD) {
                  farD = qd;
                  far = m;
                }
              }
            }
            if (d < farD) {
              near[base + far] = j;
              far = -1;
            }
          }
        }
      nearCount[i] = n;
    }
  }

  /** Keep predicted positions inside the screen, on top of ledges and out
   *  of cans. */
  private contain() {
    const { px, py, y, count, width, ledges, boxes, cellStart, order, cols, rows } = this;
    const bed = this.bed - RADIUS;
    for (let i = 0; i < count; i++) {
      if (px[i] < RADIUS) {
        px[i] = RADIUS;
        this.atWall[i] = 1;
      } else if (px[i] > width - RADIUS) {
        px[i] = width - RADIUS;
        this.atWall[i] = 1;
      }
      if (py[i] > bed) py[i] = bed;
      // The top of the screen holds liquid in once it is tipped far over.
      if (this.lidded && py[i] < RADIUS) py[i] = RADIUS;
      // A ledge only stops liquid arriving from above; from below or the
      // side it passes, as it would in front of a window.
      for (const l of ledges)
        if (px[i] > l.x1 && px[i] < l.x2 && y[i] <= l.y - RADIUS + 1 && py[i] > l.y - RADIUS) py[i] = l.y - RADIUS;
    }
    for (const b of boxes) {
      const reach = Math.abs(b.cos) * b.hw + Math.abs(b.sin) * b.hh + RADIUS;
      const rise = Math.abs(b.sin) * b.hw + Math.abs(b.cos) * b.hh + RADIUS;
      const x0 = Math.max(0, Math.floor((b.x - reach) / H));
      const x1 = Math.min(cols - 1, Math.floor((b.x + reach) / H));
      const y0 = Math.max(0, Math.floor((b.y - rise + HEADROOM) / H));
      const y1 = Math.min(rows - 1, Math.floor((b.y + rise + HEADROOM) / H));
      for (let gy = y0; gy <= y1; gy++)
        for (let gx = x0; gx <= x1; gx++) {
          const c = gy * cols + gx;
          for (let k = cellStart[c]; k < cellStart[c + 1]; k++) {
            const i = order[k];
            const rx = px[i] - b.x;
            const ry = py[i] - b.y;
            const lx = b.cos * rx + b.sin * ry;
            const ly = -b.sin * rx + b.cos * ry;
            const ox = b.hw + RADIUS - Math.abs(lx);
            const oy = b.hh + RADIUS - Math.abs(ly);
            if (ox <= 0 || oy <= 0) continue;
            // Leave through the nearer face.
            const mx = ox < oy ? Math.sign(lx || 1) * ox : 0;
            const my = ox < oy ? 0 : Math.sign(ly || 1) * oy;
            px[i] += b.cos * mx - b.sin * my;
            py[i] += b.sin * mx + b.cos * my;
          }
        }
    }
  }

  /** How much liquid surrounds a can and how it moves there, read from the
   *  particles in a band BAND pixels wide around the box (the box itself is
   *  kept clear by `contain`). The turning rate is the band's angular
   *  momentum about the can's centre over its moment of inertia, after the
   *  mean motion is taken out. */
  sampleAround(id: number, b: Box): Sample {
    if (this.external) return this.external.cans?.get(id) ?? NO_LIQUID;
    const { x, y, vx, vy, count, cellStart, order, cols, rows } = this;
    if (count === 0) return NO_LIQUID;
    const ow = b.hw + BAND;
    const oh = b.hh + BAND;
    const reach = Math.abs(b.cos) * ow + Math.abs(b.sin) * oh;
    const rise = Math.abs(b.sin) * ow + Math.abs(b.cos) * oh;
    // The grid was built from the predicted positions a step ago; a cell's
    // margin covers how far particles have moved since.
    const x0 = Math.max(0, Math.floor((b.x - reach) / H) - 1);
    const x1 = Math.min(cols - 1, Math.floor((b.x + reach) / H) + 1);
    const y0 = Math.max(0, Math.floor((b.y - rise + HEADROOM) / H) - 1);
    const y1 = Math.min(rows - 1, Math.floor((b.y + rise + HEADROOM) / H) + 1);
    let n = 0;
    let sx = 0;
    let sy = 0;
    let rx = 0;
    let ry = 0;
    let cross = 0;
    let r2 = 0;
    for (let gy = y0; gy <= y1; gy++)
      for (let gx = x0; gx <= x1; gx++) {
        const c = gy * cols + gx;
        for (let k = cellStart[c]; k < cellStart[c + 1]; k++) {
          const i = order[k];
          // Particles dropped since the grid was built.
          if (i >= count) continue;
          const dx = x[i] - b.x;
          const dy = y[i] - b.y;
          const lx = Math.abs(b.cos * dx + b.sin * dy);
          const ly = Math.abs(-b.sin * dx + b.cos * dy);
          if (lx >= ow || ly >= oh || (lx < b.hw && ly < b.hh)) continue;
          n++;
          sx += vx[i];
          sy += vy[i];
          rx += dx;
          ry += dy;
          cross += dx * vy[i] - dy * vx[i];
          r2 += dx * dx + dy * dy;
        }
      }
    if (n === 0) return NO_LIQUID;
    const ux = sx / n;
    const uy = sy / n;
    const area = 4 * (ow * oh - b.hw * b.hh);
    return {
      wet: Math.min(1, (n * PARTICLE_AREA) / (area * BAND_FULL)),
      ux,
      uy,
      // Σ r × (v − u) = Σ r × v − (Σ r) × u
      omega: (cross - (rx * uy - ry * ux)) / r2,
    };
  }

  /** One pass of the density constraint over every particle. */
  private relax() {
    const { px, py, lambda, dx, dy, near, nearCount, count } = this;
    for (let i = 0; i < count; i++) {
      let density = POLY6 * H2 * H2 * H2;
      let gx = 0;
      let gy = 0;
      let sum = 0;
      const base = i * MAX_NEIGHBOURS;
      for (let n = 0; n < nearCount[i]; n++) {
        const j = near[base + n];
        const rx = px[i] - px[j];
        const ry = py[i] - py[j];
        const r2 = rx * rx + ry * ry;
        if (r2 >= H2) continue;
        const q = H2 - r2;
        density += POLY6 * q * q * q;
        const r = Math.sqrt(r2);
        if (r < 1e-4) continue;
        const g = (SPIKY_GRAD * (H - r) * (H - r)) / (r * REST_DENSITY);
        gx += g * rx;
        gy += g * ry;
        sum += g * g * r2;
      }
      // Only crowding is corrected; liquid is free to thin out and separate.
      const excess = density / REST_DENSITY - 1;
      lambda[i] = excess > 0 ? -excess / (sum + gx * gx + gy * gy + RELAXATION) : 0;
    }
    for (let i = 0; i < count; i++) {
      let mx = 0;
      let my = 0;
      const base = i * MAX_NEIGHBOURS;
      for (let n = 0; n < nearCount[i]; n++) {
        const j = near[base + n];
        const both = lambda[i] + lambda[j];
        if (both === 0) continue;
        let rx = px[i] - px[j];
        let ry = py[i] - py[j];
        const r2 = rx * rx + ry * ry;
        if (r2 >= H2) continue;
        let r = Math.sqrt(r2);
        if (r < 1e-4) {
          // Two particles on the same spot (both clamped into a corner, say).
          // Part them along a direction both agree on, in opposite senses;
          // otherwise they would be pushed the same way and stay together.
          const lo = Math.min(i, j);
          const hi = Math.max(i, j);
          const angle = ((lo * 7919 + hi * 104729) % 360) * (Math.PI / 180);
          const sense = i < j ? 1e-3 : -1e-3;
          rx = Math.cos(angle) * sense;
          ry = Math.sin(angle) * sense;
          r = 1e-3;
        }
        const g = (both * SPIKY_GRAD * (H - r) * (H - r)) / (r * REST_DENSITY);
        mx += g * rx;
        my += g * ry;
      }
      const m = Math.sqrt(mx * mx + my * my);
      const scale = m > MAX_PUSH ? MAX_PUSH / m : 1;
      dx[i] = mx * scale;
      dy[i] = my * scale;
    }
    for (let i = 0; i < count; i++) {
      px[i] += dx[i];
      py[i] += dy[i];
    }
  }

  /** Advance by `dt` seconds under gravity (gx, gy) in px/s². */
  step(dt: number, gx: number, gy: number) {
    this.advance(dt, gx, gy);
    this.hear(dt);
  }

  /** Measure what the liquid did this step that can be heard (see F_SPLASH,
   *  F_SLOSH and F_DRAINING). */
  private hear(dt: number) {
    const { vx, vy, lastSpeed, count } = this;
    let lost = 0;
    let moving = 0;
    if (!this.asleep) {
      // Dropping a particle moves another into its place, so after that the
      // speeds of a step ago belong to other particles: skip the comparison
      // for one step. (New particles go on the end.)
      const comparable = this.shuffled ? 0 : Math.min(count, this.lastCount);
      for (let i = 0; i < count; i++) {
        const speed = Math.hypot(vx[i], vy[i]);
        if (i < comparable && lastSpeed[i] > SPLASH_FROM && speed < lastSpeed[i]) lost += lastSpeed[i] - speed;
        moving += Math.min(speed, SLOSH_CAP);
        lastSpeed[i] = speed;
      }
    }
    this.shuffled = false;
    this.lastCount = count;
    // Held at its peak and let fall away over about a tenth of a second.
    this.splash = Math.max(lost / 1000, this.splash * 0.85 ** (dt * 60));
    this.slosh += (moving / 1000 - this.slosh) * Math.min(1, dt * 15);
    this.draining += (this.taken / dt - this.draining) * Math.min(1, dt * 12);
    this.taken = 0;
  }

  private advance(dt: number, gx: number, gy: number) {
    if (this.asleep || this.count === 0) return;
    this.lidded = gy / (Math.hypot(gx, gy) || 1) < LID_FROM;
    const upright = gy / (Math.hypot(gx, gy) || 1) > 0.95;
    const { x, y, vx, vy, px, py, dx, dy, near, nearCount, rgb, rgbNext } = this;
    if (this.drain !== null) this.runDrain(dt);
    const count = this.count;
    this.atWall.fill(0, 0, count);
    for (let i = 0; i < count; i++) {
      vx[i] += gx * dt;
      vy[i] += gy * dt;
      px[i] = x[i] + vx[i] * dt;
      py[i] = y[i] + vy[i] * dt;
    }
    this.findNeighbours();
    this.contain();
    for (let it = 0; it < ITERATIONS; it++) {
      this.relax();
      this.contain();
    }

    // A wall grips liquid rushing into it (or it jets up the wall), but when
    // the screen is on its side that wall is the floor, and liquid has to
    // run along it as freely as it does along the real floor.
    const gMag = Math.hypot(gx, gy) || 1;
    const sideways = Math.min(1, Math.abs(gx) / gMag);
    const wallGrip = WALL_GRIP + (BED_GRIP - WALL_GRIP) * Math.max(0, (sideways - 0.5) * 2);
    let fastest = 0;
    let total = 0;
    for (let i = 0; i < count; i++) {
      let nvx = (px[i] - x[i]) / dt;
      let nvy = (py[i] - y[i]) / dt;
      if (this.atWall[i]) {
        nvx = 0;
        nvy *= wallGrip;
      }
      let speed = Math.sqrt(nvx * nvx + nvy * nvy);
      if (speed > MAX_SPEED) {
        nvx *= MAX_SPEED / speed;
        nvy *= MAX_SPEED / speed;
        speed = MAX_SPEED;
      }
      vx[i] = nvx;
      vy[i] = nvy;
      x[i] = px[i];
      y[i] = py[i];
      if (speed > fastest) fastest = speed;
      total += speed;
    }
    // Viscosity, using the pre-blend velocities of this step.
    for (let i = 0; i < count; i++) {
      let ax = 0;
      let ay = 0;
      const base = i * MAX_NEIGHBOURS;
      const n = nearCount[i];
      let cx = 0;
      let cy = 0;
      let cr = 0;
      let cg = 0;
      let cb = 0;
      for (let k = 0; k < n; k++) {
        const j = near[base + k];
        cr += rgb[j * 3];
        cg += rgb[j * 3 + 1];
        cb += rgb[j * 3 + 2];
        ax += vx[j] - vx[i];
        ay += vy[j] - vy[i];
        const rx = x[j] - x[i];
        const ry = y[j] - y[i];
        const r = Math.sqrt(rx * rx + ry * ry);
        if (n < COHESION_NEIGHBOURS || r <= COHESION_REST || r >= H) continue;
        const pull = (COHESION * (r - COHESION_REST)) / ((H - COHESION_REST) * r);
        cx += pull * rx;
        cy += pull * ry;
      }
      const c = Math.sqrt(cx * cx + cy * cy);
      const ease = c > COHESION_MAX ? COHESION_MAX / c : 1;
      // Spray and thin streams stay lively; inside a body of liquid the
      // velocities are pulled together much harder, which is what stops a
      // deep or tilted pool from seething.
      const visc = VISCOSITY + (BULK_VISCOSITY - VISCOSITY) * Math.min(1, n / BULK_NEIGHBOURS);
      dx[i] = (n ? (visc * ax) / n : 0) + cx * ease * dt;
      dy[i] = (n ? (visc * ay) / n : 0) + cy * ease * dt;
      const blend = n ? COLOUR_MIX : 0;
      rgbNext[i * 3] = rgb[i * 3] + ((n ? cr / n : 0) - rgb[i * 3]) * blend;
      rgbNext[i * 3 + 1] = rgb[i * 3 + 1] + ((n ? cg / n : 0) - rgb[i * 3 + 1]) * blend;
      rgbNext[i * 3 + 2] = rgb[i * 3 + 2] + ((n ? cb / n : 0) - rgb[i * 3 + 2]) * blend;
    }
    rgb.set(rgbNext.subarray(0, count * 3));
    const resting = this.bed - RADIUS - 0.5;
    for (let i = 0; i < count; i++) {
      vx[i] += dx[i];
      vy[i] += dy[i];
      // (An open drain is pulling the film along the floor; do not hold it.)
      if (y[i] >= resting && this.drain === null) vx[i] *= BED_GRIP;
      for (const l of this.ledges)
        if (Math.abs(y[i] - (l.y - RADIUS)) < 1 && x[i] > l.x1 && x[i] < l.x2) vx[i] *= LEDGE_GRIP;
    }

    this.measureSurface();
    // Settled liquid is only folded into the flat base level while the
    // screen is upright; a flat level makes no sense on a tilted floor.
    if (upright && this.count > this.max * CROWDED) this.absorb();
    this.restFor = total / count < REST_SPEED && fastest < REST_FASTEST ? this.restFor + 1 : 0;
    if (this.restFor > REST_STEPS) this.asleep = true;
  }

  /** Find the top of the pool in each column. Only liquid that reaches down
   *  to the bed counts: a puddle on a window ledge, or spray passing
   *  overhead, must not make cans underneath think they are under water. */
  /** Liquid near the open drain is drawn along the floor toward it, and
   *  whatever reaches the hole is gone. */
  private runDrain(dt: number) {
    const hole = this.drain!;
    const bed = this.bed;
    for (let i = this.count - 1; i >= 0; i--) {
      const dx = hole - this.x[i];
      const off = Math.abs(dx);
      const height = bed - this.y[i];
      if (off < DRAIN_MOUTH && height < DRAIN_MOUTH) {
        this.taken++;
        this.drop(i);
        continue;
      }
      const away = Math.sqrt(dx * dx + height * height);
      if (away < DRAIN_FUNNEL) {
        const pull = (DRAIN_PULL * (1 - away / DRAIN_FUNNEL) * dt) / Math.max(1, away);
        this.vx[i] += dx * pull;
        this.vy[i] += height * pull;
      }
      // Further off, liquid low down is drawn along the floor toward the hole.
      const along = off < DRAIN_REACH && height < DRAIN_REACH * 0.4 ? 3200 * (1 - off / DRAIN_REACH) : 0;
      const film = height < SPACING * 2 ? DRAIN_FILM_PULL : 0;
      if (along > 0 || film > 0) {
        this.vx[i] += Math.sign(dx) * Math.max(along, film) * dt;
      }
    }
    this.baseLevel = Math.max(0, this.baseLevel - DRAIN_BASE * dt);
    this.restFor = 0;
  }

  private measureSurface() {
    const { surfaceY, filled, slices, x, y, nearCount, count, flowSum, flowN, flowX } = this;
    const bed = this.bed;
    filled.fill(0);
    flowSum.fill(0);
    flowN.fill(0);
    for (let i = 0; i < count; i++) {
      if (nearCount[i] < BODY_NEIGHBOURS) continue;
      const c = Math.min(surfaceY.length - 1, Math.max(0, Math.floor(x[i] / COLUMN)));
      const k = Math.floor((bed - y[i]) / SLICE);
      if (k >= 0 && k < slices) filled[c * slices + k] = 1;
      flowSum[c] += this.vx[i];
      flowN[c]++;
    }
    for (let c = 0; c < flowX.length; c++) {
      // Smoothed over time so one fast particle does not yank a can about.
      const now = flowN[c] ? flowSum[c] / flowN[c] : 0;
      flowX[c] += (now - flowX[c]) * 0.2;
    }
    for (let c = 0; c < surfaceY.length; c++) {
      const at = c * slices;
      let top = 0;
      // Climb while the column stays wet, tolerating one empty slice.
      while (top < slices && (filled[at + top] || (top + 1 < slices && filled[at + top + 1]))) top++;
      surfaceY[c] = bed - top * SLICE;
    }
  }

  /** Fold some of the liquid lying on the bed into the base level. */
  private absorb() {
    const bed = this.bed - SPACING * 1.5;
    let taken = 0;
    for (let tries = 0; tries < this.count && taken < ABSORB_PER_STEP; tries++) {
      this.scan = (this.scan + 1) % this.count;
      const i = this.scan;
      if (this.y[i] < bed || this.nearCount[i] < BODY_NEIGHBOURS) continue;
      this.toBase(i);
      this.drop(i);
      taken++;
      if (this.count === 0) break;
    }
  }

  /** Copies of what `publish` wrote, for when memory cannot be shared. */
  snapshot() {
    return { fluid: this.out.slice(0, this.count * FLUID_STRIDE), fluidInfo: this.info.slice() };
  }

  /** Write positions and the base level out for the renderer. */
  publish() {
    const { out, info, x, y, vx, vy, rgb, count } = this;
    for (let i = 0; i < count; i++) {
      out[i * FLUID_STRIDE] = x[i];
      out[i * FLUID_STRIDE + 1] = y[i];
      out[i * FLUID_STRIDE + 2] = vx[i];
      out[i * FLUID_STRIDE + 3] = vy[i];
      out[i * FLUID_STRIDE + 4] = rgb[i * 3];
      out[i * FLUID_STRIDE + 5] = rgb[i * 3 + 1];
      out[i * FLUID_STRIDE + 6] = rgb[i * 3 + 2];
    }
    info[F_BASE] = this.baseLevel;
    info[F_RGB] = this.baseTint[0];
    info[F_RGB + 1] = this.baseTint[1];
    info[F_RGB + 2] = this.baseTint[2];
    info[F_LOAD] = this.load;
    const hole = this.drain;
    // The highest the liquid stands anywhere near the hole: right over it
    // the surface is pulled down and may be dry.
    let over = this.floor;
    if (hole !== null && count > 0)
      for (let off = -360; off <= 360; off += COLUMN) over = Math.min(over, this.surface(hole + off));
    info[F_FUNNEL] = over < this.bed - 1 ? over : -1;
    info[F_COUNT] = count;
    info[F_SPLASH] = this.splash;
    info[F_SLOSH] = this.slosh;
    info[F_DRAINING] = this.draining;
  }
}
