import { invoke } from "@tauri-apps/api/core";
import { sfx, waterSound } from "../audio/AudioBus";
import { WaterEar } from "../audio/water";
import {
  CAN_H, CAN_W, CRUSHED_HEIGHT, DEFAULT_GRAVITY, EMPTY_MASS, FULL_MASS, MAX_CANS, MAX_PARTICLES, M_COUNT, M_FRAME, STRIDE, S_ANGLE,
  S_ID, S_VX, S_VY, S_X, S_Y, type Bounds, type FromSim, type ToSim,
} from "../physics/protocol";
import { FLUID_INFO, FLUID_STRIDE, F_COUNT, F_DRAINING, F_SLOSH, F_SPLASH, PARTICLE_AREA } from "../physics/Fluid";
import { BRANDS, CRUSH_STYLES, crushShare } from "../render/CanMesh";
import { Renderer } from "../render/Renderer";
import { Effects } from "../render/Effects";
import { buzz, HAPTIC_ALIGNMENT, HAPTIC_GENERIC, HAPTIC_LEVEL_CHANGE } from "../input/haptics";
import { settings } from "../settings/schema";
import { bump } from "../settings/stats";
import type { GpuLedge, LiquidEngine } from "../gpu/MpmFluid";
import { LF_PARTICLE_AREA, sizeLiquidFor } from "../physics/LfSim";
import { Can, CHAIN_FROM, CRUSH_STEPS, SHAKE_THRESHOLD } from "./Can";

export type Rect = { x: number; y: number; w: number; h: number };
export type Pick = { id: number; localX: number; localY: number };

/** Liquid particles a can turns into, at the user's chosen drink volume. */
const dropsPerCan = (area: number) => (CAN_W * CAN_H * settings.drinkVolume) / area;
/** Drink colours as r, g, b triples by brand. */
const PALETTE = BRANDS.flatMap((b) => [((b.drink >> 16) & 255) / 255, ((b.drink >> 8) & 255) / 255, (b.drink & 255) / 255]);

/** Peak acceleration (px/s²) of a can bursting at full pressure. */
const JET_ACCEL = 21_000;
/** How long a burst can keeps thrusting, by burst power 0 and 1, seconds. */
const JET_SECONDS: [number, number] = [0.7, 2.4];
/** Thrust and outflow fall away along this curve rather than cutting out. */
const jetFade = (progress: number) => Math.pow(Math.max(0, 1 - progress), 1.5);
/** Area under `jetFade`, used to make the jet drain exactly what was left. */
const JET_FADE_AREA = 1 / 2.5;
/** A can moving at least this fast (px/s) sets off swollen cans it reaches. */
const CHAIN_SPEED = 900;
const CHAIN_REACH = CAN_H * 0.95;
/** Lean from upright (radians) at which a full can starts to pour, the lean
 *  an almost empty one needs, and how much further gives the full rate. */
const POUR_FULL_LEAN = (30 * Math.PI) / 180;
const POUR_EMPTY_LEAN = (105 * Math.PI) / 180;
const POUR_RAMP = (45 * Math.PI) / 180;
/** How crushed a can must be before throwing it off the top of the screen
 *  gets rid of it. A can merely dented by bursting needs a squeeze first. */
const THROW_AWAY_CRUSH = 0.5;
/** Upward speed (px/s) at release that counts as throwing a can away, and
 *  the upward acceleration (px/s²) that then carries it off the screen. */
const TOSS_SPEED = 3000;
const TOSS_LIFT = 14_000;
/** On the GPU engine: width (px) of the stream leaving a can's mouth, how
 *  much denser than resting liquid it may be laid down, how far (px) clear
 *  of the lid it starts, and the time (s) over which a burst of spray is
 *  spread along its own path. */
const MOUTH_WIDTH = 20;
const STREAM_PACKING = 1.25;
const MOUTH_CLEAR = 8;
const SPRAY_LEAD = 0.07;
/** Width (px) of the opening in a can's lid, the lean past which pouring
 *  glugs, and how many glugs a second. */
const CAN_MOUTH = 12;
/** Lean (sine of the angle) past which the pouring side may change. */
const POUR_SIDE_SWITCH = 0.35;
const GLUG_FROM = 0.6;
const GLUG_HZ = 5;
/** Change of velocity (px/s) within one frame from which a can is heard to
 *  hit something, and the further change over which the blow grows to its
 *  loudest. A can settling or bobbing in liquid stays below it. */
const KNOCK_FROM = 260;
const KNOCK_SPAN = 1800;
/** Least time (ms) between two slops of the drink in a shaken can, and
 *  the least drink a can must hold to make one. */
const SHAKE_SOUND_GAP = 110;
const SHAKE_SOUND_FILL = 0.04;
/** Pressure from which a can counts as fully swollen. */
const FULL_SWELL = 0.95;
/** Half the gap (px) between the two lanes of a poured stream. */
const STREAM_LANE = 3.5;
/** A can's physical body is resized each time its pressure has changed by
 *  this much. */
const SHAPE_STEP = 0.06;
/** How fast a can being cleared away shrinks to nothing, per second. */
const FADE_RATE = 4;

/** `fade` is 1 normally and runs down to 0 while a can is being cleared away. */
/** The simulation writes its results into memory shared with this thread
 *  when the webview allows it (dev builds). The packaged app does not, so
 *  there the worker posts copies instead. */
const SHARED = typeof SharedArrayBuffer === "function";
const alloc = (bytes: number): ArrayBufferLike => (SHARED ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes));

type Jet = { t: number; seconds: number; power: number; curl: number; held: number };
/** Gap (px) between two can-sized boxes whose centres are (dx, dy) apart
 *  and which are turned to angles `a` and `b`; negative when they overlap.
 *  Separating-axis test over the four directions the two boxes face. */
function boxGap(dx: number, dy: number, a: number, b: number) {
  const hw = CAN_W / 2;
  const hh = CAN_H / 2;
  let gap = -Infinity;
  for (const t of [a, a + Math.PI / 2, b, b + Math.PI / 2]) {
    const ax = Math.cos(t);
    const ay = Math.sin(t);
    const reach = (u: number) => hw * Math.abs(Math.cos(u - t)) + hh * Math.abs(Math.sin(u - t));
    gap = Math.max(gap, Math.abs(dx * ax + dy * ay) - reach(a) - reach(b));
  }
  return gap;
}

/** `swell` is the pressure the can's physical body was last sized for. */
/** Can badminton (docs, #rally): mesh id for the rally can, how fast it
 *  crosses to the far wall (depth per second), how much smaller the far wall
 *  makes it (size = 1 / (1 + depth * RALLY_DEPTH)), how near (depth) it must
 *  be to hit it back, how far past the glass a miss is called, and how much
 *  faster each return goes. */
const RALLY_ID = -1;
const RALLY_SPEED = 0.42;
const RALLY_DEPTH = 14;
/** How high (share of the screen) it arcs on its way back. */
const RALLY_HIGH = 0.3;
const RALLY_REACH = 0.55;
const RALLY_LATE = 0.115;
const RALLY_FASTER = 1.05;
/** How many burst cans may rally at once. */
const RALLY_MAX = 6;
const BEST_KEY = "screenpop.rallyBest";
/** A can opened shaken this much (its spray share) rallies too, not only a
 *  burst one. */
const RALLY_FROM_SPRAY = 0.15;
type Rally = {
  mesh: number; z0: number; pace: number; arc: number; bounced: boolean; brand: number; style: number; x: number; y: number; z: number; speed: number; out: boolean;
  fromX: number; fromY: number; toX: number; toY: number; angle: number; spin: number; score: number;
};

type Entry = {
  can: Can; vx: number; vy: number; pourDebt: number; fade: number; fading: boolean; jet: Jet | null; swell: number;
  /** Which side of the lid it pours from (1 or -1), once it has. */
  pourSide?: number;
  /** Which of the crushed shapes this can will take. */
  style: number;
  /** Set once a crushed can has been flung upward to be thrown away: it
   *  keeps rising off the top of the screen instead of falling back. */
  tossed: boolean;
};

/** Owns the cans: talks to the simulation worker, applies the can rules,
 *  draws, and keeps the native click-through hit test supplied with where
 *  the cans are. */
export class World {
  private readonly sim = new Worker(new URL("../physics/sim.worker.ts", import.meta.url), { type: "module" });
  private readonly meta = new Int32Array(alloc(8));
  private readonly state = new Float32Array(alloc(MAX_CANS * STRIDE * 4));
  private readonly fluid = new Float32Array(alloc(MAX_PARTICLES * FLUID_STRIDE * 4));
  private readonly fluidInfo = new Float32Array(alloc(FLUID_INFO * 4));
  /** Liquid emitted this frame, sent to the simulation in one message. */
  private drops: number[] = [];
  /** The GPU liquid engine, when the user has chosen it. The CPU solver in
   *  the worker then gets no liquid and only floats the cans. */
  private gpu: LiquidEngine | null = null;
  private gpuLedges: GpuLedge[] = [];
  private gpuFrames = 0;
  /** Liquid one particle stands for (px²) in whichever engine is running. */
  private particleArea = PARTICLE_AREA;
  private gravityNow = { x: 0, y: DEFAULT_GRAVITY };
  private readonly renderer: Renderer;
  private readonly cans = new Map<number, Entry>();
  private nextId = 1;
  private held: number | null = null;
  private seenFrame = -1;
  private lastDraw = performance.now();
  private regionsSent = 0;
  private lastBuzz = 0;
  private lastShake = 0;
  /** Spin ring and flip starbursts (docs, #flip). */
  private effects = new Effects();
  private whirl: { angle: number; w: number } | null = null;
  private tossedAt = new Map<number, number>();
  /** Drink poured out of cans' mouths this frame, in cans. */
  private pouredNow = 0;
  private readonly ear = new WaterEar();
  /** For the GPU engines' sound: the pool depths last seen, how long ago
   *  they changed, and how much pool is on the move (px² a second). */
  private depthsBefore = new Float32Array(0);
  private depthsAge = 0;
  private gpuStir = 0;
  private dirty = true;
  /** While set, only forced ledge updates apply (the self-test builds its
   *  own scene and must not have real windows in it). */
  ledgesLocked = false;
  /** Called when a crushed can is thrown away off the top of the screen. */
  onBinned: () => void = () => {};
  /** Things the first-run tutorial waits for: "spawn", "throw", "stood",
   *  "rally", "hit". */
  onTutorial: (what: string) => void = () => {};
  /** Extra interactive rectangles that are not cans (debug panel). */
  extraRegions: () => Rect[] = () => [];

  /** `particles` is how much liquid is simulated at once (see Fluid). */
  constructor(
    canvas: HTMLCanvasElement, private bounds: Bounds, private readonly particles = 5000,
    /** Which engine the worker runs for the cans and the liquid. */
    private readonly simEngine: "rapier" | "lf" = "rapier",
  ) {
    if (simEngine === "lf") {
      sizeLiquidFor(bounds.width, bounds.floor);
      this.particleArea = LF_PARTICLE_AREA;
    }
    this.renderer = new Renderer(canvas, MAX_PARTICLES);
    // (Less again than the areas' ratio: this engine's liquid packs tighter under its own weight.)
    if (simEngine === "lf") this.renderer.liquid.share = (LF_PARTICLE_AREA / PARTICLE_AREA) * 0.45;
    // Particles sized for a large screen sit wider apart: blobs grow with
    // them (sized to look right at 12 px spacing), or the liquid shows dots.
    if (simEngine === "lf") {
      this.renderer.liquid.blobScale = Math.max(1, Math.sqrt(LF_PARTICLE_AREA) / 12);
      this.renderer.resize();
    }
    this.sim.onmessage = (e: MessageEvent<FromSim>) => {
      const m = e.data;
      if (m.type === "gone") { this.cans.delete(m.id); void invoke("diag", { msg: `can ${m.id} gone: left the screen` }); }
      else if (m.type === "drained") {
        // Shrinks away down the hole rather than vanishing outright.
        const entry = this.cans.get(m.id);
        void invoke("diag", { msg: `can ${m.id} fading: carried into the drain` });
        if (entry && !entry.fading) {
          entry.fading = true;
          this.onBinned();
        }
      }
      else if (m.type === "tossed") {
        // The whoosh: streaks trailing the can for a moment as it flies up.
        this.tossedAt.set(m.id, performance.now());
      }
      else if (m.type === "stood") {
        // A flip landed standing: starburst at its foot, a knock on the floor.
        for (let i = 0, n = this.count; i < n; i++) {
          const o = i * STRIDE;
          if (this.state[o + S_ID] !== m.id) continue;
          this.effects.stood(this.state[o + S_X], this.state[o + S_Y] + CAN_H / 2);
          sfx.knock(0.7, false);
          buzz(HAPTIC_ALIGNMENT);
          this.onTutorial("stood");
        }
      }
      else if (m.type === "frame") {
        this.state.set(m.cans);
        this.fluid.set(m.fluid);
        this.fluidInfo.set(m.fluidInfo);
        this.meta[M_COUNT] = m.count;
        this.meta[M_FRAME]++;
      }
    };
    this.send({
      type: "init", shared: SHARED, meta: this.meta.buffer, state: this.state.buffer,
      bounds, gravity: DEFAULT_GRAVITY, fluid: this.fluid.buffer, fluidInfo: this.fluidInfo.buffer,
      particles: simEngine === "lf" ? MAX_PARTICLES : this.particles, palette: PALETTE, engine: simEngine,
    });
    requestAnimationFrame(this.frame);
  }

  private send(msg: ToSim) {
    this.sim.postMessage(msg);
  }

  get count() {
    return this.meta[M_COUNT];
  }

  get width() {
    return this.bounds.width;
  }

  setBounds(bounds: Bounds) {
    this.bounds = bounds;
    this.renderer.resize();
    this.send({ type: "bounds", bounds });
    this.dirty = true;
  }

  /** Hand the liquid over to the GPU engine. Call before any is poured. */
  useGpu(gpu: LiquidEngine) {
    this.gpu = gpu;
    this.particleArea = gpu.particleArea;
  }

  /** Which liquid engine is running. */
  get engine() {
    return this.gpu ? (this.gpu.solver === "mpm" ? "gpu" : this.gpu.solver) : this.simEngine === "lf" ? "lf" : "cpu";
  }

  /** Point gravity somewhere other than straight down (px/s², y down). */
  setGravity(x: number, y: number) {
    this.gravityNow = { x, y };
    this.gpu?.setGravity(x, y);
    this.send({ type: "gravity", x, y });
  }

  /** `pressure` above 0 makes a pre-shaken can; `style` fixes which
   *  crushed shape it will take instead of leaving it to chance. */
  spawn(x: number, y: number, vx = 0, vy = 0, pressure = 0, style = Math.floor(Math.random() * CRUSH_STYLES.length)) {
    // Past the cap the oldest can still standing makes way for the new one.
    if (this.cans.size >= Math.min(MAX_CANS, settings.maxCans)) {
      const oldest = [...this.cans.values()].find((e) => !e.fading);
      if (oldest) { oldest.fading = true; void invoke("diag", { msg: `a can fading: over the cap (${settings.maxCans})` }); }
      if (this.cans.size >= MAX_CANS) return;
    }
    bump("summoned");
    this.onTutorial("spawn");
    const id = this.nextId++;
    this.cans.set(id, { can: new Can(Math.floor(Math.random() * BRANDS.length), pressure), vx, vy, pourDebt: 0, fade: 1, fading: false, jet: null, swell: 0,
      style,
      tossed: false,
    });
    this.send({
      type: "spawn", id, vx, vy,
      x: Math.min(this.bounds.width - CAN_W, Math.max(CAN_W, x)),
      y: Math.min(this.bounds.floor - CAN_H / 2, y),
      // A tall can topples easily, so it starts only slightly off upright.
      angle: (Math.random() - 0.5) * 0.24,
      spin: (Math.random() - 0.5) * 1.2,
      mass: FULL_MASS,
    });
  }

  /** Whether pressing on this can would still crush it further. */
  crushableNow(id: number) {
    const can = this.cans.get(id)?.can;
    return !!can && can.crushable && can.crushed < 1;
  }

  /** Squeeze a can toward `level` (0 to 1); only empty cans give. */
  crush(id: number, level: number) {
    const can = this.cans.get(id)?.can;
    const steps = can?.crush(level) ?? 0;
    if (!can || can.crushed === 0) return;
    this.send({ type: "shape", id, crush: this.bodyCrush(id), swell: 0 });
    const done = Math.round(can.crushed * CRUSH_STEPS);
    if (steps > 0 && can.crushed >= 1) bump("crushed");
    // One sound however many notches went at once; a buzz for each.
    if (steps > 0) sfx.crunch(done - 1, can.crushed >= 1);
    for (let i = 0; i < steps; i++) buzz(HAPTIC_LEVEL_CHANGE);
    this.dirty = true;
  }

  /** The crush level to give the physics for a can, such that its body is
   *  as tall as its own crushed shape actually stands. */
  private bodyCrush(id: number) {
    const entry = this.cans.get(id);
    if (!entry) return 0;
    const stands = CRUSH_STYLES[entry.style % CRUSH_STYLES.length].height;
    return (crushShare(entry.can.crushed) * (1 - stands)) / (1 - CRUSHED_HEIGHT);
  }

  /** One notch tighter: the fallback for trackpads and mice without force. */
  crushStep(id: number) {
    const can = this.cans.get(id)?.can;
    if (can) this.crush(id, can.crushed + 1 / CRUSH_STEPS);
  }

  /** Shake the whole screen sideways like a tray. */
  shove(vx: number) {
    this.send({ type: "shove", vx });
    this.gpu?.impulse(vx, 0);
    this.dirty = true;
  }

  /** Pull the drain plug (liquid runs out through the floor at `x`) or put
   *  it back. */
  setPlug(open: boolean, x: number) {
    this.send({ type: "plug", open, x });
    this.gpu?.setDrain(open, x);
  }

  /** Remove a share of the liquid only (evaporation). */
  dry(share: number) {
    this.gpu?.remove(share);
    this.send({ type: "dry", share });
  }

  /** How much liquid is being simulated, and the depth of the settled level. */
  get liquid() {
    if (this.gpu) {
      // The GPU engine reports depth per column; the funnel is read beside
      // the middle of the floor, where the drain is.
      const d = this.gpu.depths;
      const mid = Math.floor(d.length / 2);
      let beside = 0;
      for (let c = Math.max(0, mid - 72); c <= Math.min(d.length - 1, mid + 72); c++) beside = Math.max(beside, d[c]);
      return { particles: this.gpu.count, base: 0, load: this.fluidInfo[5], funnel: beside > 1 ? this.bounds.floor - beside : -1, draining: -1 };
    }
    // (`draining`: particles a second going down the drain, or -1 where the engine does not say.)
    return { particles: this.fluidInfo[0], base: this.fluidInfo[1], load: this.fluidInfo[5], funnel: this.fluidInfo[6], draining: this.fluidInfo[F_DRAINING] };
  }

  /** Roughly how much liquid is pooled on the floor, in square pixels. */
  get pooled() {
    if (this.gpu) return this.gpu.depths.reduce((sum, d) => sum + d, 0) * this.gpu.columnWidth;
    return this.fluidInfo[0] * PARTICLE_AREA + this.fluidInfo[1] * this.bounds.width;
  }

  /** Where the most recently summoned can is now. */
  newest() {
    const n = this.count;
    if (n === 0) return null;
    const o = (n - 1) * STRIDE;
    const can = this.cans.get(this.state[o + S_ID])?.can;
    return {
      x: this.state[o + S_X], y: this.state[o + S_Y], angle: this.state[o + S_ANGLE],
      state: can?.state, fill: can?.fill ?? 0, crushed: can?.crushed ?? 0,
    };
  }

  /** For the self-test: how many crushed shapes there are, every can's id,
   *  and a way to empty and fully crush a can in one go. */
  get crushStyles() {
    return CRUSH_STYLES.length;
  }
  ids() {
    return [...this.cans.keys()];
  }
  /** Open and empty a can without pouring anything out. */
  emptyCan(id: number) {
    const can = this.cans.get(id)?.can;
    if (!can) return;
    can.open();
    can.pour(1, 100);
    this.send({ type: "mass", id, mass: EMPTY_MASS });
  }
  forceCrush(id: number, level = 1) {
    this.emptyCan(id);
    this.crush(id, level);
  }

  /** A picture of the scene as it is now (JPEG bytes). */
  capture(maxWidth?: number) {
    this.renderer.liquid.sync(this.fluid, this.fluidInfo, this.bounds.width, this.bounds.floor, this.renderer.screenHeight);
    this.gpu?.render();
    return this.renderer.capture(maxWidth, this.gpu?.canvas);
  }

  /** Raise a can's pressure directly. */
  pressurise(id: number, pressure: number) {
    const can = this.cans.get(id)?.can;
    if (can) can.pressure = pressure;
    this.dirty = true;
  }

  /** Liquid particles a full can turns into at the current setting. */
  get dropsPerCan() {
    return dropsPerCan(this.particleArea);
  }

  /** Where every can is. */
  positions() {
    return Array.from({ length: this.count }, (_, i) => ({ x: this.state[i * STRIDE + S_X], y: this.state[i * STRIDE + S_Y] }));
  }

  /** Screen y of every can. */
  heights() {
    return Array.from({ length: this.count }, (_, i) => this.state[i * STRIDE + S_Y]);
  }

  /** Fastest can right now (px/s) and droplets in the air (self-test). */
  motion() {
    let fastest = 0;
    let which = "";
    for (let i = 0, n = this.count; i < n; i++) {
      const o = i * STRIDE;
      const speed = Math.hypot(this.state[o + S_VX], this.state[o + S_VY]);
      if (speed <= fastest) continue;
      fastest = speed;
      const entry = this.cans.get(this.state[o + S_ID]);
      which = `${entry?.can.state} fill=${entry?.can.fill.toFixed(2)} at ${this.state[o + S_X].toFixed(0)},${this.state[o + S_Y].toFixed(0)} v=${this.state[o + S_VX].toFixed(0)},${this.state[o + S_VY].toFixed(0)} jet=${entry?.jet ? "yes" : "no"} tossed=${entry?.tossed}`;
    }
    // Fastest liquid particle (px/s), where the worker runs the liquid.
    let liquid = 0;
    let mean = 0;
    let still = 0;
    let top = Infinity;
    if (!this.gpu) {
      const n = this.fluidInfo[0];
      for (let i = 0; i < n; i++) {
        const speed = Math.hypot(this.fluid[i * 7 + 2], this.fluid[i * 7 + 3]);
        liquid = Math.max(liquid, speed);
        mean += speed / n;
        if (speed === 0) still++;
        // (Ignoring spray: the highest liquid that is hardly moving.)
        if (speed < 60) top = Math.min(top, this.fluid[i * 7 + 1]);
      }
    }
    return { fastest, which, liquid, mean, still, depth: top === Infinity ? 0 : this.bounds.floor - top, airborne: (this.gpu as { airborne?: number } | null)?.airborne ?? 0 };
  }

  /** How the liquid is drawn (see Liquid.look). */
  setLook(look: number) {
    if (this.renderer.liquid.look === look) return;
    this.renderer.liquid.look = look;
    this.dirty = true;
  }

  /** Pour in a pool of mixed drink for trying things out: laid in rows up
   *  from the floor to `depth` pixels, or as far as the engine's particle
   *  budget goes. Returns how deep it got. */
  fill(depth: number) {
    const gap = Math.sqrt(this.particleArea);
    const budget = (this.simEngine === "lf" ? MAX_PARTICLES : this.particles) * 0.9 - this.liquid.particles;
    const rows: number[][] = [];
    let made = 0;
    let reached = 0;
    for (let y = this.bounds.floor - gap / 2; y > this.bounds.floor - depth && made < budget; y -= gap) {
      const row: number[] = [];
      for (let x = gap; x < this.bounds.width - gap && made < budget; x += gap) {
        row.push(x, y, 0, 0, Math.floor((x / this.bounds.width) * BRANDS.length) % BRANDS.length);
        made++;
      }
      rows.push(row);
      reached = this.bounds.floor - y;
    }
    // A row at a time from the floor up, so an engine that keeps only
    // the top of the pool live can put the rest away as it comes.
    const pour = setInterval(() => {
      if (rows.length > 0) this.drops.push(...rows.shift()!);
      this.dirty = true;
      if (rows.length === 0) clearInterval(pour);
    }, 50);
    return reached;
  }

  /** Fade every can away, leaving the liquid (self-test). */
  removeCans() {
    for (const entry of this.cans.values()) entry.fading = true;
    this.dirty = true;
  }

  /** Depth of the pool in each column (px), for the self-test; null on the
   *  CPU engine. */
  surfaceDepths() {
    return this.gpu ? this.gpu.depths.slice() : null;
  }

  /** Whether any liquid is on screen. */
  get wet() {
    if (this.gpu) return this.gpu.active && this.gpu.depths.some((d) => d > 1);
    return this.fluidInfo[0] > 0 || this.fluidInfo[1] > 0.5;
  }

  /** Top edges of other apps' windows for cans and liquid to rest on. */
  setLedges(ledges: Extract<ToSim, { type: "ledges" }>["ledges"], force = false) {
    if (this.ledgesLocked && !force) return;
    this.gpuLedges = ledges;
    this.send({ type: "ledges", ledges });
  }

  /** Turn the can under a point, as a two-finger scroll does. */
  twistAt(px: number, py: number, spin: number) {
    const pick = this.pick(px, py);
    if (pick) this.send({ type: "kick", id: pick.id, vx: 0, vy: 0, spin });
  }

  /** Clear away a share of what is on screen, rubbish first. */
  sweep(share: number) {
    const order = [...this.cans.values()]
      .filter((e) => !e.fading)
      .sort((a, b) => Number(b.can.crushable) + b.can.crushed - (Number(a.can.crushable) + a.can.crushed));
    for (const entry of order.slice(0, Math.ceil(order.length * share))) entry.fading = true;
    if (order.length) void invoke("diag", { msg: `cans fading: swept (${share.toFixed(2)})` });
    this.gpu?.remove(share);
    this.send({ type: "dry", share });
    this.dirty = true;
  }

  /** Bounce everything, as when the laptop is hit. */
  jolt(speed: number) {
    this.send({ type: "jolt", speed });
    this.gpu?.impulse(0, -speed * 0.6);
  }

  clear() {
    this.cans.clear();
    this.held = null;
    this.drops = [];
    this.gpu?.clear();
    this.send({ type: "clear" });
    this.dirty = true;
  }

  /** Topmost can under a point, with the point expressed in the can's frame. */
  pick(px: number, py: number): Pick | null {
    for (let i = this.count - 1; i >= 0; i--) {
      const o = i * STRIDE;
      const dx = px - this.state[o + S_X];
      const dy = py - this.state[o + S_Y];
      const a = this.state[o + S_ANGLE];
      const localX = Math.cos(a) * dx + Math.sin(a) * dy;
      const localY = -Math.sin(a) * dx + Math.cos(a) * dy;
      if (Math.abs(localX) <= CAN_W / 2 + 4 && Math.abs(localY) <= CAN_H / 2 + 4)
        return { id: this.state[o + S_ID], localX, localY };
    }
    return null;
  }

  grab(pick: Pick, x: number, y: number) {
    this.held = pick.id;
    this.send({ type: "grab", ...pick, x, y });
  }
  drag(x: number, y: number) {
    this.send({ type: "drag", x, y });
  }
  release() {
    this.whirl = null;
    this.effects.whirl(null);
    // Letting go of a crushed can while flicking it upward throws it away.
    const entry = this.held === null ? undefined : this.cans.get(this.held);
    if (entry && entry.can.crushed >= THROW_AWAY_CRUSH && entry.vy < -TOSS_SPEED) entry.tossed = true;
    if (entry && Math.hypot(entry.vx, entry.vy) > 600) this.onTutorial("throw");
    this.held = null;
    this.send({ type: "release" });
  }

  /** Crack the tab of the can under a point. A swollen can bursts. */
  openAt(px: number, py: number) {
    const pick = this.pick(px, py);
    if (pick) this.open(pick.id);
  }

  /** Crack the tab of a can. A swollen can bursts. */
  open(id: number) {
    const pick = { id };
    const slot = this.slotOf(id);
    const entry = this.cans.get(id);
    if (slot == null || !entry) return;
    const result = entry.can.open();
    if (!result) return;
    const o = slot * STRIDE;
    if (result.burst === 0 && result.spray >= RALLY_FROM_SPRAY && this.rallies.length < RALLY_MAX) {
      // Shaken a fair bit (not to bursting): still enough to fly off for a rally.
      bump("opened");
      sfx.hiss(result.spray);
      this.startRally(pick.id, entry, o);
    } else if (result.burst > 0) {
      // Opened while swollen right up, it is too much to hold on to.
      this.ignite(pick.id, entry, o, result.burst, result.burst >= FULL_SWELL);
    } else {
      bump("opened");
      sfx.hiss(result.spray);
      buzz(HAPTIC_GENERIC);
      if (result.spray > 0) {
        this.spray(entry, o, result.spray, 0.35, 500 + 1600 * result.spray);
        this.send({ type: "mass", id: pick.id, mass: massOf(entry.can) });
      }
    }
    this.dirty = true;
  }

  /** Whether the can in this slot of the state buffer is up against another. */
  private touchingCan(slot: number) {
    const x = this.state[slot * STRIDE + S_X];
    const y = this.state[slot * STRIDE + S_Y];
    // Centres closer than this may be touching whichever way the two lie.
    const reach = Math.hypot(CAN_W, CAN_H) + 4;
    for (let k = 0, n = this.count; k < n; k++) {
      if (k === slot) continue;
      const dx = this.state[k * STRIDE + S_X] - x;
      const dy = this.state[k * STRIDE + S_Y] - y;
      if (Math.abs(dx) > reach || Math.abs(dy) > reach) continue;
      // Near enough to bother measuring: the gap between two boxes as wide
      // and as tall as cans, each turned its own way.
      if (boxGap(dx, dy, this.state[slot * STRIDE + S_ANGLE], this.state[k * STRIDE + S_ANGLE]) < 6) return true;
    }
    return false;
  }

  /** Start a burst: the can becomes a rocket whose thrust and spray fade
   *  out over a time that grows with how swollen it was. */
  private ignite(id: number, entry: Entry, o: number, power: number, tearFree = false) {
    // Can badminton (docs, #rally): a burst can flies off into the screen
    // (several at once, each its own rally).
    if (this.rallies.length < RALLY_MAX) {
      this.startRally(id, entry, o);
      return;
    }
    const { can } = entry;
    // A can that goes off fully swollen (shaken past its limit, or opened
    // at full swell) tears free of the hand. One opened only part swollen
    // stays held: it sprays and bucks, but you keep hold.
    if (tearFree && this.held === id) {
      this.held = null;
      this.send({ type: "release" });
    }
    entry.jet = {
      t: 0, power,
      seconds: JET_SECONDS[0] + (JET_SECONDS[1] - JET_SECONDS[0]) * power,
      curl: (Math.random() < 0.5 ? -1 : 1) * (20 + 30 * Math.random()) * power,
      held: can.fill * 0.88,
    };
    // The first gulp goes everywhere at once.
    this.spray(entry, o, can.vent(can.fill * 0.12), 2.6, 1500 + 900 * power);
    entry.swell = 0;
    this.send({ type: "shape", id, crush: this.bodyCrush(id), swell: 0 });
    const a = this.state[o + S_ANGLE];
    const pop = 500 * power * settings.burstPower;
    this.send({ type: "kick", id, vx: -Math.sin(a) * pop, vy: Math.cos(a) * pop, spin: entry.jet.curl * 0.2 });
    bump("burst");
    sfx.pop();
    buzz(HAPTIC_GENERIC);
    setTimeout(() => buzz(HAPTIC_GENERIC), 60);
  }

  // --- can badminton (docs, #rally) -----------------------------------------

  private rallies: Rally[] = [];
  /** Hits in a row across every rally, until any can is missed, and the
   *  best run ever (kept on this computer). */
  private combo = 0;
  private best = (() => { try { return Number(localStorage.getItem(BEST_KEY)) || 0; } catch { return 0; } })();
  private newBest = false;
  private rallyIds = 0;

  private startRally(id: number, entry: Entry, o: number) {
    const x = this.state[o + S_X], y = this.state[o + S_Y];
    // The first gulp still goes everywhere.
    this.spray(entry, o, entry.can.vent(entry.can.fill * 0.12), 2.6, 1800);
    if (this.held === id) { this.held = null; this.send({ type: "release" }); }
    this.cans.delete(id);
    this.send({ type: "remove", id });
    const w = this.bounds.width, h = this.bounds.floor;
    this.rallies.push({
      mesh: RALLY_ID - this.rallyIds++, pace: 1, arc: 0.2, bounced: false, z0: 0,
      brand: entry.can.brand, style: entry.style, x, y, z: 0, speed: RALLY_SPEED, out: true,
      fromX: x, fromY: y, toX: w * (0.35 + 0.3 * Math.random()), toY: h * (0.35 + 0.3 * Math.random()),
      angle: this.state[o + S_ANGLE], spin: (Math.random() < 0.5 ? -1 : 1) * (6 + 4 * Math.random()), score: 0,
    });
    bump("burst");
    sfx.pop();
    buzz(HAPTIC_GENERIC);
    setTimeout(() => buzz(HAPTIC_GENERIC), 60);
    this.dirty = true;
    this.onTutorial("rally");
  }

  /** Where the rally can is drawn (px) and how big (1 = at the glass). */
  private rallySeen(r: Rally) {
    // In front of the glass (depth below 0) it keeps growing, coming at you:
    // up to 2.6 times its size before it is missed.
    // Past it, growing on at the same rate it reached the glass (no sudden
    // slowing as it crosses), up to about 2.6x before it is missed.
    const s = r.z >= 0 ? 1 / (1 + RALLY_DEPTH * r.z) : 1 - r.z * RALLY_DEPTH;
    const cx = this.bounds.width / 2, cy = this.bounds.floor / 2;
    return { x: cx + (r.x - cx) * s, y: cy + (r.y - cy) * s, s };
  }

  /** Advance one rally; false once it is over. */
  private stepRally(r: Rally, dt: number): boolean {
    r.angle += r.spin * dt;
    const h = this.bounds.floor;
    if (r.out) {
      // Hit away in an arc (high for a lob, flat for a smash).
      r.z += r.speed * r.pace * dt;
      // Share of the way from where it was hit (z0, maybe in front of the
      // glass) to the far wall, so it flies on from that very spot.
      const t = Math.min(1, Math.max(0, (r.z - r.z0) / (1 - r.z0)));
      r.x = r.fromX + (r.toX - r.fromX) * t;
      r.y = r.fromY + (r.toY - r.fromY) * t - r.arc * h * Math.sin(Math.PI * t);
      if (r.z >= 1) {
        // 깡: off the far wall, back toward anywhere on the screen.
        r.z = 1;
        r.out = false;
        r.bounced = false;
        r.pace = 1;
        r.fromX = r.x; r.fromY = r.y;
        const w = this.bounds.width, h = this.bounds.floor;
        r.toX = w * (0.25 + 0.5 * Math.random());
        r.toY = h * (0.3 + 0.4 * Math.random());
        const seen = this.rallySeen(r);
        sfx.knock(1, true);
        this.effects.clang(seen.x, seen.y, seen.s * 6);
      }
    } else {
      // Back toward you like a shuttlecock: up in a high arc, then
      // dropping toward where it can be hit (no bounce).
      r.z -= r.speed * dt;
      const t = Math.max(0, 1 - r.z);
      // (Keeps drifting the same way past the glass rather than stopping.)
      r.x = r.fromX + (r.toX - r.fromX) * t;
      r.y = r.fromY + (r.toY - r.fromY) * t - RALLY_HIGH * h * Math.sin(Math.PI * Math.min(1, t));
      if (r.z < -RALLY_LATE) {
        this.effects.say(this.newBest ? `NEW BEST ${this.combo}!` : `MISS`, r.x, r.y - CAN_H);
        this.combo = 0;
        this.newBest = false;
        // Missed: it is gone (no new can drops in).
        return false;
      }
    }
    const seen = this.rallySeen(r);
    // Where a click hits it: grey while still too far, green once in reach.
    if (!r.out) this.effects.reach(seen.x, seen.y, CAN_H * Math.max(0.6, seen.s) * 1.1, r.z <= RALLY_REACH);
    this.renderer.place(r.mesh, r.brand, r.style, seen.x, seen.y, r.angle, 0, 0, dt, {
      swell: 0, crush: 0, scale: seen.s, open: true,
    });
    return true;
  }

  /** The user's can picture changed: reprint every can. */
  relabel() {
    this.renderer.relabel();
    this.dirty = true;
  }

  /** A click on the can coming back hits it away again. True if it did. */
  rallyHit(px: number, py: number) {
    // The nearest one coming back under the click.
    let r: Rally | null = null;
    for (const q of this.rallies) {
      if (q.out || q.z > RALLY_REACH) continue;
      const seen = this.rallySeen(q);
      if (Math.hypot(px - seen.x, py - seen.y) > CAN_H * Math.max(0.6, seen.s) * 1.1) continue;
      if (!r || q.z < r.z) r = q;
    }
    if (!r) return false;
    // The shot, by timing: early a slow high lob, right at the glass a
    // perfect drive, late (already past it, coming at you) a fast flat smash.
    const shot = r.z > 0.3 ? { name: "CLEAR", pace: 0.75, arc: 0.32 }
      : Math.abs(r.z) < 0.08 ? { name: "PERFECT!", pace: 1.2, arc: 0.14 }
      : r.z < 0 ? { name: "SMASH!", pace: 1.6, arc: 0.04 }
      : { name: "", pace: 1, arc: 0.2 };
    // Aim, by where on the can it was hit: its left side sends it right.
    const seen = this.rallySeen(r);
    const side = Math.max(-1, Math.min(1, (px - seen.x) / (CAN_W * Math.max(0.6, seen.s))));
    const w = this.bounds.width;
    r.out = true;
    r.score++;
    this.combo++;
    if (this.combo > this.best) {
      if (!this.newBest && this.best > 0) this.effects.say("NEW BEST!", this.bounds.width / 2, 150);
      this.newBest = true;
      this.best = this.combo;
      try { localStorage.setItem(BEST_KEY, String(this.best)); } catch { /* not kept */ }
    }
    r.speed *= RALLY_FASTER;
    r.pace = shot.pace;
    r.arc = shot.arc;
    r.spin = -r.spin * (1 + 0.1 * Math.random()) * shot.pace;
    r.fromX = r.x; r.fromY = r.y;
    r.z0 = r.z;
    r.toX = Math.max(w * 0.1, Math.min(w * 0.9, w / 2 - side * w * 0.35 + (Math.random() - 0.5) * w * 0.1));
    r.toY = this.bounds.floor * (0.3 + 0.3 * Math.random());
    sfx.knock(shot.pace > 1.3 ? 1 : 0.75, true);
    buzz(HAPTIC_GENERIC);
    this.effects.stood(px, py);
    this.effects.say(shot.name ? `${shot.name} ${r.score}` : String(r.score), px, py - 60);
    this.onTutorial("hit");
    return true;
  }

  /** Advance one burst can's jet by `dt`. */
  private thrust(id: number, entry: Entry, o: number, dt: number) {
    const jet = entry.jet!;
    const fade = jetFade(jet.t / jet.seconds);
    const a = this.state[o + S_ANGLE];
    const push = JET_ACCEL * settings.burstPower * jet.power * fade * dt;
    // The jet leaves through the lid, so the can flies base first, and an
    // off-centre push keeps it corkscrewing.
    this.send({
      type: "kick", id, vx: -Math.sin(a) * push, vy: Math.cos(a) * push,
      spin: (jet.curl * fade + (Math.random() - 0.5) * 40 * jet.power) * dt,
    });
    const out = entry.can.vent((jet.held * fade * dt) / (JET_FADE_AREA * jet.seconds));
    this.stream(entry, o, out, 700 + 1500 * jet.power * fade, dt);
    jet.t += dt;
    if (jet.t >= jet.seconds) {
      this.spray(entry, o, entry.can.vent(1), 1.2, 400);
      entry.jet = null;
    }
    this.send({ type: "mass", id, mass: massOf(entry.can) });
  }

  private slotOf(id: number) {
    for (let i = 0, n = this.count; i < n; i++) if (this.state[i * STRIDE + S_ID] === id) return i;
    return null;
  }

  /** Throw `amount` of a can's drink out of its mouth as droplets, in a cone
   *  `spread` radians wide. */
  private spray(entry: Entry, o: number, amount: number, spread: number, speed: number) {
    this.emitLiquid(entry, o, amount, spread, speed, 0);
  }

  /** Let `amount` out of the mouth as a steady stream: every particle leaves
   *  at nearly the same speed, and the ones emitted this frame are laid out
   *  along the path the stream covered during it, so consecutive frames join
   *  up into one unbroken ribbon instead of a puff per frame. */
  private stream(entry: Entry, o: number, amount: number, speed: number, dt: number) {
    this.emitLiquid(entry, o, amount, 0.05, speed, dt);
  }

  /** `dt` > 0 selects stream behaviour; 0 a burst of scattered spray. */
  private emitLiquid(entry: Entry, o: number, amount: number, spread: number, speed: number, dt: number) {
    const a = this.state[o + S_ANGLE];
    // Unit vector from the can's centre toward its lid, in y-down pixels.
    const ux = Math.sin(a);
    const uy = -Math.cos(a);
    const mx = this.state[o + S_X] + ux * (CAN_H / 2);
    const my = this.state[o + S_Y] + uy * (CAN_H / 2);
    const tint = entry.can.brand % BRANDS.length;
    const steady = dt > 0;
    // Amounts smaller than one particle are carried over to the next call.
    entry.pourDebt += amount;
    const perCan = dropsPerCan(this.particleArea);
    const drops = Math.floor(entry.pourDebt * perCan);
    entry.pourDebt -= drops / perCan;
    // The GPU liquid holds its shape only near its resting density, about
    // one particle per `particleArea`. Piled onto one spot (as the coarser
    // CPU particles are) it is blown apart in every direction the instant
    // it appears. So there a stream is laid out as a filled ribbon as wide
    // as the can's mouth, and made to leave fast enough to carry the flow.
    // (LiquidFun's particles, like the GPU ones, must not be piled on one spot.)
    const dense = this.gpu !== null || this.simEngine === "lf";
    let ribbon = 0;
    if (dense && steady && drops > 0) {
      const area = drops * this.particleArea;
      speed = Math.max(speed, area / (MOUTH_WIDTH * dt * STREAM_PACKING));
      ribbon = Math.min(MOUTH_WIDTH, Math.max(4, area / (speed * dt * STREAM_PACKING)));
    }
    for (let n = 0; n < drops; n++) {
      // Two uniform samples summed lean the cone toward its centre.
      const t = (Math.random() + Math.random() - 1) * spread;
      const c = Math.cos(t);
      const sn = Math.sin(t);
      const v = speed * (steady ? 0.96 + Math.random() * 0.08 : 0.35 + Math.random() * 0.65);
      const vx = this.state[o + S_VX] + (ux * c - uy * sn) * v;
      const vy = this.state[o + S_VY] + (uy * c + ux * sn) * v;
      // Spray on the GPU is spread along its own flight for the same reason.
      const lead = steady ? ((n + Math.random()) / drops) * dt : dense ? Math.random() * SPRAY_LEAD : 0;
      // A stream leaves in two lanes side by side so it reads as a ribbon,
      // not a string of beads; spray scatters around the mouth.
      const lane = ribbon > 0 ? (Math.random() - 0.5) * ribbon : steady ? (n % 2 ? STREAM_LANE : -STREAM_LANE) : (Math.random() - 0.5) * 14;
      const jitter = steady ? 0 : (Math.random() - 0.5) * 14;
      // Starts just clear of the lid, outside the can's own body.
      const out = dense ? MOUTH_CLEAR : 0;
      this.drops.push(mx + ux * out - uy * lane + jitter + vx * lead, my + uy * out + ux * lane + jitter + vy * lead, vx, vy, tint);
    }
  }

  /** Pour as a real can does (LiquidFun engine): out of the opening at the
   *  rim of the lid on whichever side is lower, in a stream as wide as that
   *  opening. How fast it leaves follows Torricelli's law (the speed of a
   *  fall from the drink's surface to the opening), and how much leaves is
   *  what an opening that wide passes at that speed, so a full can pours
   *  hard, the last of it dribbles, and a whole can takes some seconds.
   *  Tipped right over, air has to get in past the drink, and it glugs. */
  private pourFromMouth(entry: Entry, o: number, tip: number, dt: number, id: number) {
    const { can } = entry;
    const a = this.state[o + S_ANGLE];
    // Up out of the lid, and across the can.
    const ux = Math.sin(a);
    const uy = -Math.cos(a);
    const wx = Math.cos(a);
    const wy = Math.sin(a);
    const g = Math.hypot(this.gravityNow.x, this.gravityNow.y) || 1;
    // The opening is on whichever side of the lid is lower. It only moves
    // to the other side once that side is clearly lower: near upright the
    // two are level, and choosing afresh each frame made the drink come out
    // of the two sides by turns.
    const lean = (wx * this.gravityNow.x + wy * this.gravityNow.y) / g;
    if (entry.pourSide === undefined || Math.abs(lean) > POUR_SIDE_SWITCH) entry.pourSide = lean >= 0 ? 1 : -1;
    const side = entry.pourSide;
    const off = side * (CAN_W / 2 - CAN_MOUTH / 2 - 3);
    const mx = this.state[o + S_X] + ux * (CAN_H / 2 + 4) + wx * off;
    const my = this.state[o + S_Y] + uy * (CAN_H / 2 + 4) + wy * off;
    const head = can.fill * CAN_H * Math.max(0.1, tip);
    const speed = 50 + 0.6 * Math.sqrt(2 * g * head);
    const glug = tip > GLUG_FROM ? 0.3 + 0.7 * Math.max(0, Math.sin(performance.now() * 0.001 * 2 * Math.PI * GLUG_HZ + id)) : 1;
    const poured = can.pour(tip, dt, (CAN_MOUTH * speed * glug * dt) / (CAN_W * CAN_H * settings.drinkVolume));
    if (poured <= 0) return 0;
    this.pouredNow += poured;
    entry.pourDebt += poured;
    const perCan = dropsPerCan(this.particleArea);
    const drops = Math.floor(entry.pourDebt * perCan);
    entry.pourDebt -= drops / perCan;
    const tint = can.brand % BRANDS.length;
    const vx = this.state[o + S_VX] + ux * speed;
    const vy = this.state[o + S_VY] + uy * speed;
    for (let n = 0; n < drops; n++) {
      const across = (Math.random() - 0.5) * CAN_MOUTH;
      const lead = ((n + Math.random()) / drops) * dt;
      this.drops.push(mx + wx * across + vx * lead, my + wy * across + vy * lead, vx, vy, tint);
    }
    return poured;
  }

  private pushRegions() {
    const regions = this.extraRegions();
    for (let i = 0, n = this.count; i < n; i++) {
      const o = i * STRIDE;
      const a = this.state[o + S_ANGLE];
      const c = Math.abs(Math.cos(a));
      const s = Math.abs(Math.sin(a));
      const w = c * CAN_W + s * CAN_H;
      const h = s * CAN_W + c * CAN_H;
      regions.push({ x: this.state[o + S_X] - w / 2, y: this.state[o + S_Y] - h / 2, w, h });
    }
    for (const q of this.rallies) {
      const seen = this.rallySeen(q);
      const r = CAN_H * Math.max(0.3, seen.s);
      regions.push({ x: seen.x - r, y: seen.y - r, w: 2 * r, h: 2 * r });
    }
    void invoke("set_hit_regions", { regions });
  }

  /** Give the GPU engine this frame's liquid and obstacles, advance it, and
   *  pass the pool depth it measured on to the physics for buoyancy. */
  private stepGpu(gpu: LiquidEngine, dt: number) {
    if (this.drops.length) gpu.emit(this.drops);
    const boxes = [];
    for (let i = 0, n = this.count; i < n; i++) {
      const o = i * STRIDE;
      const entry = this.cans.get(this.state[o + S_ID]);
      if (!entry) continue;
      const a = this.state[o + S_ANGLE];
      const stands = 1 - crushShare(entry.can.crushed) * (1 - CRUSH_STYLES[entry.style % CRUSH_STYLES.length].height);
      // A crumpled can is drawn a good deal smaller than the box it is
      // simulated as; the liquid is kept out of a correspondingly smaller
      // box, or a ring of empty space shows round the can.
      const slim = 1 - 0.3 * entry.can.crushed;
      boxes.push({ x: this.state[o + S_X], y: this.state[o + S_Y], cos: Math.cos(a), sin: Math.sin(a), hw: (CAN_W / 2) * slim, hh: ((CAN_H * stands) / 2) * slim, vx: this.state[o + S_VX], vy: this.state[o + S_VY] });
    }
    gpu.setObstacles(boxes, this.gpuLedges);
    gpu.frame(dt);
    // (The pool engine has its levels to hand every frame; the GPU ones
    // read theirs back now and then.)
    if (++this.gpuFrames % (gpu.solver === "pool" ? 1 : 6) === 0) this.send({ type: "levels", depths: gpu.depths.slice(), column: gpu.columnWidth });
  }

  /** Set the sound of the liquid from what the engine measured this frame:
   *  how hard liquid is landing, how much of it is moving, how much is
   *  being poured and how fizzy it is. */
  private soundWater(dt: number) {
    if (dt <= 0) return;
    const pour = this.pouredNow / dt;
    this.pouredNow = 0;
    let splash = this.fluidInfo[F_SPLASH];
    let slosh = this.fluidInfo[F_SLOSH];
    let count = this.fluidInfo[F_COUNT];
    if (this.gpu) {
      // The GPU engines keep their particles on the graphics card. What
      // they do hand back is the depth of the pool in each column, so the
      // liquid's movement is read off how fast those depths are changing.
      const d = this.gpu.depths;
      if (this.depthsBefore.length !== d.length) this.depthsBefore = d.slice();
      let moved = 0;
      let area = 0;
      for (let c = 0; c < d.length; c++) {
        moved += Math.abs(d[c] - this.depthsBefore[c]);
        area += d[c];
      }
      if (moved > 0) {
        // (Depths arrive less often than frames on some engines: spread
        // what changed over the time since they last did.)
        this.depthsBefore.set(d);
        const rate = (moved * this.gpu.columnWidth) / Math.max(dt, this.depthsAge + dt);
        this.depthsAge = 0;
        this.gpuStir += (rate - this.gpuStir) * 0.5;
      } else {
        this.depthsAge += dt;
        if (this.depthsAge > 0.25) this.gpuStir *= 0.8;
      }
      // In the units the particle engines report: as many particles as
      // would cover the pool, and each px² a second on the move counted as
      // a particle's worth of speed.
      count = (area * this.gpu.columnWidth) / LF_PARTICLE_AREA;
      slosh = this.gpuStir / LF_PARTICLE_AREA / 4;
      splash = 0;
    }
    const sound = this.ear.hear({ pour, splash, slosh, count, fizz: this.renderer.liquid.fizzLevel, dt });
    waterSound.set(sound);
    if (sound.splash) sfx.splash(sound.splash.size, sound.splash.gain);
  }

  /** Ask for a redraw and a hit-region refresh on the next frame. */
  invalidate() {
    this.dirty = true;
  }

  private frame = (now: number) => {
    requestAnimationFrame(this.frame);
    const frame = this.meta[M_FRAME];
    if (frame === this.seenFrame && !this.dirty) {
      this.lastDraw = now;
      return;
    }
    this.seenFrame = frame;
    const dt = Math.min(0.05, (now - this.lastDraw) / 1000);
    this.lastDraw = now;

    // Anything still changing on its own keeps the loop awake.
    let lively = false;
    const flying: number[] = [];
    const primed: number[] = [];
    const alive = new Set<number>();
    if (this.held === null && this.whirl) { this.whirl = null; this.effects.whirl(null); }
    for (let i = 0, n = this.count; i < n; i++) {
      const o = i * STRIDE;
      const id = this.state[o + S_ID];
      const entry = this.cans.get(id);
      if (!entry) continue;
      alive.add(id);
      const { can } = entry;
      const vx = this.state[o + S_VX];
      const vy = this.state[o + S_VY];
      // Just thrown: speed streaks behind it for half a second.
      const tossT = this.tossedAt.get(id);
      if (tossT !== undefined) {
        const age = (now - tossT) / 1000;
        if (age > 0.5) this.tossedAt.delete(id);
        else this.effects.streak(this.state[o + S_X], this.state[o + S_Y], vx, vy, 1 - age / 0.5);
      }
      // The can in hand: how fast it is being whirled, for the spin ring.
      if (id === this.held && dt > 0) {
        const angle = this.state[o + S_ANGLE];
        const prev = this.whirl;
        let d = prev ? angle - prev.angle : 0;
        d = Math.atan2(Math.sin(d), Math.cos(d));
        const w = prev ? prev.w + (d / dt - prev.w) * 0.3 : 0;
        this.whirl = { angle, w };
        this.effects.whirl({ x: this.state[o + S_X], y: this.state[o + S_Y], angle, w, r: CAN_H * 0.62 });
      }

      // Any can that is thrown about swells, whether it is in the hand,
      // knocked by other cans, or tossed by the laptop being shaken. What
      // counts is how sharply its velocity changes; falling freely does not.
      if (dt > 0) {
        const jolt = Math.hypot(vx - entry.vx, vy - entry.vy);
        const accel = jolt / dt;
        // A can stopped or turned that sharply has hit something. (Not the
        // one in the hand, which is being swung, nor one riding its own jet.)
        if (jolt > KNOCK_FROM && id !== this.held && !entry.jet) sfx.knock(Math.min(1, (jolt - KNOCK_FROM) / KNOCK_SPAN), this.touchingCan(i));
        if (accel > SHAKE_THRESHOLD) {
          // The drink in it slops against the can.
          if (can.fill > SHAKE_SOUND_FILL && now - this.lastShake > SHAKE_SOUND_GAP) {
            this.lastShake = now;
            sfx.shake(Math.min(1, accel / (4 * SHAKE_THRESHOLD)), can.fill);
          }
          const power = can.shake(accel, dt);
          if (power > 0) this.ignite(id, entry, o, power, true);
          else if (id === this.held && can.pressure > 0.8 && now - this.lastBuzz > 140) {
            this.lastBuzz = now;
            buzz(HAPTIC_ALIGNMENT);
          }
        } else {
          can.rest(dt);
        }
      }
      entry.vx = vx;
      entry.vy = vy;
      // Keep what collides in step with what is drawn as the can swells.
      if (Math.abs(can.pressure - entry.swell) > SHAPE_STEP || (can.pressure === 0 && entry.swell !== 0)) {
        entry.swell = can.pressure;
        this.send({ type: "shape", id, crush: this.bodyCrush(id), swell: can.pressure });
      }

      // How far the can leans from upright decides whether it pours: a full
      // can spills at a shallow lean, a nearly empty one has to be tipped
      // right over. Lying on its side, a can keeps only its last fifth.
      const lean = Math.acos(Math.max(-1, Math.min(1, Math.cos(this.state[o + S_ANGLE]))));
      const spillsAt = POUR_FULL_LEAN + (1 - can.fill) * (POUR_EMPTY_LEAN - POUR_FULL_LEAN);
      const tip = Math.max(0, Math.min(1, (lean - spillsAt) / POUR_RAMP));
      if (this.simEngine === "lf") {
        if (tip > 0 && can.state === "open" && this.pourFromMouth(entry, o, tip, dt, id) > 0) this.send({ type: "mass", id, mass: massOf(can) });
      }
      const poured = this.simEngine === "lf" ? 0 : can.pour(tip, dt);
      if (poured > 0) {
        this.pouredNow += poured;
        // Torricelli: liquid leaves a hole at the speed it would reach falling
        // from the surface above it, so a full, steeply tipped can pours fast
        // and the last of it dribbles. (Halved: a can mouth glugs.)
        const head = can.fill * CAN_H * Math.max(0.1, tip);
        this.stream(entry, o, poured, 140 + 0.5 * Math.sqrt(2 * DEFAULT_GRAVITY * settings.gravity * head), dt);
        this.send({ type: "mass", id, mass: massOf(can) });
      }
      if (entry.jet) this.thrust(id, entry, o, dt);

      const x = this.state[o + S_X];
      const y = this.state[o + S_Y];
      // A crushed can flicked upward sails off the top of the screen and is
      // gone. Any other can that goes up there falls back down.
      if (entry.tossed) this.send({ type: "kick", id, vx: 0, vy: -TOSS_LIFT * dt, spin: 0 });
      const binned = entry.tossed && y < -CAN_H;
      if (entry.fading) entry.fade -= dt * FADE_RATE;
      if (binned || entry.fade <= 0) {
        if (this.held === id) this.held = null;
        this.cans.delete(id);
        alive.delete(id);
        this.send({ type: "remove", id });
        void invoke("diag", { msg: `can ${id} removed: ${binned ? "tossed away" : "faded"}` });
        if (binned) {
          sfx.clank();
          this.onBinned();
        }
        continue;
      }

      if (Math.hypot(vx, vy) >= CHAIN_SPEED) flying.push(o);
      else if (can.state === "sealed" && can.pressure >= CHAIN_FROM) primed.push(o);
      lively ||= can.pressure > 0 || poured > 0 || entry.fading || entry.jet !== null || entry.tossed;
      this.renderer.place(id, can.brand, entry.style, x, y, this.state[o + S_ANGLE], vx, vy, dt, {
        swell: can.pressure, crush: can.crushed, scale: entry.fade, open: can.state !== "sealed",
      });
    }
    this.effects.score(this.rallies.length || this.combo ? { now: this.combo, best: this.best, hot: this.newBest } : null);
    if (this.rallies.length) {
      this.rallies = this.rallies.filter((r) => this.stepRally(r, dt));
      for (const r of this.rallies) alive.add(r.mesh);
      lively = true;
    }
    this.effects.commitReach();
    this.renderer.prune(alive);

    // Chain reaction: a can flying hard into a swollen one sets it off too.
    for (const target of primed) {
      const hit = flying.some((f) =>
        Math.hypot(this.state[f + S_X] - this.state[target + S_X], this.state[f + S_Y] - this.state[target + S_Y]) < CHAIN_REACH);
      const id = this.state[target + S_ID];
      const entry = hit ? this.cans.get(id) : undefined;
      const power = entry?.can.knock() ?? 0;
      if (entry && power > 0) this.ignite(id, entry, target, power);
    }

    if (this.gpu) {
      this.stepGpu(this.gpu, dt);
    } else if (this.drops.length) {
      this.send({ type: "drops", data: new Float32Array(this.drops) });
    }
    this.drops = [];
    this.renderer.liquid.sync(this.fluid, this.fluidInfo, this.bounds.width, this.bounds.floor, this.renderer.screenHeight);
    this.renderer.draw();
    this.soundWater(dt);
    // Moving cans and CPU liquid bump the frame counter by themselves; the
    // GPU liquid has to be kept going from here.
    this.dirty = lively || this.held !== null || (this.gpu ? (this.gpu.busy ?? this.gpu.active) : false) || this.renderer.liquid.fizzing;

    // Hit regions lag the picture by at most two frames; the native side pads them.
    if (now - this.regionsSent > 30) {
      this.regionsSent = now;
      this.pushRegions();
    }
  };
}

function massOf(can: Can) {
  return EMPTY_MASS + (FULL_MASS - EMPTY_MASS) * can.fill;
}
