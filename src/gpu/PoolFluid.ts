// The "pool" liquid engine: pooled liquid is a height field, liquid in the
// air is droplets.
//
// After Chentanez & Müller, "Real-time Simulation of Large Bodies of Water
// with Small Scale Details" (SCA 2010), cut down from a lake seen from above
// to the cross-section a screen shows. Liquid is kept as one row of columns,
// each holding a depth h above a bed H, with a velocity u on the face between
// neighbours. The shallow water equations move it:
//
//   u += -g * d(H + h)/dx * dt                    (their eq. 8, section 2.1)
//   h -= d(h_upwind * u)/dx * dt                  (their eq. 4-7)
//
// The columns are upright in the direction of gravity, not of the screen.
// The bed under them is the outline of the screen itself, as it lies when the
// laptop is tipped: level for a level laptop, a V when it stands on a corner,
// the side edge when it is on its side. Turning the laptop turns that outline
// round the liquid, which then runs to wherever is now lowest. Nothing is
// switched over at any angle, so the liquid moves the same way through a
// quarter turn as through a degree.
//
// Liquid that is poured, sprayed or spilt flies as droplets that do not
// interact with each other, and joins the pool where it lands, handing over
// its mass and momentum (their section 2.4). Because a level surface has
// nothing to drive it, a pool left alone comes to rest and stays there.
import type { GpuBox, GpuLedge } from "./MpmFluid";

/** Width of a column, px. */
const DX = 4;
/** Liquid one droplet stands for, in square pixels. */
export const POOL_DROP_AREA = 16;
/** Depth below which a column counts as dry. */
const DRY = 0.05;
/** How quickly flow dies down (per second), and the extra where it is shallow. */
const DAMPING = 2;
const BED_DRAG = 14;
/** A window ledge holds liquid while this share of gravity presses into it. */
const HOLDS_FROM = 0.8;
/** Share of a ledge that no longer holds its liquid spilt per second. */
const SPILL_RATE = 6;
/** Depth (px/s) the open drain takes from the columns over it, and its reach. */
const DRAIN_RATE = 1400;
const DRAIN_REACH = 44;
/** Acceleration (px/s²) toward the open drain of the film left at the end,
 *  and the depth (px) below which liquid counts as that film. Deeper liquid
 *  runs to the hole by itself, down the dip the drain makes; pulled as well,
 *  it heaped up over the hole in a peak. */
const DRAIN_PULL = 1500;
const FILM = 36;
/** Most a column may rise (px) in one frame under a can plunging in; the
 *  rest goes up as spray. */
const MAX_RISE = 10;
/** Share of a can's travel into the liquid passed on to the columns under
 *  it. The paper uses 1; here the cans are floated by a simple spring on the
 *  level beside them, and at 1 the swell a bobbing can raised fed that
 *  spring and the can never stopped bouncing. */
const DISPLACE = 0.6;
/** A can moving slower than this (px/s) does not stir the liquid. */
const STIR_FROM = 150;
/** How quickly (per second) the flow under a can takes up its sideways speed. */
const DRAG_ALONG = 4;
/** The level reported for floating the cans: averaged over this many
 *  columns either side, and following the pool with this delay (s). */
const LEVEL_SPAN = 30;
const LEVEL_LAG = 0.3;
/** Cans are floated only while the screen is within this of upright
 *  (cosine); further over they slide to the low side with the liquid. */
const FLOATS_FROM = 0.9;
/** Landing faster than this (px/s) throws spray back up. */
const SPLASH_FROM = 420;
/** Seconds for undisturbed liquid to lose most of its fizz. */
const FIZZ_FADE = 9;
const MAX_DROPS = 12000;
/** Longest a droplet may stay in the air (s) before it is put in the pool. */
const MAX_FLIGHT = 12;
/** Largest droplet (px²) made when a lot of liquid is thrown at once. */
const BIG_DROP = 48;
/** When the frame turns, each column's liquid is moved across in slices of
 *  about this height (px). */
/** How far (px) the end of a pool tapers out along the floor when drawn. */
const TAPER = 18;
const SLICE = 6;
/** A slice counts as held up if it is within this (px) of the liquid or bed
 *  below it in its new column. */
const HELD_WITHIN = 14;
/** Steepest the surface may stand (rise over run) before its top breaks
 *  off as droplets, and the share of the excess that does so per second. */
const STEEP = 1.3;
const BREAK_RATE = 14;
const BREAK_SPAN = 4;

type Vec = { x: number; y: number };
type Basin = {
  key: string;
  /** Origin, the unit vector along the columns, and the one up out of them. */
  o: Vec; a: Vec; n: Vec;
  cols: number;
  h: Float32Array; u: Float32Array; flux: Float32Array;
  /** Height of the bed under each column and of the roof over it; a column
   *  with its bed above its roof lies outside the screen. */
  bed: Float32Array; roof: Float32Array;
  r: Float32Array; g: Float32Array; b: Float32Array;
  /** Closed ends, or open ones liquid runs off (a ledge). */
  walled: boolean;
  /** Set each step: does gravity currently hold liquid in it? */
  holds: boolean;
};
type Drop = { x: number; y: number; vx: number; vy: number; area: number; r: number; g: number; b: number; age: number };

export class PoolFluid {
  static async create(width: number, floor: number, palette: number[]): Promise<PoolFluid> {
    return new PoolFluid(width, floor, palette);
  }

  readonly solver = "pool" as const;
  readonly particleArea = POOL_DROP_AREA;
  readonly canvas = document.createElement("canvas");
  readonly columnWidth = DX;
  /** Depth of the pool (px) over each column of the floor, for floating the
   *  cans. */
  depths: Float32Array;
  /** Whether any liquid is about. */
  active = false;
  /** Whether it is still moving (or fizzing) and so needs frames. */
  busy = false;

  private readonly ctx: CanvasRenderingContext2D;
  /** The pool itself; its frame turns with gravity. */
  private readonly tank: Basin;
  private ledges: Basin[] = [];
  private drops: Drop[] = [];
  private gravity: Vec = { x: 0, y: 5200 };
  private drain: { x: number; open: boolean } = { x: 0, open: false };
  private boxes: GpuBox[] = [];
  private fizz = 0;
  private time = 0;
  private still = 0;

  private constructor(private readonly width: number, private readonly floor: number, private readonly palette: number[]) {
    Object.assign(this.canvas.style, { position: "fixed", inset: "0", width: "100vw", height: "100vh", pointerEvents: "none" });
    this.ctx = this.canvas.getContext("2d")!;
    this.depths = new Float32Array(Math.ceil(width / DX));
    // Columns enough to span the screen whichever way it is turned.
    const reach = Math.hypot(width, floor) / 2 + DX;
    this.tank = this.make("tank", { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: -1 }, 2 * reach, true);
    this.aim();
    this.resize();
  }

  private make(key: string, o: Vec, a: Vec, n: Vec, length: number, walled: boolean): Basin {
    const cols = Math.max(1, Math.round(length / DX));
    const f = () => new Float32Array(cols);
    return {
      key, o, a, n, cols, h: f(), u: new Float32Array(cols + 1), flux: new Float32Array(cols + 1),
      bed: f(), roof: f().fill(Infinity), r: f(), g: f(), b: f(), walled, holds: true,
    };
  }

  private get basins() {
    return [this.tank, ...this.ledges];
  }

  /** Point the tank's columns along gravity: work out the bed and roof the
   *  screen's outline gives each column, and carry the liquid across from
   *  the frame it was in. */
  private aim() {
    const tank = this.tank;
    const size = Math.hypot(this.gravity.x, this.gravity.y) || 1;
    const n = { x: -this.gravity.x / size, y: -this.gravity.y / size };
    const a = { x: -n.y, y: n.x };
    const c = { x: this.width / 2, y: this.floor / 2 };
    const half = (tank.cols * DX) / 2;
    const o = { x: c.x - a.x * half, y: c.y - a.y * half };
    const turned = Math.abs(a.x - tank.a.x) + Math.abs(a.y - tank.a.y) > 1e-6;

    // The liquid as it stands, cut into slices that keep their place on the
    // screen while the columns turn under them.
    const { cols } = tank;
    type Slice = { x: number; y: number; thick: number; speed: number; r: number; g: number; b: number; vx: number; vy: number };
    const slices: Slice[] = [];
    if (turned) {
      for (let i = 0; i < cols; i++) {
        if (tank.h[i] <= DRY) continue;
        const count = Math.max(1, Math.round(tank.h[i] / SLICE));
        const thick = tank.h[i] / count;
        const speed = (tank.u[i] + tank.u[i + 1]) / 2;
        for (let k = 0; k < count; k++) {
          const s = (i + 0.5) * DX;
          const t = tank.bed[i] + (k + 0.5) * thick;
          slices.push({
            x: tank.o.x + tank.a.x * s + tank.n.x * t, y: tank.o.y + tank.a.y * s + tank.n.y * t,
            thick, speed, r: tank.r[i], g: tank.g[i], b: tank.b[i], vx: tank.a.x * speed, vy: tank.a.y * speed,
          });
        }
      }
    }
    tank.o = o;
    tank.a = a;
    tank.n = n;
    // Each column is a line up through the screen; where it enters and
    // leaves the screen's outline are its bed and its roof.
    for (let i = 0; i < cols; i++) {
      const px = o.x + a.x * (i + 0.5) * DX;
      const py = o.y + a.y * (i + 0.5) * DX;
      let lo = -Infinity;
      let hi = Infinity;
      const clip = (start: number, step: number, max: number) => {
        if (Math.abs(step) < 1e-9) {
          if (start < 0 || start > max) { lo = Infinity; hi = -Infinity; }
          return;
        }
        const t0 = (0 - start) / step;
        const t1 = (max - start) / step;
        lo = Math.max(lo, Math.min(t0, t1));
        hi = Math.min(hi, Math.max(t0, t1));
      };
      clip(px, n.x, this.width);
      clip(py, n.y, this.floor);
      tank.bed[i] = lo;
      tank.roof[i] = hi;
    }
    if (!turned) return;

    // Each slice goes to the column it now stands over. One that has liquid
    // (or the bed) directly beneath it is still part of the pool. One that
    // does not is no longer held up by anything: it was resting on what has
    // become a wall or the ceiling. That liquid comes away and falls through
    // the air as droplets, as it does when a glass is turned over quickly,
    // instead of creeping round the edge of the screen.
    const inside = (i: number) => tank.bed[i] < tank.roof[i];
    const perColumn: { slice: Slice; t: number }[][] = Array.from({ length: cols }, () => []);
    for (const slice of slices) {
      const x = slice.x - o.x;
      const y = slice.y - o.y;
      let j = Math.max(0, Math.min(cols - 1, Math.floor((x * a.x + y * a.y) / DX)));
      if (!inside(j)) {
        // Just outside the outline (rounding): the nearest column inside it.
        for (let d = 1; d < cols; d++) {
          if (j - d >= 0 && inside(j - d)) { j -= d; break; }
          if (j + d < cols && inside(j + d)) { j += d; break; }
        }
      }
      perColumn[j].push({ slice, t: x * n.x + y * n.y });
    }
    tank.h.fill(0);
    const flow = new Float32Array(cols);
    for (let j = 0; j < cols; j++) {
      const stack = perColumn[j];
      if (stack.length === 0) continue;
      stack.sort((p, q) => p.t - q.t);
      let depth = 0;
      let r = 0, g = 0, b = 0;
      for (const { slice, t } of stack) {
        const held = t - slice.thick / 2 <= tank.bed[j] + depth + HELD_WITHIN;
        if (held || this.drops.length >= MAX_DROPS) {
          depth += slice.thick;
          flow[j] += slice.thick * (slice.vx * a.x + slice.vy * a.y);
          r += slice.thick * slice.r;
          g += slice.thick * slice.g;
          b += slice.thick * slice.b;
        } else {
          this.drops.push({ x: slice.x, y: slice.y, vx: slice.vx, vy: slice.vy, area: slice.thick * DX, r: slice.r, g: slice.g, b: slice.b, age: 0 });
        }
      }
      tank.h[j] = depth;
      if (depth > 0) {
        tank.r[j] = r / depth;
        tank.g[j] = g / depth;
        tank.b[j] = b / depth;
      }
    }
    for (let i = 1; i < cols; i++) {
      const both = tank.h[i - 1] + tank.h[i];
      tank.u[i] = both > 0 ? (flow[i - 1] + flow[i]) / both : 0;
    }
  }

  resize() {
    const ratio = devicePixelRatio;
    this.canvas.width = Math.round(innerWidth * ratio);
    this.canvas.height = Math.round(innerHeight * ratio);
    this.render();
  }

  /** Add liquid: x, y, vx, vy (pixels, pixels per second) and a colour index
   *  for each droplet. */
  emit(data: Float32Array | number[]) {
    const n = Math.floor(data.length / 5);
    for (let i = 0; i < n && this.drops.length < MAX_DROPS; i++) {
      const c = data[i * 5 + 4] * 3;
      this.drops.push({
        x: data[i * 5], y: data[i * 5 + 1], vx: data[i * 5 + 2], vy: data[i * 5 + 3], area: POOL_DROP_AREA,
        r: this.palette[c], g: this.palette[c + 1], b: this.palette[c + 2], age: 0,
      });
    }
    if (n > 0) this.stir(1);
  }

  private stir(fizz: number) {
    this.active = true;
    this.busy = true;
    this.still = 0;
    this.fizz = Math.max(this.fizz, fizz);
  }

  setGravity(x: number, y: number) {
    if (x === this.gravity.x && y === this.gravity.y) return;
    if (Math.hypot(x - this.gravity.x, y - this.gravity.y) > 100 && this.active) this.stir(0.7);
    else if (this.active) this.stir(0);
    this.gravity = { x, y };
    this.aim();
  }
  /** Add this velocity (px/s) to all the liquid once. */
  impulse(vx: number, vy: number) {
    for (const basin of this.basins) {
      const along = vx * basin.a.x + vy * basin.a.y;
      for (let i = 1; i < basin.cols; i++) if (basin.h[i - 1] > DRY || basin.h[i] > DRY) basin.u[i] += along;
      // A jolt away from the bed throws some of the surface into the air.
      const lift = vx * basin.n.x + vy * basin.n.y;
      if (lift > 100) {
        for (let i = 0; i < basin.cols; i += 2) {
          if (basin.h[i] < 3 || Math.random() > 0.5) continue;
          this.lift(basin, i, Math.min(basin.h[i] * 0.2, 6), lift * (0.5 + Math.random() * 0.5), (Math.random() - 0.5) * 120);
        }
      }
    }
    for (const d of this.drops) {
      d.vx += vx;
      d.vy += vy;
    }
    if (this.active) this.stir(0.8);
  }
  setDrain(open: boolean, x: number) {
    this.drain = { open, x };
    if (this.active) this.stir(0);
  }
  /** Remove this share of the liquid. */
  remove(share: number) {
    for (const basin of this.basins) for (let i = 0; i < basin.cols; i++) basin.h[i] *= 1 - share;
    this.drops = this.drops.filter(() => Math.random() >= share);
    if (this.active) this.stir(0);
  }
  clear() {
    for (const basin of this.basins) {
      basin.h.fill(0);
      basin.u.fill(0);
    }
    this.drops.length = 0;
    this.depths.fill(0);
    this.active = false;
    this.busy = false;
    this.fizz = 0;
    this.render();
  }

  /** Cans that move the liquid, and window ledges for it to rest on. */
  setObstacles(boxes: GpuBox[], ledges: GpuLedge[]) {
    this.boxes = boxes;
    const wanted = new Map(ledges.map((l) => [`ledge:${Math.round(l.x1)}:${Math.round(l.x2)}:${Math.round(l.y)}`, l]));
    const kept: Basin[] = [];
    for (const basin of this.ledges) {
      if (wanted.has(basin.key)) {
        kept.push(basin);
        wanted.delete(basin.key);
        continue;
      }
      // The window went away: what stood on it falls.
      for (let i = 0; i < basin.cols; i++) if (basin.h[i] > DRY) this.spill(basin, i, basin.h[i], 0, 0);
    }
    for (const [key, l] of wanted) {
      if (l.x2 - l.x1 < DX * 3) continue;
      kept.push(this.make(key, { x: l.x1, y: l.y }, { x: 1, y: 0 }, { x: 0, y: -1 }, l.x2 - l.x1, false));
    }
    this.ledges = kept;
  }

  /** Droplets in the air right now. */
  get airborne() {
    return this.drops.length;
  }

  /** Roughly how many droplets' worth of liquid there is. */
  get count() {
    let area = 0;
    for (const basin of this.basins) for (let i = 0; i < basin.cols; i++) area += basin.h[i] * DX;
    return Math.round(area / POOL_DROP_AREA) + this.drops.length;
  }

  /** Turn `depth` of column `i` into droplets leaving with the given speed
   *  out of the basin and along it. */
  private lift(basin: Basin, i: number, depth: number, out: number, along: number) {
    depth = Math.min(depth, basin.h[i]);
    let area = depth * DX;
    if (area < 1) return;
    const s = (i + 0.5) * DX;
    const t = basin.bed[i] + basin.h[i] - depth + 1;
    // A big spill goes as fewer, larger droplets.
    const chunk = area > POOL_DROP_AREA * 3 ? BIG_DROP : POOL_DROP_AREA;
    while (area > 0 && this.drops.length < MAX_DROPS) {
      const a = Math.min(area, chunk);
      area -= a;
      // Only what actually became droplets leaves the column.
      basin.h[i] = Math.max(0, basin.h[i] - a / DX);
      this.drops.push({
        x: basin.o.x + basin.a.x * s + basin.n.x * t, y: basin.o.y + basin.a.y * s + basin.n.y * t,
        vx: basin.n.x * out + basin.a.x * along, vy: basin.n.y * out + basin.a.y * along,
        area: a, r: basin.r[i], g: basin.g[i], b: basin.b[i], age: 0,
      });
    }
  }

  private spill(basin: Basin, i: number, depth: number, out: number, along: number) {
    this.lift(basin, i, depth, out, along + (Math.random() - 0.5) * 30);
  }

  /** Cans stir the liquid by moving through it (Chentanez & Müller,
   *  Algorithm 2 "Solids to Fluid"): where the underside of a can is below
   *  the surface, the columns beneath it rise by as much as the can has
   *  just moved down, and fall as it moves up; the flow there is also
   *  dragged toward the can's sideways speed. A can that is not moving does
   *  nothing to the liquid, so a floating can leaves the pool at rest.
   *
   *  (An earlier version held the liquid under a can down to the gap
   *  beneath it and pushed the excess aside. With the can's own bobbing
   *  that fed back on itself and the surface spiked.) */
  private stirByCans(basin: Basin, dt: number) {
    if (!basin.holds) return;
    const { h, u, bed, cols, a, n, o } = basin;
    for (const box of this.boxes) {
      const bvx = box.vx ?? 0;
      const bvy = box.vy ?? 0;
      // Speed down into the liquid, and along the columns.
      let down = -(bvx * n.x + bvy * n.y);
      let along = bvx * a.x + bvy * a.y;
      // The slight bobbing of a can that is merely afloat is not passed on:
      // it would ripple the pool, the ripples would rock the can, and
      // neither would ever settle.
      if (Math.abs(down) < STIR_FROM) down = 0;
      if (Math.abs(along) < STIR_FROM) along = 0;
      if (down === 0 && along === 0) continue;
      // The can's half extents along the columns and up them.
      const ex = Math.abs(box.cos * a.x + box.sin * a.y) * box.hw + Math.abs(-box.sin * a.x + box.cos * a.y) * box.hh;
      const ey = Math.abs(box.cos * n.x + box.sin * n.y) * box.hw + Math.abs(-box.sin * n.x + box.cos * n.y) * box.hh;
      const s = (box.x - o.x) * a.x + (box.y - o.y) * a.y;
      const t = (box.x - o.x) * n.x + (box.y - o.y) * n.y;
      const from = Math.max(0, Math.ceil((s - ex) / DX));
      const to = Math.min(cols - 1, Math.floor((s + ex) / DX) - 1);
      const follow = Math.min(1, DRAG_ALONG * dt);
      for (let i = from; i <= to; i++) {
        if (h[i] <= DRY) continue;
        const surface = bed[i] + h[i];
        // Underside under the surface, top still out of it: once a can is
        // wholly under, what its top draws down cancels what its underside
        // pushes up. (A can wholly below a ledge has its top below the bed.)
        if (t - ey >= surface || t + ey <= surface || t + ey <= bed[i]) continue;
        const moved = down * dt * DISPLACE;
        h[i] += Math.max(-h[i], Math.min(MAX_RISE, moved));
        // A hard entry throws what will not fit into the swell up as spray.
        if (moved > MAX_RISE && (i === from || i === to) && Math.random() < 0.6) {
          this.lift(basin, i, Math.min(h[i] * 0.5, (moved - MAX_RISE) * 0.5), down * (0.25 + Math.random() * 0.3), (i === from ? -1 : 1) * (80 + Math.random() * 220));
        }
        if (along !== 0) u[i] += (along - u[i]) * follow;
      }
    }
  }

  /** Where the drain is in the tank's own frame: its column, and its height. */
  private drainSpot() {
    const { o, a, n, cols } = this.tank;
    const x = this.drain.x - o.x;
    const y = this.floor - o.y;
    return { column: Math.max(0, Math.min(cols - 1, Math.floor((x * a.x + y * a.y) / DX))), height: x * n.x + y * n.y };
  }

  private stepBasin(basin: Basin, dt: number) {
    const { h, u, flux, bed, roof, cols } = basin;
    const g = this.gravity;
    const size = Math.hypot(g.x, g.y) || 1;
    // Gravity pressing into the bed, and pulling along it. The tank's
    // columns stand along gravity, so for it there is none of the second.
    const into = -(g.x * basin.n.x + g.y * basin.n.y);
    const along = g.x * basin.a.x + g.y * basin.a.y;
    basin.holds = basin === this.tank || into > HOLDS_FROM * size;
    if (!basin.holds) {
      // A ledge tipped too far: it pours off, a share at a time.
      const share = Math.min(1, SPILL_RATE * dt);
      for (let i = 0; i < cols; i++) if (h[i] > DRY) this.spill(basin, i, Math.max(h[i] * share, Math.min(h[i], 1.5)), 20, u[i]);
      u.fill(0);
      return;
    }
    const limit = (0.4 * DX) / dt;
    const spot = basin === this.tank && this.drain.open ? this.drainSpot() : null;
    // The drain only draws while liquid actually lies over it.
    const draining = spot !== null && bed[spot.column] + h[spot.column] > spot.height + 1;
    for (let i = 1; i < cols; i++) {
      const left = h[i - 1];
      const right = h[i];
      // A face beside a column that lies outside the screen is a wall.
      if ((left <= DRY && right <= DRY) || bed[i - 1] >= roof[i - 1] || bed[i] >= roof[i]) { u[i] = 0; continue; }
      const depth = Math.max(left, right);
      const pull = draining && depth < FILM ? Math.sign(spot!.column - i + 0.5) * DRAIN_PULL * (1 - depth / FILM) : 0;
      // (eq. 8) the slope of the surface, which stands on the bed
      u[i] += dt * ((into * (bed[i - 1] + left - bed[i] - right)) / DX + along + pull);
      u[i] *= Math.max(0, 1 - (DAMPING + (draining ? 0 : BED_DRAG / (1 + depth * 0.5))) * dt);
      // (section 2.1.4) liquid only leaves a column that has some, and only
      // once its surface stands above the bed of the column it would enter.
      if (u[i] > 0 && (left <= DRY || bed[i - 1] + left <= bed[i])) u[i] = 0;
      if (u[i] < 0 && (right <= DRY || bed[i] + right <= bed[i - 1])) u[i] = 0;
      if (u[i] > limit) u[i] = limit; else if (u[i] < -limit) u[i] = -limit;
    }
    if (basin.walled) {
      u[0] = 0;
      u[cols] = 0;
    } else {
      // Off the end of a ledge, as over a weir.
      u[0] = h[0] > DRY ? -Math.min(limit, Math.sqrt(2 * into * h[0])) * 0.6 : 0;
      u[cols] = h[cols - 1] > DRY ? Math.min(limit, Math.sqrt(2 * into * h[cols - 1])) * 0.6 : 0;
    }
    // (eq. 4-7) move depth with the flow, taken from the upwind column, and
    // never more out of a column than it holds.
    for (let i = 0; i <= cols; i++) {
      const up = u[i] > 0 ? i - 1 : i;
      flux[i] = up >= 0 && up < cols ? u[i] * h[up] : 0;
    }
    for (let i = 0; i < cols; i++) {
      const out = Math.max(0, flux[i + 1]) + Math.max(0, -flux[i]);
      const most = (h[i] * DX) / dt;
      if (out > most && out > 0) {
        const keep = most / out;
        if (flux[i + 1] > 0) flux[i + 1] *= keep;
        if (flux[i] < 0) flux[i] *= keep;
      }
    }
    const { r, g: gr, b } = basin;
    for (let i = 1; i < cols; i++) {
      // Colour travels with the liquid and mixes where it arrives.
      const moved = (flux[i] * dt) / DX;
      if (moved === 0) continue;
      const from = moved > 0 ? i - 1 : i;
      const to = moved > 0 ? i : i - 1;
      const share = Math.abs(moved) / (h[to] + Math.abs(moved) + 1e-6);
      r[to] += (r[from] - r[to]) * share;
      gr[to] += (gr[from] - gr[to]) * share;
      b[to] += (b[from] - b[to]) * share;
    }
    for (let i = 0; i < cols; i++) h[i] = Math.max(0, h[i] + (dt * (flux[i] - flux[i + 1])) / DX);
    if (!basin.walled) {
      const leaving = (f: number, i: number, dir: number) => {
        const depth = (Math.abs(f) * dt) / DX;
        if (depth <= 0) return;
        // Already taken out of the column above; give it back so `lift` can
        // take it as droplets.
        h[i] += depth;
        this.spill(basin, i, depth, 0, dir * Math.abs(u[dir < 0 ? 0 : cols]));
      };
      leaving(Math.min(0, flux[0]), 0, -1);
      leaving(Math.max(0, flux[cols]), cols - 1, 1);
    }
    if (basin === this.tank) this.breakSteep(dt);
    if (draining) {
      const reach = Math.ceil(DRAIN_REACH / DX);
      for (let i = Math.max(0, spot!.column - reach); i <= Math.min(cols - 1, spot!.column + reach); i++) {
        const off = Math.abs(i - spot!.column) / reach;
        h[i] = Math.max(0, h[i] - DRAIN_RATE * (1 - off) * dt);
      }
    }
  }

  /** A surface that stands too steeply cannot be a height field: it is
   *  liquid on its way to falling over. The paper turns such places into
   *  particles (section 2.4.2, breaking waves; its criterion is the steepness
   *  of the surface). Here that is what lets liquid come away and pour when
   *  the screen is swung round faster than it can run: the pool is left
   *  standing on a slope, the slope is too steep, and its top comes off as
   *  droplets that fall straight down instead of creeping along the edge. */
  private breakSteep(dt: number) {
    const { h, bed, roof, cols } = this.tank;
    const inside = (i: number) => i >= 0 && i < cols && bed[i] < roof[i];
    const share = Math.min(1, BREAK_RATE * dt);
    for (let i = 0; i < cols; i++) {
      if (h[i] <= 2 || !inside(i)) continue;
      // How far this column's surface stands above the lower of its
      // neighbours' (a neighbour outside the screen is a wall, not a drop).
      // Judged a few columns away, so that a single column a droplet has
      // just landed in does not count as a cliff and get thrown back up.
      let over = 0;
      for (const j of [i - BREAK_SPAN, i + BREAK_SPAN]) {
        if (!inside(j)) continue;
        over = Math.max(over, bed[i] + h[i] - Math.max(bed[j] + h[j], bed[i]));
      }
      const steep = over - STEEP * DX * BREAK_SPAN;
      if (steep <= 0) continue;
      this.lift(this.tank, i, Math.min(h[i], steep * share + 0.5), 0, (this.tank.u[i] + this.tank.u[i + 1]) / 2);
    }
  }

  private stepDrops(dt: number) {
    const g = this.gravity;
    const drops = this.drops;
    const basins = this.basins;
    for (let k = drops.length - 1; k >= 0; k--) {
      const d = drops[k];
      d.age += dt;
      d.vx += g.x * dt;
      d.vy += g.y * dt;
      d.x += d.vx * dt;
      d.y += d.vy * dt;
      const drop = () => {
        drops[k] = drops[drops.length - 1];
        drops.pop();
      };
      // A droplet that has gone astray (a bad number, or in the air for
      // good) is dropped rather than left there for ever.
      if (!(Math.abs(d.x) < 1e5 && Math.abs(d.y) < 1e5) || d.age > MAX_FLIGHT) {
        drop();
        continue;
      }
      // Cans: a droplet that ends up inside one leaves by the nearer face.
      for (const box of this.boxes) {
        const rx = d.x - box.x;
        const ry = d.y - box.y;
        const lx = box.cos * rx + box.sin * ry;
        const ly = -box.sin * rx + box.cos * ry;
        const ix = box.hw - Math.abs(lx);
        const iy = box.hh - Math.abs(ly);
        if (ix <= 0 || iy <= 0) continue;
        const px = ix < iy ? Math.sign(lx || 1) * ix : 0;
        const py = ix < iy ? 0 : Math.sign(ly || 1) * iy;
        const ox = box.cos * px - box.sin * py;
        const oy = box.sin * px + box.cos * py;
        d.x += ox;
        d.y += oy;
        const len = Math.hypot(ox, oy) || 1;
        const into = Math.min(0, (d.vx * ox + d.vy * oy) / len);
        d.vx -= (1.3 * into * ox) / len;
        d.vy -= (1.3 * into * oy) / len;
      }
      if (this.drain.open && Math.abs(d.x - this.drain.x) < DRAIN_REACH * 0.6 && d.y > this.floor - 12) {
        drop();
        continue;
      }
      let gone = false;
      for (const basin of basins) {
        if (!basin.holds) continue;
        const rx = d.x - basin.o.x;
        const ry = d.y - basin.o.y;
        const s = rx * basin.a.x + ry * basin.a.y;
        const t = rx * basin.n.x + ry * basin.n.y;
        if (s < 0 || s >= basin.cols * DX) continue;
        const i = Math.min(basin.cols - 1, Math.floor(s / DX));
        if (basin.bed[i] >= basin.roof[i]) continue;
        const vn = d.vx * basin.n.x + d.vy * basin.n.y;
        // A ledge is only met from above; passing it from below goes through.
        if (!basin.walled && (vn > 0 || t < basin.bed[i] - 10)) continue;
        if (t > basin.bed[i] + basin.h[i] + 1) continue;
        // Lands: its liquid, colour and sideways momentum join the pool.
        const rise = d.area / DX;
        const share = rise / (basin.h[i] + rise);
        basin.r[i] += (d.r - basin.r[i]) * share;
        basin.g[i] += (d.g - basin.g[i]) * share;
        basin.b[i] += (d.b - basin.b[i]) * share;
        const va = d.vx * basin.a.x + d.vy * basin.a.y;
        const push = (va * share) / 2;
        if (i > 0) basin.u[i] += push;
        if (i + 1 < basin.cols) basin.u[i + 1] += push;
        // Spread over the columns either side as well, so a large droplet
        // does not leave a spike standing where it landed.
        const reach = Math.max(0, Math.min(3, Math.round(rise / 3)));
        let landed = 0;
        for (let q = i - reach; q <= i + reach; q++) if (q >= 0 && q < basin.cols && basin.bed[q] < basin.roof[q]) landed++;
        for (let q = i - reach; q <= i + reach; q++) if (q >= 0 && q < basin.cols && basin.bed[q] < basin.roof[q]) basin.h[q] += rise / landed;
        const hit = -vn;
        if (hit > SPLASH_FROM && d.area >= POOL_DROP_AREA && basin.h[i] > 4 && Math.random() < 0.5) {
          // A hard landing throws a little back up as fine spray, and
          // shoves the water either side apart, which starts a ripple.
          this.lift(basin, i, 5 / DX, hit * (0.2 + Math.random() * 0.25), va * 0.2 + (Math.random() - 0.5) * 200);
          const shove = Math.min(60, hit * 0.03);
          if (i > 0) basin.u[i] -= shove;
          if (i + 1 < basin.cols) basin.u[i + 1] += shove;
        }
        gone = true;
        break;
      }
      if (gone) drop();
    }
  }

  /** Advance the liquid by `dt` seconds of real time and draw it. */
  frame(dt: number) {
    if (!this.active) return;
    dt = Math.min(dt, 1 / 30);
    this.time += dt;
    this.fizz *= Math.exp(-dt / FIZZ_FADE);
    const basins = this.basins;
    // Short steps keep the surface waves stable: they travel at about
    // sqrt(g * depth), and may cross less than a column a step.
    let deepest = 1;
    for (const basin of basins) for (let i = 0; i < basin.cols; i += 4) if (basin.h[i] > deepest) deepest = basin.h[i];
    const wave = Math.sqrt(Math.hypot(this.gravity.x, this.gravity.y) * deepest) + 300;
    const steps = Math.min(24, Math.max(2, Math.ceil((dt * wave) / (0.45 * DX))));
    for (let s = 0; s < steps; s++) for (const basin of basins) this.stepBasin(basin, dt / steps);
    for (const basin of basins) this.stirByCans(basin, dt);
    this.stepDrops(dt);

    let flow = 0;
    let any = this.drops.length > 0;
    for (const basin of basins) {
      for (let i = 0; i < basin.cols; i++) {
        if (basin.h[i] > DRY) any = true;
        const speed = Math.abs(basin.u[i]);
        if (speed > flow && (basin.h[i] > 1 || (i > 0 && basin.h[i - 1] > 1))) flow = speed;
      }
    }
    this.reportLevels(dt);
    this.active = any;
    // Still: nothing in the air and no flow to speak of. After a moment of
    // that (and once the fizz has gone) no more frames are asked for.
    this.still = this.drops.length === 0 && flow < 2 ? this.still + dt : 0;
    this.busy = any && (this.still < 0.5 || this.fizz > 0.02);
    this.render();
  }

  /** What floats the cans is the level of the pool round about, averaged
   *  over a stretch of it and followed with a little delay. Given the
   *  surface exactly as it is, a can rode the swell it had itself just
   *  raised: the swell lifted it, it fell back, raised another, and never
   *  came to rest. */
  private reportLevels(dt: number) {
    const { o, a, n, cols, bed, h } = this.tank;
    const follow = Math.min(1, dt / LEVEL_LAG);
    // Only near upright: the cans are floated straight up the screen.
    const upright = -n.y >= FLOATS_FROM;
    const raw = this.raw.length === this.depths.length ? this.raw : (this.raw = new Float32Array(this.depths.length));
    for (let i = 0; i < raw.length; i++) {
      let depth = 0;
      if (upright) {
        const x = (i + 0.5) * DX - o.x;
        const y = this.floor - o.y;
        const j = Math.floor((x * a.x + y * a.y) / DX);
        if (j >= 0 && j < cols && h[j] > DRY) depth = Math.max(0, bed[j] + h[j] - (x * n.x + y * n.y));
      }
      raw[i] = depth;
    }
    let sum = 0;
    let count = 0;
    for (let i = 0; i < Math.min(LEVEL_SPAN, raw.length); i++) { sum += raw[i]; count++; }
    for (let i = 0; i < raw.length; i++) {
      const add = i + LEVEL_SPAN;
      const drop = i - LEVEL_SPAN - 1;
      if (add < raw.length) { sum += raw[add]; count++; }
      if (drop >= 0) { sum -= raw[drop]; count--; }
      this.depths[i] += ((count > 0 ? sum / count : 0) - this.depths[i]) * follow;
    }
  }
  private raw = new Float32Array(0);

  /** Draw the liquid as it currently is. */
  render() {
    const ctx = this.ctx;
    const ratio = this.canvas.width / Math.max(1, innerWidth);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    const css = (r: number, g: number, b: number, a = 1) => `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${a})`;
    for (const basin of this.basins) {
      const { h, bed, roof, cols, o, a, n } = basin;
      const at = (s: number, t: number) => [o.x + a.x * s + n.x * t, o.y + a.y * s + n.y * t] as const;
      // The surface, never drawn above the far edge of the screen.
      const top = (k: number) => Math.min(bed[k] + h[k], roof[k]);
      // Stretches of wet columns are drawn as one shape each.
      let i = 0;
      while (i < cols) {
        if (h[i] <= 0.6) { i++; continue; }
        let j = i;
        let sr = 0, sg = 0, sb = 0, weight = 0, deepest = 0, lowest = Infinity;
        while (j < cols && h[j] > 0.6) {
          sr += basin.r[j] * h[j]; sg += basin.g[j] * h[j]; sb += basin.b[j] * h[j]; weight += h[j];
          if (h[j] > deepest) deepest = h[j];
          if (bed[j] < lowest) lowest = bed[j];
          j++;
        }
        const s0 = i * DX;
        const s1 = j * DX;
        // Where the liquid ends on open floor it thins away to nothing; only
        // against the edge of the screen does it stop at a wall.
        const open = (k: number) => k >= 0 && k < cols && bed[k] < roof[k];
        const lead = open(i - 1) ? Math.min(TAPER, (top(i) - bed[i]) * 1.5) : 0;
        const tail = open(j) ? Math.min(TAPER, (top(j - 1) - bed[j - 1]) * 1.5) : 0;
        ctx.beginPath();
        ctx.moveTo(...at(s0 - lead, bed[i]));
        if (lead > 0) ctx.quadraticCurveTo(...at(s0 - lead * 0.3, top(i)), ...at(s0 + DX / 2, top(i)));
        else ctx.lineTo(...at(s0, top(i)));
        for (let k = i; k < j - 1; k++) {
          const mid = at((k + 1) * DX, (top(k) + top(k + 1)) / 2);
          const c = at((k + 0.5) * DX, top(k));
          ctx.quadraticCurveTo(c[0], c[1], mid[0], mid[1]);
        }
        if (tail > 0) ctx.quadraticCurveTo(...at(s1 + tail * 0.3, top(j - 1)), ...at(s1 + tail, bed[j - 1]));
        else ctx.lineTo(...at(s1, top(j - 1)));
        // Back along the bed, which is not level when the screen is tipped.
        for (let k = j - 1; k >= i; k--) ctx.lineTo(...at((k + 0.5) * DX, bed[k]));
        ctx.closePath();
        const [r, g, b] = [sr / weight, sg / weight, sb / weight];
        // Paler and clearer toward the surface, full colour at depth.
        const low = at((s0 + s1) / 2, lowest);
        const lip = at((s0 + s1) / 2, lowest + Math.max(deepest, 30));
        const fill = ctx.createLinearGradient(low[0], low[1], lip[0], lip[1]);
        fill.addColorStop(0, css(r * 0.82, g * 0.82, b * 0.82, 0.9));
        fill.addColorStop(1, css(r + (1 - r) * 0.35, g + (1 - g) * 0.35, b + (1 - b) * 0.35, 0.68));
        ctx.fillStyle = fill;
        ctx.fill();
        // Fizz rising, while there is any.
        if (this.fizz > 0.02) {
          ctx.fillStyle = "rgba(255,255,255,0.75)";
          const every = Math.max(1, Math.round(5 / this.fizz));
          for (let k = i; k < j; k += every) {
            const depth = top(k) - bed[k];
            if (depth < 8) continue;
            const seed = (k * 7919) % 97;
            const up = (this.time * (30 + (seed % 7) * 9) + seed * 13) % depth;
            const p = at((k + 0.5) * DX + Math.sin(this.time * 2.4 + seed) * 2, bed[k] + up);
            ctx.globalAlpha = Math.min(1, this.fizz * 1.4) * (0.35 + 0.5 * (up / depth));
            ctx.beginPath();
            ctx.arc(p[0], p[1], 1 + (seed % 3) * 0.6, 0, 6.3);
            ctx.fill();
          }
          ctx.globalAlpha = 1;
        }
        // The surface catches the light; fizzing, it carries a head of foam.
        ctx.beginPath();
        ctx.moveTo(...at(s0 + DX / 2, top(i)));
        for (let k = i + 1; k < j; k++) ctx.lineTo(...at((k + 0.5) * DX, top(k)));
        ctx.strokeStyle = `rgba(255,255,255,${0.55 + 0.4 * Math.min(1, this.fizz)})`;
        ctx.lineWidth = 1.5 + 2.5 * Math.min(1, this.fizz);
        ctx.lineJoin = "round";
        ctx.stroke();
        i = j;
      }
    }
    // Droplets, drawn stretched a little along their flight.
    for (const d of this.drops) {
      const speed = Math.hypot(d.vx, d.vy);
      const size = Math.sqrt(d.area) * 0.8;
      ctx.fillStyle = css(d.r + (1 - d.r) * 0.25, d.g + (1 - d.g) * 0.25, d.b + (1 - d.b) * 0.25, 0.85);
      ctx.beginPath();
      ctx.ellipse(d.x, d.y, size, size * (1 + Math.min(1.6, speed / 600)), Math.atan2(d.vy, d.vx) - Math.PI / 2, 0, 6.3);
      ctx.fill();
    }
  }
}
