// The same job as Sim (cans, and the liquid they float in), done by
// LiquidFun: Google's particle liquid built into the Box2D physics engine,
// here through its WebAssembly build (box2d-wasm, LiquidFun flavour).
//
// Nothing about how the liquid moves is ours. The engine moves the cans and
// the particles in one world, so they push each other both ways: a can
// displaces liquid, floats in it, is carried along by it, and stirs it when
// it is dipped in and pulled out, whichever way gravity points. This file
// only translates: the app's messages into engine calls, and the engine's
// state back into the buffers the app draws from. It answers to exactly the
// messages Sim does, so everything outside the worker is unchanged.
import Box2DFactory from "box2d-wasm/dist/es/Box2D.simd.js";
import wasmUrl from "box2d-wasm/dist/es/Box2D.simd.wasm?url";
import { FLUID_STRIDE, F_BASE, F_COUNT, F_DRAINING, F_FUNNEL, F_LOAD, F_RGB, F_SLOSH, F_SPLASH, SLOSH_CAP, SPLASH_FROM } from "./Fluid";
import {
  CAN_H, CAN_W, CRUSHED_HEIGHT, MAX_CANS, M_COUNT, M_FRAME, STRIDE, SWOLLEN_WIDTH, S_ANGLE, S_ID, S_VX, S_VY, S_X, S_Y, UNIT,
  type Bounds, type FromSim, type ToSim,
  FULL_MASS,
} from "./protocol";
import { DEPTH_CELL, Depths } from "./Depths";
import { DEEP_CELL, Deep } from "./Deep";
import { STEP, tuning } from "./Sim";

/** Radius of a liquid particle, px. Smaller looks finer and costs more:
 *  measured at this screen size, about 5,700 particles of radius 5 take
 *  4.4 ms a step and 11,500 of radius 3.5 take 10.7 ms. */
/** Radius of a liquid particle, px, and the liquid it stands for (they sit
 *  about 1.5 radii apart). The engine's cost goes with how many particles
 *  there are, not their size, so the size is set by the screen: at 8 px on
 *  a 1800 × 1100 play area, the live cap fills about half of it. A larger
 *  screen gets larger particles, so it fills as far at the same cost. */
export let LF_PARTICLE_RADIUS = 8;
export let LF_PARTICLE_AREA = (LF_PARTICLE_RADIUS * 1.5) ** 2;
const REFERENCE_AREA = 1800 * 1100;
/** Size the particles for a play area. Call before the engine or the app
 *  uses them (each thread has its own copy of this module). */
export function sizeLiquidFor(width: number, floor: number) {
  const r = 8 * Math.sqrt((width * floor) / REFERENCE_AREA);
  LF_PARTICLE_RADIUS = Math.min(12, Math.max(6, Math.round(r * 2) / 2));
  LF_PARTICLE_AREA = (LF_PARTICLE_RADIUS * 1.5) ** 2;
}
/** The engine is stepped at half the rate the worker ticks, with this many
 *  passes over the cans' velocities and positions and over the particles. */
const LIQUID_STEP = 2 * STEP;
const VELOCITY_PASSES = 8;
const POSITION_PASSES = 3;
const PARTICLE_PASSES = 4;
const LF_PRESSURE = 0.1;
const ESCAPE_MARGIN = 400;
/** Most particles simulated at once. The deep part of a pool is not
 *  simulated (see Depths), so this bounds the liquid near surfaces and in
 *  the air, not how much liquid there can be. */
const LF_LIVE_CAP = 12_000;
/** The deep part of the pool is looked over once in this many steps. */
const DEPTHS_EVERY = 6;
/** Whether the deep part of the pool is put away at all. Off: tried on
 *  2026-11-18 and turned down, because the middle of the pool then stood
 *  still like a block while the surface moved (see devlog 17). */
const FREEZE_DEPTHS = false;
/** Keep the deep part of the pool as a water height per column (see Deep)
 *  under a live layer of particles. */
const DEEP_POOL = false;
/** How thick the live layer of particles over the deep part is kept, px. */
const KEEP_LIVE = 60;
/** How much of the bottom of the live layer is taken into the deep part at
 *  a time, px. */
const ABSORB_BAND = 12;
/** Ticks between takings. */
const DEEP_EVERY = 2;
/** Below this share of gravity pointing down the screen the deep part
 *  cannot stand (the water would pile against a side), so it is let out as
 *  particles; it forms again once the screen is back above DEEP_BACK. */
const DEEP_TILT = 0.6;
const DEEP_BACK = 0.75;
/** How fast the open drain lowers the deep part over it, px a second. */
const DEEP_DRAIN = 260;
/** Collision category of frozen cells: particles rest on them, cans pass
 *  through (and are floated by hand, as the liquid there would). */
const ICE_BIT = 4;
/** Turn of gravity (radians) that puts the whole pool back into play, and
 *  how long (s) gravity must then hold before any of it is put away again. */
const TIP_MELT = 0.2;
const STEADY_BEFORE_FREEZE = 1.5;
/** Dots drawn across a frozen cell, each way. */
const ICE_DOTS = 3;
/** How hard the hand pulls a held can toward the cursor: the frequency (Hz)
 *  and damping ratio of the spring between them. */
const HAND_HZ = 9;
const HAND_DAMPING = 0.8;
/** Share of its speed a can keeps when let go (see Sim: a cursor crosses the
 *  screen far faster than a hand moves a real can). */
const THROW_KEEP_MIN = 0.15;
const THROW_KEEP_MAX = 0.9;
const THROW_FULL_SPEED = 5000;
const THROW_FULL_STROKE = 500;
const THROW_WINDOW = 15;
/** The top of the screen is closed off once the downward share of gravity
 *  falls below this. */
const CEILING_FROM = 0.5;
/** Reach (px) of the open drain: liquid inside it is gone, and a can that
 *  the liquid has carried inside it is swallowed. */
const DRAIN_REACH = 46;
const DRAIN_SWALLOW = 70;
/** How far (px) below a ledge's top a can's lowest point may be and still
 *  count as standing on it. */
const LEDGE_TOLERANCE = 12;
const LEDGE_HALF = 5;
/** Liquid slower than this (px/s) for this long (s) counts as at rest. */
/** Scale on a can's weight when it is turned into a density (see `density`). */
const CAN_DENSITY = 1.3;
/** An opened can lying in the liquid fills through its mouth and sinks:
 *  seconds to fill, and to run out again once lifted clear. A sealed can
 *  (at full weight) is heavy enough to sink as it is. */
const FLOOD_TIME = 5;
const EMPTY_TIME = 1.5;
/** Particles touching a can from which it counts as pushed right under
 *  (a can floating on top touches fewer). */
const FLOOD_FROM = 25;
/** Drag (per second) on a can fully in the liquid, the number of particles
 *  touching it that counts as fully in, and the size of one of the engine's
 *  particle-body contact records in 4-byte words. */
/** What a can plunging into the liquid adds to the splash measure, per px/s
 *  of its speed, for going from dry to fully in. */
const PLUNGE = 0.05;
const LIQUID_DRAG = 7;
const WET_AT = 14;
const CONTACT_WORDS = 7;
/** Where a can is sampled to see how much of it is in the frozen part of
 *  the pool: its centre and four points toward its corners, as shares of
 *  its half-width and half-height. */
const ICE_SAMPLES = [[0, 0], [-0.6, -0.6], [0.6, -0.6], [-0.6, 0.6], [0.6, 0.6]];
const REST_SPEED = 6;
const REST_FOR = 1;

type Init = Extract<ToSim, { type: "init" }>;
// The typings shipped with the package cover thousands of members; the
// handful used here are spelled out by use instead.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type B2 = any;
/** Spin (rad/s) at release that makes it a flip; how much of the gap to the
 *  wanted spin is closed each step; how near upright a landing stands. */
const FLIP_MIN_SPIN = 6;
const FLIP_ASSIST = 0.12;
const FLIP_STAND = 0.55;
/** Stacking: how far to the side (px) a standing can below still catches a
 *  falling one, how strongly it is drawn over it, and how tilted it may
 *  land on it and still be set standing (more forgiving than the floor). */
const STACK_CATCH = 90;
const STACK_PULL = 0.07;
const STACK_STAND = 0.55;
/** A flip's toss: how high it rises (px, whatever gravity is set to), and
 *  sideways speed at most (px/s), the way the hand went. */
const FLIP_TOSS_HEIGHT = 230;
const FLIP_TOSS_SIDE = 450;
/** Upward hand speed at release (px/s) that counts as a toss, and how high
 *  the hardest toss goes (px). */
const TOSS_FROM = 200;
const TOSS_MAX_HEIGHT = 520;
type CanBody = { body: B2; fixture: B2; crush: number; swell: number; mass: number; hw: number; hh: number; flooded?: number; shownFlood?: number };

let b: B2;

export class LfSim {
  static async ready() {
    b ??= await (Box2DFactory as B2)({ locateFile: () => wasmUrl });
  }

  private readonly world: B2;
  private readonly ground: B2;
  private readonly liquid: B2;
  private readonly meta: Int32Array;
  private readonly state: Float32Array;
  private readonly fluid: Float32Array;
  private readonly info: Float32Array;
  private readonly palette: number[];
  private readonly cans = new Map<number, CanBody>();
  /** The deep, unsimulated part of the pool, and the body and boxes that
   *  make it solid to the particles above it. */
  private readonly depths: Depths;
  private readonly ice: B2;
  private iceBoxes: B2[] = [];
  private readonly deep: Deep;
  private deepBoxes: B2[] = [];
  /** Deep liquid that did not fit as particles when let out: its area and
   *  colour, put back when the deep part forms again. */
  private reserve = 0;
  private reserveRgb = [1, 1, 1];
  private deepLetOut = false;
  private ticks = 0;
  /** Seconds since gravity last turned by much. */
  private steady = 0;
  private steadyDir = Math.PI / 2;
  /** A point to hand to the engine, reused. */
  private spot: B2 = null;
  /** By the engine's own address for a body, to find a can from a contact. */
  private readonly byBody = new Map<number, CanBody>();
  private bounds: Bounds;
  private walls: B2[] = [];
  private ceiling: B2 = null;
  private ledges = new Map<number, { body: B2; fixture: number; y: number }>();
  private readonly ledgeTops = new Map<number, number>();
  private gravity = { x: 0, y: 0 };
  private drain: number | null = null;
  private hand: { can: CanBody; joint: B2; x: number; y: number; tx: number; ty: number } | null = null;
  private trail: { x: number; y: number }[] = [];
  private drained = new Set<number>();
  private reported = new Set<number>();
  private odd = false;
  private still = 0;
  load = 0;
  /** For the sound of the liquid: each particle's speed a step ago, how
   *  many there were, and the three measures published (see Fluid). */
  private readonly lastSpeed: Float32Array;
  private lastCount = 0;
  private splash = 0;
  private slosh = 0;
  private draining = 0;
  private taken = 0;
  /** How wet each can was a step ago, to hear it go into the liquid. */
  private readonly wetness = new WeakMap<CanBody, number>();

  /** Call only after `LfSim.ready()` has resolved. */
  constructor(init: Init) {
    this.meta = new Int32Array(init.meta);
    this.state = new Float32Array(init.state);
    this.fluid = new Float32Array(init.fluid);
    this.info = new Float32Array(init.fluidInfo);
    this.lastSpeed = new Float32Array(Math.floor(this.fluid.length / FLUID_STRIDE));
    this.palette = init.palette;
    this.bounds = init.bounds;
    sizeLiquidFor(init.bounds.width, init.bounds.floor);
    this.gravity = { x: 0, y: init.gravity };
    this.world = new b.b2World(new b.b2Vec2(0, init.gravity / UNIT));
    this.ground = this.world.CreateBody(new b.b2BodyDef());
    const def = new b.b2ParticleSystemDef();
    def.radius = LF_PARTICLE_RADIUS / UNIT;
    // As dense as the cans are reckoned against: a full can just floats.
    def.density = 1;
    // Half the engine's usual surface tension: at full strength the liquid
    // held together in lumps, like jelly, where a can pushed through it.
    // How hard squeezed particles push back. At the engine's usual 0.05
    // the liquid gave like a sponge under this game's strong gravity:
    // poured to 566 px deep it stood 249 px, packed three times over at the
    // bottom, heaving, and soft to push a can through.
    def.pressureStrength = LF_PRESSURE;
    def.surfaceTensionPressureStrength = 0.1;
    def.surfaceTensionNormalStrength = 0.1;
    def.maxCount = LF_LIVE_CAP;
    this.liquid = this.world.CreateParticleSystem(def);
    // At the limit the oldest liquid makes way for new.
    this.liquid.SetDestructionByAge(true);
    this.depths = new Depths(this.bounds.width, this.bounds.floor, DEPTH_CELL ** 2 / LF_PARTICLE_AREA);
    this.ice = this.world.CreateBody(new b.b2BodyDef());
    this.deep = new Deep(this.bounds.width);
    this.spot = new b.b2Vec2(0, 0);
    this.buildWalls();
    this.listen();
  }

  private box(hx: number, hy: number, x: number, y: number) {
    const shape = new b.b2PolygonShape();
    shape.SetAsBox(hx, hy, new b.b2Vec2(x, y), 0);
    const def = new b.b2FixtureDef();
    def.shape = shape;
    def.friction = 0.7;
    return this.ground.CreateFixture(def);
  }

  private buildWalls() {
    for (const wall of this.walls) this.ground.DestroyFixture(wall);
    const w = this.bounds.width / UNIT;
    const floor = this.bounds.floor / UNIT;
    const thick = 2;
    const tall = 200;
    this.ceiling = this.box(w / 2 + thick * 2, thick, w / 2, -thick);
    this.walls = [
      this.box(w / 2 + thick * 2, thick, w / 2, floor + thick),
      this.box(thick, tall, -thick, floor - tall),
      this.box(thick, tall, w + thick, floor - tall),
      this.ceiling,
    ];
    this.setCeiling();
  }

  /** The lid over the top of the screen is only solid while the screen is
   *  tipped far enough that things would otherwise fall out of the top. */
  private setCeiling() {
    const g = Math.hypot(this.gravity.x, this.gravity.y) || 1;
    this.ceiling.SetSensor(this.gravity.y / g >= CEILING_FROM);
  }

  /** A window's top edge holds up what lands on it and nothing else: a can
   *  arriving from below or from the side passes in front of the window. */
  private listen() {
    const listener = new b.JSContactListener();
    listener.BeginContact = () => {};
    listener.EndContact = () => {};
    listener.PostSolve = () => {};
    listener.PreSolve = (contactPtr: number) => {
      const contact = b.wrapPointer(contactPtr, b.b2Contact);
      const fa = contact.GetFixtureA();
      const fb = contact.GetFixtureB();
      const ledgeA = this.ledgeTops.get(b.getPointer(fa));
      const top = ledgeA ?? this.ledgeTops.get(b.getPointer(fb));
      if (top === undefined) return;
      const other = (ledgeA !== undefined ? fb : fa).GetBody();
      const can = this.byBody.get(b.getPointer(other));
      if (!can) return;
      const angle = other.GetAngle();
      const reach = Math.abs(Math.cos(angle)) * can.hh + Math.abs(Math.sin(angle)) * can.hw;
      // Where its lowest point was before this step's fall.
      const lowest = other.GetPosition().y * UNIT + reach - Math.max(0, other.GetLinearVelocity().y) * UNIT * LIQUID_STEP;
      if (lowest > top + LEDGE_TOLERANCE) contact.SetEnabled(false);
    };
    this.world.SetContactListener(listener);
  }

  private size(crush: number, swell: number) {
    return {
      hw: (CAN_W / 2) * (1 + (SWOLLEN_WIDTH - 1) * Math.pow(swell, 0.6)),
      hh: (CAN_H * (1 - (1 - CRUSHED_HEIGHT) * crush)) / 2,
    };
  }

  /** A can's density against the liquid's 1: its weight over the space it
   *  takes up, scaled so that a full, unopened can is a little denser than
   *  the drink and sinks, while an empty one rides high. */
  private density(can: CanBody) {
    const mass = can.mass + Math.max(0, FULL_MASS - can.mass) * (can.flooded ?? 0);
    return (mass * CAN_DENSITY) / ((4 * can.hw * can.hh) / (UNIT * UNIT));
  }

  /** Give a can the outline for how crushed and swollen it is, weighing
   *  what it is meant to. */
  private shape(can: CanBody) {
    if (can.fixture) can.body.DestroyFixture(can.fixture);
    const { hw, hh } = this.size(can.crush, can.swell);
    can.hw = hw;
    can.hh = hh;
    const shape = new b.b2PolygonShape();
    shape.SetAsBox(hw / UNIT, hh / UNIT);
    const def = new b.b2FixtureDef();
    def.shape = shape;
    def.friction = 0.55;
    def.restitution = 0.18;
    def.density = this.density(can);
    const filter = new b.b2Filter();
    filter.maskBits = 0xffff & ~ICE_BIT;
    def.filter = filter;
    can.fixture = can.body.CreateFixture(def);
  }

  /** Apply one message from the main thread. */
  handle(m: Exclude<ToSim, Init>) {
    this.still = 0;
    switch (m.type) {
      case "bounds":
        this.bounds = m.bounds;
        this.depths.resize(m.bounds.width, m.bounds.floor);
        this.deep.resize(m.bounds.width);
        this.reserve = 0;
        this.buildIce();
        this.buildWalls();
        for (const can of this.cans.values()) can.body.SetAwake(true);
        break;
      case "spawn": {
        if (this.cans.size >= MAX_CANS) break;
        const def = new b.b2BodyDef();
        def.type = b.b2_dynamicBody;
        def.position = new b.b2Vec2(m.x / UNIT, m.y / UNIT);
        def.angle = m.angle;
        def.linearVelocity = new b.b2Vec2(m.vx / UNIT, m.vy / UNIT);
        def.angularVelocity = m.spin;
        def.angularDamping = tuning.freeAngularDamping;
        def.bullet = true;
        const can: CanBody = { body: this.world.CreateBody(def), fixture: null, crush: 0, swell: 0, mass: m.mass, hw: 0, hh: 0 };
        this.shape(can);
        this.cans.set(m.id, can);
        this.byBody.set(b.getPointer(can.body), can);
        break;
      }
      case "grab": {
        const can = this.cans.get(m.id);
        if (!can) break;
        this.letGo();
        this.unweld(can);
        // The engine's own mouse joint: a spring from the cursor to the
        // point of the can that was taken hold of.
        const at = can.body.GetWorldPoint(new b.b2Vec2(m.localX / UNIT, m.localY / UNIT));
        const def = new b.b2MouseJointDef();
        def.bodyA = this.ground;
        def.bodyB = can.body;
        def.target = at;
        const mass = can.body.GetMass();
        const omega = 2 * Math.PI * HAND_HZ;
        def.stiffness = mass * omega * omega;
        def.damping = 2 * mass * HAND_DAMPING * omega;
        def.maxForce = 4000 * mass;
        const joint = b.castObject(this.world.CreateJoint(def), b.b2MouseJoint);
        can.body.SetAwake(true);
        can.body.SetAngularDamping(tuning.heldAngularDamping);
        this.hand = { can, joint, x: m.x / UNIT, y: m.y / UNIT, tx: at.x, ty: at.y };
        this.trail = [];
        break;
      }
      case "drag":
        if (this.hand) {
          this.hand.x = m.x / UNIT;
          this.hand.y = m.y / UNIT;
        }
        break;
      case "release":
        this.letGo(true);
        break;
      case "kick": {
        const can = this.cans.get(m.id);
        if (!can) break;
        const v = can.body.GetLinearVelocity();
        can.body.SetLinearVelocity(new b.b2Vec2(v.x + m.vx / UNIT, v.y + m.vy / UNIT));
        can.body.SetAngularVelocity(can.body.GetAngularVelocity() + m.spin);
        can.body.SetAwake(true);
        break;
      }
      case "jolt":
        for (const can of this.cans.values()) {
          const v = can.body.GetLinearVelocity();
          can.body.SetLinearVelocity(new b.b2Vec2(v.x, v.y - (m.speed / UNIT) * (0.5 + Math.random() * 0.5)));
          can.body.SetAwake(true);
        }
        this.push(0, (-m.speed * 0.6) / UNIT, true);
        break;
      case "shove":
        for (const can of this.cans.values()) {
          const v = can.body.GetLinearVelocity();
          can.body.SetLinearVelocity(new b.b2Vec2(v.x + m.vx / UNIT, v.y));
          can.body.SetAwake(true);
        }
        this.push(m.vx / UNIT, 0, false);
        break;
      case "mass": {
        const can = this.cans.get(m.id);
        if (!can) break;
        can.mass = m.mass;
        can.fixture.SetDensity(this.density(can));
        can.body.ResetMassData();
        break;
      }
      case "shape": {
        const can = this.cans.get(m.id);
        if (!can) break;
        can.crush = m.crush;
        can.swell = m.swell;
        this.shape(can);
        can.body.SetAwake(true);
        break;
      }
      case "gravity":
        this.gravity = { x: m.x, y: m.y };
        this.world.SetGravity(new b.b2Vec2(m.x / UNIT, m.y / UNIT));
        this.setCeiling();
        for (const can of this.cans.values()) can.body.SetAwake(true);
        break;
      case "drops": {
        const def = new b.b2ParticleDef();
        // (Not the engine's colour mixing: left running it drifted every
        // drink toward white. Drinks blend where they are drawn instead.)
        def.flags = b.b2_waterParticle | b.b2_tensileParticle;
        for (let i = 0; i + 4 < m.data.length; i += 5) {
          const c = m.data[i + 4] * 3;
          def.position = new b.b2Vec2(m.data[i] / UNIT, m.data[i + 1] / UNIT);
          def.velocity = new b.b2Vec2(m.data[i + 2] / UNIT, m.data[i + 3] / UNIT);
          def.color = new b.b2ParticleColor(this.palette[c] * 255, this.palette[c + 1] * 255, this.palette[c + 2] * 255, 255);
          this.liquid.CreateParticle(def);
        }
        break;
      }
      case "dry": {
        for (let i = this.liquid.GetParticleCount() - 1; i >= 0; i--) if (Math.random() < m.share) this.liquid.DestroyParticle(i);
        for (let i = 0; i < this.deep.cols; i++) this.deep.h[i] *= 1 - m.share;
        this.reserve *= 1 - m.share;
        if (this.depths.frozen > 0) {
          const d = this.depths;
          for (let c = 0; c < d.solid.length; c++) {
            if (!d.solid[c] || Math.random() >= m.share) continue;
            d.solid[c] = 0;
            d.held[c] = 0;
            d.frozen--;
          }
          this.buildIce();
        }
        break;
      }
      case "plug":
        this.drain = m.open ? m.x : null;
        break;
      case "ledges":
        this.setLedges(m.ledges);
        break;
      case "levels":
        // The engine floats the cans itself.
        break;
      case "remove":
        this.remove(m.id);
        break;
      case "clear":
        for (const id of [...this.cans.keys()]) this.remove(id);
        for (let i = this.liquid.GetParticleCount() - 1; i >= 0; i--) this.liquid.DestroyParticle(i);
        this.depths.clear();
        this.buildIce();
        this.deep.clear();
        this.reserve = 0;
        break;
    }
  }

  /** Add a velocity to all the liquid (`scatter`: by a random share of it). */
  private push(vx: number, vy: number, scatter: boolean) {
    const count = this.liquid.GetParticleCount();
    if (count === 0) return;
    const v = new Float32Array(b.HEAPF32.buffer, b.getPointer(this.liquid.GetVelocityBuffer()), count * 2);
    for (let i = 0; i < count; i++) {
      const share = scatter ? 0.4 + Math.random() * 0.6 : 1;
      v[i * 2] += vx * share;
      v[i * 2 + 1] += vy * share;
    }
  }

  private letGo(thrown = false) {
    if (!this.hand) return;
    const { can, joint } = this.hand;
    if (thrown) {
      // Let go while spinning (as whirled, before the throw is toned down):
      // a flip, helped to land standing.
      const spin = can.body.GetAngularVelocity();
      const whirled = Math.abs(spin) > FLIP_MIN_SPIN;
      const v = can.body.GetLinearVelocity();
      const speed = Math.hypot(v.x, v.y) * UNIT;
      const from = this.trail[0];
      const stroke = from ? Math.hypot(this.hand.tx - from.x, this.hand.ty - from.y) * UNIT : 0;
      const power = Math.min(1, speed / THROW_FULL_SPEED) * Math.min(1, stroke / THROW_FULL_STROKE);
      const keep = THROW_KEEP_MIN + (THROW_KEEP_MAX - THROW_KEEP_MIN) * power;
      can.body.SetLinearVelocity(new b.b2Vec2(v.x * keep, v.y * keep));
      can.body.SetAngularVelocity(can.body.GetAngularVelocity() * keep);
      // How the hand was moving just before letting go (px/s).
      // (The cursor's own path, not the hand that lags behind it; the
      // fastest stretch of the last few looks, so a flick that slows just
      // as the button comes up still counts.)
      const f = this.flick;
      let hvx = 0, hvy = 0;
      for (let i = 1; i < f.length; i++) {
        const vy = ((f[i].y - f[i - 1].y) * UNIT) / LIQUID_STEP;
        if (vy < hvy) { hvy = vy; hvx = ((f[i].x - f[i - 1].x) * UNIT) / LIQUID_STEP; }
      }
      const tossed = -hvy > TOSS_FROM;
      if (whirled || tossed) {
        for (const [id, c] of this.cans) if (c === can) { this.flips.set(id, { age: 0, fell: false }); this.tossed.push(id); }
        // Thrown up (or whirled): helped into an arc as a real toss, higher
        // the harder the flick, sideways the way the hand went, and turning
        // at least once on the way so it can land standing.
        const g = Math.max(1000, this.gravity.y);
        const high = whirled && !tossed ? FLIP_TOSS_HEIGHT : Math.min(TOSS_MAX_HEIGHT, FLIP_TOSS_HEIGHT + (-hvy - TOSS_FROM) * 0.25);
        // Never over the top of the screen (it would leave and drop back in
        // from above): at most up to a can's height below the top.
        const room = can.body.GetPosition().y * UNIT - CAN_H;
        const up = Math.sqrt(2 * g * Math.max(60, Math.min(high, room)));
        const side = Math.max(-FLIP_TOSS_SIDE, Math.min(FLIP_TOSS_SIDE, hvx * 0.35));
        can.body.SetLinearVelocity(new b.b2Vec2(side / UNIT, -up / UNIT));
        const air = (2 * up) / g;
        const once = (2 * Math.PI) / air;
        const dir = Math.sign(spin) || Math.sign(hvx) || 1;
        can.body.SetAngularVelocity(Math.abs(spin) > once ? spin : dir * once);
      }
    }
    this.world.DestroyJoint(joint);
    can.body.SetAngularDamping(tuning.freeAngularDamping);
    this.hand = null;
    this.trail = [];
    this.flick = [];
  }

  private remove(id: number) {
    const can = this.cans.get(id);
    if (!can) return;
    this.unweld(can);
    if (this.hand?.can === can) this.letGo();
    this.byBody.delete(b.getPointer(can.body));
    this.world.DestroyBody(can.body);
    this.cans.delete(id);
    this.reported.delete(id);
  }

  private setLedges(list: Extract<ToSim, { type: "ledges" }>["ledges"]) {
    const seen = new Set<number>();
    for (const l of list) {
      seen.add(l.id);
      const old = this.ledges.get(l.id);
      if (old) {
        this.ledgeTops.delete(old.fixture);
        this.world.DestroyBody(old.body);
      }
      const def = new b.b2BodyDef();
      def.position = new b.b2Vec2((l.x1 + l.x2) / 2 / UNIT, (l.y + LEDGE_HALF) / UNIT);
      const body = this.world.CreateBody(def);
      const shape = new b.b2PolygonShape();
      shape.SetAsBox((l.x2 - l.x1) / 2 / UNIT, LEDGE_HALF / UNIT);
      const fixtureDef = new b.b2FixtureDef();
      fixtureDef.shape = shape;
      fixtureDef.friction = 0.7;
      const fixture = b.getPointer(body.CreateFixture(fixtureDef));
      this.ledges.set(l.id, { body, fixture, y: l.y });
      this.ledgeTops.set(fixture, l.y);
    }
    for (const [id, ledge] of this.ledges) {
      if (seen.has(id)) continue;
      this.ledgeTops.delete(ledge.fixture);
      this.world.DestroyBody(ledge.body);
      this.ledges.delete(id);
    }
    for (const can of this.cans.values()) can.body.SetAwake(true);
  }

  /** Advance one tick of the worker. */
  step() {
    this.odd = !this.odd;
    if (this.odd) return;
    if (this.hand) {
      // The hand closes on the cursor a share at a time and never jumps, so
      // a held can is not rammed through a pile.
      const h = this.hand;
      let mx = (h.x - h.tx) * tuning.handFollow * 1.4;
      let my = (h.y - h.ty) * tuning.handFollow * 1.4;
      const reach = (tuning.handReach * 2) / UNIT;
      const far = Math.hypot(mx, my);
      if (far > reach) {
        mx *= reach / far;
        my *= reach / far;
      }
      h.tx += mx;
      h.ty += my;
      h.joint.SetTarget(new b.b2Vec2(h.tx, h.ty));
      this.trail.push({ x: h.tx, y: h.ty });
      // Where the cursor itself was (the hand above lags it): the flick.
      this.flick.push({ x: h.x, y: h.y });
      if (this.flick.length > 6) this.flick.shift();
      if (this.trail.length > THROW_WINDOW) this.trail.shift();
    }
    if (this.drain !== null) this.runDrain(this.drain);
    this.world.Step(LIQUID_STEP, VELOCITY_PASSES, POSITION_PASSES, PARTICLE_PASSES);
    this.hear(this.drag());
    if (this.flips.size) this.assistFlips();
    if (FREEZE_DEPTHS && ++this.ticks % DEPTHS_EVERY === 0) this.settleDepths();
    if (DEEP_POOL) this.runDeep();
    this.steady += LIQUID_STEP;
  }

  /** Freeze the cells of the pool that have become deep, and melt the
   *  frozen ones that have been uncovered (see Depths). */
  private settleDepths() {
    const n = this.liquid.GetParticleCount();
    if (n === 0 && this.depths.frozen === 0) return;
    const xy = new Float32Array(b.HEAPF32.buffer, b.getPointer(this.liquid.GetPositionBuffer()), n * 2);
    const rgba = new Uint8Array(b.HEAPU8.buffer, b.getPointer(this.liquid.GetColorBuffer()), n * 4);
    const d = this.depths;
    const floor = this.bounds.floor;
    // Once the screen is tipped, all of the pool has to move: it is all put
    // back, and none of it is put away again until gravity has held still.
    const dir = Math.atan2(this.gravity.y, this.gravity.x);
    const turned = Math.abs(Math.atan2(Math.sin(dir - this.steadyDir), Math.cos(dir - this.steadyDir)));
    if (turned > TIP_MELT) {
      this.steadyDir = dir;
      this.steady = 0;
    }
    // With the drain open, the whole pool is on its way out.
    const melting = this.steady < STEADY_BEFORE_FREEZE || this.drain !== null;
    if (melting && d.frozen === 0) return;
    d.count(n, xy, UNIT, rgba, floor);
    // Nothing stays frozen over the open drain, so the pool can run out.
    const drain = this.drain === null ? null : {
      from: Math.floor((this.drain - DRAIN_REACH * 1.5) / DEPTH_CELL), to: Math.floor((this.drain + DRAIN_REACH * 1.5) / DEPTH_CELL),
    };
    const { freeze, melt } = melting ? d.thawAll(LF_LIVE_CAP - 800 - n) : d.settle(this.gravity.x, this.gravity.y, drain, LF_LIVE_CAP - 800 - n);
    if (freeze.length === 0 && melt.length === 0) return;
    const half = DEPTH_CELL / 2;
    const centre = (c: number) => ({ x: ((c % d.cols) + 0.5) * DEPTH_CELL, y: floor - (Math.floor(c / d.cols) + 0.5) * DEPTH_CELL });
    if (freeze.length > 0) {
      const box = new b.b2PolygonShape();
      box.SetAsBox(half / UNIT, half / UNIT);
      const at = new b.b2Transform();
      for (const c of freeze) {
        const p = centre(c);
        this.spot.Set(p.x / UNIT, p.y / UNIT);
        at.Set(this.spot, 0);
        d.held[c] = this.liquid.DestroyParticlesInShape(box, at);
      }
      b.destroy(box);
      b.destroy(at);
    }
    if (melt.length > 0) {
      const def = new b.b2ParticleDef();
      def.flags = b.b2_waterParticle | b.b2_tensileParticle;
      for (const c of melt) {
        const p = centre(c);
        const count = d.held[c];
        d.held[c] = 0;
        const side = Math.max(1, Math.ceil(Math.sqrt(count)));
        def.color = new b.b2ParticleColor(d.rgb[c * 3] * 255, d.rgb[c * 3 + 1] * 255, d.rgb[c * 3 + 2] * 255, 255);
        for (let k = 0; k < count; k++) {
          const x = p.x - half + ((k % side) + 0.5) * (DEPTH_CELL / side);
          const y = p.y - half + (Math.floor(k / side) + 0.5) * (DEPTH_CELL / side);
          // Not inside a can: the engine would fling it out of the way.
          if (this.insideCan(x, y)) continue;
          this.spot.Set(x / UNIT, y / UNIT);
          def.position = this.spot;
          this.liquid.CreateParticle(def);
        }
      }
      b.destroy(def);
    }
    this.buildIce();
  }

  /** Run the deep part of the pool: let it flow, take the bottom of a
   *  thick live layer into it, let it out when the screen is tipped too far,
   *  and make its top solid to the particles. */
  private runDeep() {
    const d = this.deep;
    const g = Math.hypot(this.gravity.x, this.gravity.y) || 1;
    const down = this.gravity.y / g;
    if (down < DEEP_TILT) {
      if (!this.deepLetOut) this.letOutDeep();
      return;
    }
    if (this.deepLetOut) {
      if (down < DEEP_BACK) return;
      this.deepLetOut = false;
      if (this.reserve > 0) {
        const each = this.reserve / d.cols;
        for (let i = 0; i < d.cols; i++) d.add(i, each, this.reserveRgb[0], this.reserveRgb[1], this.reserveRgb[2]);
        this.reserve = 0;
      }
    }
    const drain = this.drain === null ? null : {
      from: d.col(this.drain - DRAIN_REACH), to: d.col(this.drain + DRAIN_REACH), rate: DEEP_DRAIN,
    };
    const gone = d.step(LIQUID_STEP, this.gravity.x, this.gravity.y, drain);
    this.taken += gone / LF_PARTICLE_AREA;
    if (gone > 0 && this.drain !== null) {
      for (const [id, can] of this.cans) {
        if (this.reported.has(id)) continue;
        const p = can.body.GetPosition();
        if (Math.abs(p.x * UNIT - this.drain) < DRAIN_SWALLOW && p.y * UNIT > this.bounds.floor - CAN_H) this.drained.add(id);
      }
    }
    if (++this.ticks % DEEP_EVERY === 0) this.absorb();
    this.buildDeepTop();
  }

  /** Where the live layer over a column is thicker than KEEP_LIVE, take its
   *  bottom band into the deep part. Not next to a can, where the liquid
   *  has to stay particles to push and be pushed. */
  private absorb() {
    const n = this.liquid.GetParticleCount();
    if (n === 0) return;
    const d = this.deep;
    const floor = this.bounds.floor;
    const xy = new Float32Array(b.HEAPF32.buffer, b.getPointer(this.liquid.GetPositionBuffer()), n * 2);
    const rgba = new Uint8Array(b.HEAPU8.buffer, b.getPointer(this.liquid.GetColorBuffer()), n * 4);
    const vel = new Float32Array(b.HEAPF32.buffer, b.getPointer(this.liquid.GetVelocityBuffer()), n * 2);
    const over = new Float32Array(d.cols);
    const sums = new Float32Array(d.cols * 3);
    for (let k = 0; k < n; k++) {
      const x = xy[k * 2] * UNIT;
      const y = xy[k * 2 + 1] * UNIT;
      if (x < 0 || x >= this.bounds.width) continue;
      const i = d.col(x);
      const top = floor - d.h[i];
      // A particle that has got inside the deep part (fallen through its
      // top at speed, or risen around) is put back on top of it.
      if (d.h[i] > 1 && y > top + LF_PARTICLE_RADIUS) {
        xy[k * 2 + 1] = (top - LF_PARTICLE_RADIUS) / UNIT;
        if (vel[k * 2 + 1] > 0) vel[k * 2 + 1] = 0;
        continue;
      }
      if (y > top + 4 || y < top - KEEP_LIVE * 3) continue;
      over[i]++;
      sums[i * 3] += rgba[k * 4];
      sums[i * 3 + 1] += rgba[k * 4 + 1];
      sums[i * 3 + 2] += rgba[k * 4 + 2];
    }
    const box = new b.b2PolygonShape();
    box.SetAsBox(DEEP_CELL / 2 / UNIT, ABSORB_BAND / 2 / UNIT);
    const at = new b.b2Transform();
    for (let i = 0; i < d.cols; i++) {
      const layer = (over[i] * LF_PARTICLE_AREA) / DEEP_CELL;
      if (layer < KEEP_LIVE) continue;
      // More at once the thicker the layer has grown, so a fast pour is
      // kept up with.
      const band = Math.min(2, Math.max(1, Math.floor((layer - KEEP_LIVE) / ABSORB_BAND)));
      box.SetAsBox(DEEP_CELL / 2 / UNIT, (ABSORB_BAND * band) / 2 / UNIT);
      const x = (i + 0.5) * DEEP_CELL;
      const y = floor - d.h[i] - (ABSORB_BAND * band) / 2;
      if (this.nearCan(x, y, DEEP_CELL)) continue;
      this.spot.Set(x / UNIT, y / UNIT);
      at.Set(this.spot, 0);
      const took = this.liquid.DestroyParticlesInShape(box, at);
      if (took === 0) continue;
      const c = over[i] * 255;
      // Squeezed particles stand for less than their share: the deep part
      // rises by the band taken and no more, or it would swallow the
      // particles over the band too.
      d.add(i, Math.min(took * LF_PARTICLE_AREA, ABSORB_BAND * band * DEEP_CELL), sums[i * 3] / c, sums[i * 3 + 1] / c, sums[i * 3 + 2] / c);
    }
    b.destroy(box);
    b.destroy(at);
  }

  /** Let the whole deep part out as particles, as many as there is room
   *  for, from its top down; keep the rest to put back later. */
  private letOutDeep() {
    this.deepLetOut = true;
    const d = this.deep;
    if (d.area <= 0) return;
    const s = Math.sqrt(LF_PARTICLE_AREA);
    let room = LF_LIVE_CAP - 600 - this.liquid.GetParticleCount();
    const def = new b.b2ParticleDef();
    def.flags = b.b2_waterParticle | b.b2_tensileParticle;
    const floor = this.bounds.floor;
    let deepest = 0;
    for (let i = 0; i < d.cols; i++) deepest = Math.max(deepest, d.h[i]);
    let kept = 0;
    const kr = [0, 0, 0];
    // Row by row from the top, so what is let out is the part that shows.
    for (let depth = s / 2; depth < deepest; depth += s) {
      for (let x = s / 2; x < this.bounds.width; x += s) {
        const i = d.col(x);
        const h = d.h[i];
        if (depth > h) continue;
        const y = floor - h + depth;
        if (room <= 0) {
          kept += s * s;
          for (let c = 0; c < 3; c++) kr[c] += d.rgb[i * 3 + c] * s * s;
          continue;
        }
        if (this.insideCan(x, y)) continue;
        const u = (d.u[i] + d.u[i + 1]) / 2;
        def.color = new b.b2ParticleColor(d.rgb[i * 3] * 255, d.rgb[i * 3 + 1] * 255, d.rgb[i * 3 + 2] * 255, 255);
        this.spot.Set(x / UNIT, y / UNIT);
        def.position = this.spot;
        def.velocity = new b.b2Vec2(u / UNIT, 0);
        this.liquid.CreateParticle(def);
        room--;
      }
    }
    b.destroy(def);
    if (kept > 0) {
      const all = this.reserve + kept;
      for (let c = 0; c < 3; c++) this.reserveRgb[c] = (this.reserveRgb[c] * this.reserve + kr[c]) / all;
      this.reserve = all;
    }
    d.clear();
    this.buildDeepTop();
  }

  /** Make the deep part solid to the particles: a box for each column,
   *  from the floor to its top. (Not to cans: they sink into it.) */
  private buildDeepTop() {
    for (const box of this.deepBoxes) this.ice.DestroyFixture(box);
    this.deepBoxes = [];
    const d = this.deep;
    const floor = this.bounds.floor;
    const filter = new b.b2Filter();
    filter.categoryBits = ICE_BIT;
    const shape = new b.b2PolygonShape();
    const def = new b.b2FixtureDef();
    def.friction = 0;
    def.filter = filter;
    for (let i = 0; i < d.cols; i++) {
      const h = d.h[i];
      if (h < 1) continue;
      this.spot.Set(((i + 0.5) * DEEP_CELL) / UNIT, (floor - h / 2) / UNIT);
      shape.SetAsBox(DEEP_CELL / 2 / UNIT, h / 2 / UNIT, this.spot, 0);
      def.shape = shape;
      this.deepBoxes.push(this.ice.CreateFixture(def));
    }
    b.destroy(shape);
    b.destroy(def);
    b.destroy(filter);
  }

  /** How much of a can lies under the top of the deep part, 0 to 1. */
  private inDeep(can: CanBody) {
    if (!DEEP_POOL || this.deepLetOut) return 0;
    const p = can.body.GetPosition();
    const a = can.body.GetAngle();
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    let inside = 0;
    for (const [u, v] of ICE_SAMPLES) {
      const lx = u * can.hw;
      const ly = v * can.hh;
      const x = p.x * UNIT + lx * cos - ly * sin;
      const y = p.y * UNIT + lx * sin + ly * cos;
      if (y > this.bounds.floor - this.deep.depthAt(x)) inside++;
    }
    return inside / ICE_SAMPLES.length;
  }

  /** Whether a can comes within `margin` px of a point. */
  private nearCan(x: number, y: number, margin: number) {
    for (const can of this.cans.values()) {
      const p = can.body.GetPosition();
      const reach = Math.max(can.hw, can.hh) + margin;
      if (Math.abs(x - p.x * UNIT) < reach && Math.abs(y - p.y * UNIT) < reach) return true;
    }
    return false;
  }

  /** Draw the deep part as still dots of the same liquid after the `count`
   *  live particles: in rows hung from its top, so they rise and fall with
   *  it, and shifted sideways as its water drifts. Returns the new count. */
  private drawDeep(count: number) {
    const d = this.deep;
    const out = this.fluid;
    const most = Math.floor(out.length / FLUID_STRIDE);
    const s = Math.sqrt(LF_PARTICLE_AREA);
    const floor = this.bounds.floor;
    for (let x0 = s / 2; x0 < this.bounds.width; x0 += s) {
      const i = d.col(x0);
      const depth = d.depthAt(x0);
      if (depth < s / 2) continue;
      const x = x0 + (((d.drift[i] % s) + s) % s) - s / 2;
      const u = (d.u[i] + d.u[i + 1]) / 2;
      for (let y = floor - depth + s / 2; y < floor; y += s) {
        if (count >= most) return count;
        const o = count++ * FLUID_STRIDE;
        out[o] = x;
        out[o + 1] = y;
        out[o + 2] = u;
        out[o + 3] = 0;
        out[o + 4] = d.rgb[i * 3];
        out[o + 5] = d.rgb[i * 3 + 1];
        out[o + 6] = d.rgb[i * 3 + 2];
      }
    }
    return count;
  }

  private insideCan(x: number, y: number) {
    for (const can of this.cans.values()) {
      const p = can.body.GetPosition();
      const dx = x - p.x * UNIT;
      const dy = y - p.y * UNIT;
      const a = can.body.GetAngle();
      const u = dx * Math.cos(a) + dy * Math.sin(a);
      const v = -dx * Math.sin(a) + dy * Math.cos(a);
      if (Math.abs(u) < can.hw + LF_PARTICLE_RADIUS && Math.abs(v) < can.hh + LF_PARTICLE_RADIUS) return true;
    }
    return false;
  }

  /** Make the frozen cells solid to particles: one box for each unbroken
   *  run of them along a row. */
  private buildIce() {
    for (const box of this.iceBoxes) this.ice.DestroyFixture(box);
    this.iceBoxes = [];
    const d = this.depths;
    if (d.frozen === 0) return;
    const filter = new b.b2Filter();
    filter.categoryBits = ICE_BIT;
    for (let cy = 0; cy < d.rows; cy++) {
      for (let cx = 0; cx < d.cols; cx++) {
        if (!d.solid[cy * d.cols + cx]) continue;
        const from = cx;
        while (cx + 1 < d.cols && d.solid[cy * d.cols + cx + 1]) cx++;
        const wide = (cx - from + 1) * DEPTH_CELL;
        const shape = new b.b2PolygonShape();
        this.spot.Set((from * DEPTH_CELL + wide / 2) / UNIT, (this.bounds.floor - (cy + 0.5) * DEPTH_CELL) / UNIT);
        shape.SetAsBox(wide / 2 / UNIT, DEPTH_CELL / 2 / UNIT, this.spot, 0);
        const def = new b.b2FixtureDef();
        def.shape = shape;
        def.friction = 0;
        def.filter = filter;
        this.iceBoxes.push(this.ice.CreateFixture(def));
        b.destroy(shape);
        b.destroy(def);
      }
    }
    b.destroy(filter);
  }

  /** How much of a can lies in the frozen part of the pool, 0 to 1. */
  private iced(can: CanBody) {
    const d = this.depths;
    if (d.frozen === 0) return 0;
    const p = can.body.GetPosition();
    const a = can.body.GetAngle();
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    let inside = 0;
    for (const [u, v] of ICE_SAMPLES) {
      const lx = u * can.hw;
      const ly = v * can.hh;
      const c = d.cellAt(p.x * UNIT + lx * cos - ly * sin, p.y * UNIT + lx * sin + ly * cos, this.bounds.floor);
      if (c >= 0 && d.solid[c]) inside++;
    }
    return inside / ICE_SAMPLES.length;
  }

  /** Write the frozen cells out as still particles after the `count` live
   *  ones, so they are drawn as the same liquid. Returns the new count. */
  private drawDepths(count: number) {
    const d = this.depths;
    const out = this.fluid;
    const most = Math.floor(out.length / FLUID_STRIDE);
    for (let c = 0; c < d.solid.length; c++) {
      if (!d.solid[c]) continue;
      // As many dots as the particles the cell took in, so it is drawn as
      // densely as the live liquid around it (which is packed tighter than
      // its rest spacing at depth) and no edge shows between them.
      const side = Math.max(1, Math.round(Math.sqrt(d.held[c] || ICE_DOTS * ICE_DOTS)));
      if (count + side * side > most) break;
      const gap = DEPTH_CELL / side;
      const left = (c % d.cols) * DEPTH_CELL;
      const top = this.bounds.floor - (Math.floor(c / d.cols) + 1) * DEPTH_CELL;
      for (let k = 0; k < side * side; k++) {
        const o = count++ * FLUID_STRIDE;
        out[o] = left + ((k % side) + 0.5) * gap;
        out[o + 1] = top + (Math.floor(k / side) + 0.5) * gap;
        out[o + 2] = 0;
        out[o + 3] = 0;
        // Colour blended from the nearest cells' colours, so the cells do
        // not show as a patchwork of squares.
        const fx = ((k % side) + 0.5) / side - 0.5;
        const fy = 0.5 - (Math.floor(k / side) + 0.5) / side;
        const cx = c % d.cols;
        const cy = Math.floor(c / d.cols);
        const nx = fx >= 0 ? 1 : -1;
        const ny = fy >= 0 ? 1 : -1;
        const pick = (x: number, y: number) =>
          x >= 0 && y >= 0 && x < d.cols && y < d.rows && d.solid[y * d.cols + x] ? y * d.cols + x : c;
        const corners = [c, pick(cx + nx, cy), pick(cx, cy + ny), pick(cx + nx, cy + ny)];
        const ax = Math.abs(fx);
        const ay = Math.abs(fy);
        const w = [(1 - ax) * (1 - ay), ax * (1 - ay), (1 - ax) * ay, ax * ay];
        for (let ch = 0; ch < 3; ch++)
          out[o + 4 + ch] = w[0] * d.rgb[corners[0] * 3 + ch] + w[1] * d.rgb[corners[1] * 3 + ch] + w[2] * d.rgb[corners[2] * 3 + ch] + w[3] * d.rgb[corners[3] * 3 + ch];
      }
    }
    return count;
  }

  /** Measure what the liquid did this step that can be heard: how hard it
   *  landed, how much of it is moving, how much went down the drain.
   *  `plunge` is what cans entering the liquid add to the first. */
  private hear(plunge: number) {
    const count = Math.min(this.liquid.GetParticleCount(), this.lastSpeed.length);
    let lost = 0;
    let moving = 0;
    if (count > 0) {
      const vel = new Float32Array(b.HEAPF32.buffer, b.getPointer(this.liquid.GetVelocityBuffer()), count * 2);
      // The engine closes the gaps when particles are destroyed, so after
      // that the speeds of a step ago belong to other particles: skip the
      // comparison for one step. (New particles go on the end.)
      const comparable = count >= this.lastCount ? this.lastCount : 0;
      const last = this.lastSpeed;
      for (let k = 0; k < count; k++) {
        const speed = Math.hypot(vel[k * 2], vel[k * 2 + 1]) * UNIT;
        if (k < comparable && last[k] > SPLASH_FROM && speed < last[k]) lost += last[k] - speed;
        moving += Math.min(speed, SLOSH_CAP);
        last[k] = speed;
      }
    }
    this.lastCount = count;
    const hit = lost / 1000 + plunge;
    // Held at its peak and let fall away, so that a landing between two
    // looks by the app is not missed.
    this.splash = Math.max(hit, this.splash * 0.85);
    this.slosh += (moving / 1000 - this.slosh) * 0.25;
    this.draining += (this.taken / LIQUID_STEP - this.draining) * 0.2;
    this.taken = 0;
  }

  /** Liquid drags on a can moving through it. The engine pushes cans and
   *  particles off each other but has no such drag, and without it a can
   *  dropped on the surface bounced on it like a ball. How much of a can is
   *  in the liquid is read off the engine's list of particles touching it. */
  private drag() {
    let plunge = 0;
    const touching = new Map<number, number>();
    const count = this.liquid.GetBodyContactCount();
    if (count > 0) {
      // Each record: particle index, body, fixture, weight, normal (x, y), mass.
      const at = b.getPointer(this.liquid.GetBodyContacts()) >> 2;
      const words = b.HEAP32 as Int32Array;
      for (let k = 0; k < count; k++) {
        const body = words[at + k * CONTACT_WORDS + 1];
        touching.set(body, (touching.get(body) ?? 0) + 1);
      }
    }
    for (const can of this.cans.values()) {
      // In the frozen part of the pool there are no particles to float a
      // can or to slow it, so it is given the lift of the liquid it would
      // be displacing there, and counts as that much in the liquid.
      const iced = Math.max(this.iced(can), this.inDeep(can));
      if (iced > 0) {
        const lift = (iced * 4 * can.hw * can.hh) / (UNIT * UNIT);
        this.spot.Set((-this.gravity.x / UNIT) * lift, (-this.gravity.y / UNIT) * lift);
        can.body.ApplyForceToCenter(this.spot, true);
      }
      const wet = Math.max(iced, Math.min(1, (touching.get(b.getPointer(can.body)) ?? 0) / WET_AT));
      // A can going into the liquid at speed splashes, by how much more of
      // it went under this step and how fast it was going.
      const was = this.wetness.get(can) ?? 0;
      this.wetness.set(can, wet);
      if (wet > was) {
        const v = can.body.GetLinearVelocity();
        const speed = Math.hypot(v.x, v.y) * UNIT;
        if (speed > SPLASH_FROM) plunge += (wet - was) * speed * PLUNGE;
      }
      can.body.SetLinearDamping(LIQUID_DRAG * wet);
      // An opened can takes in liquid while under, and lets it out again
      // when lifted clear.
      if (can.mass < FULL_MASS * 0.95) {
        const was = can.flooded ?? 0;
        const touch = touching.get(b.getPointer(can.body)) ?? 0;
        const now = touch >= FLOOD_FROM ? Math.min(1, was + LIQUID_STEP / FLOOD_TIME) : wet < 0.1 ? Math.max(0, was - LIQUID_STEP / EMPTY_TIME) : was;
        if (Math.abs(now - was) > 1e-6) {
          can.flooded = now;
          if (Math.abs(now - (can.shownFlood ?? 0)) > 0.05 || now === 0 || now === 1) {
            can.shownFlood = now;
            can.fixture.SetDensity(this.density(can));
            can.body.ResetMassData();
          }
        }
      }
      if (this.hand?.can !== can) can.body.SetAngularDamping(tuning.freeAngularDamping + LIQUID_DRAG * 0.6 * wet);
    }
    return plunge;
  }

  /** Liquid that reaches the hole is gone, and so is a can the liquid has
   *  carried over it. Nothing pulls: the liquid runs in by itself to fill
   *  the space the hole keeps emptying. */
  private runDrain(x: number) {
    const hole = new b.b2CircleShape();
    hole.set_m_radius(DRAIN_REACH / UNIT);
    const at = new b.b2Transform();
    at.Set(new b.b2Vec2(x / UNIT, this.bounds.floor / UNIT), 0);
    const taken = this.liquid.DestroyParticlesInShape(hole, at);
    this.taken += taken;
    if (taken === 0) return;
    for (const [id, can] of this.cans) {
      if (this.reported.has(id)) continue;
      const p = can.body.GetPosition();
      if (Math.abs(p.x * UNIT - x) < DRAIN_SWALLOW && p.y * UNIT > this.bounds.floor - CAN_H) this.drained.add(id);
    }
  }

  /** Cans that just landed standing from a flip (see docs, #flip). */
  /** Cans just thrown up (for the whoosh drawn on screen). */
  takeTossed(): number[] {
    const ids = this.tossed;
    this.tossed = [];
    return ids;
  }
  private tossed: number[] = [];
  takeStood(): number[] {
    const ids = this.stood;
    this.stood = [];
    return ids;
  }
  private stood: number[] = [];
  private flick: { x: number; y: number }[] = [];
  /** Cans let go spinning: helped to land upright. */
  private flips = new Map<number, { age: number; fell: boolean }>();

  /** Stacked pairs, joined at the seam between them. */
  private welds: { a: CanBody; b: CanBody; joint: B2 }[] = [];
  private weld(lower: CanBody, upper: CanBody) {
    const def = new b.b2WeldJointDef();
    const seam = lower.body.GetWorldPoint(new b.b2Vec2(0, -lower.hh / UNIT));
    def.Initialize(lower.body, upper.body, seam);
    def.stiffness = 0;
    this.welds.push({ a: lower, b: upper, joint: this.world.CreateJoint(def) });
  }
  /** Undo every stack join a can is part of. */
  private unweld(can: CanBody) {
    this.welds = this.welds.filter((w) => {
      if (w.a !== can && w.b !== can) return true;
      this.world.DestroyJoint(w.joint);
      return false;
    });
  }

  /** Flip assist. While a spun can falls, its spin is eased so that it is
   *  upright (the nearest upright ahead in the way it turns) just as it
   *  reaches the floor; landing within FLIP_STAND of upright, it is set
   *  standing. Otherwise it falls as it would. */
  private assistFlips() {
    const g = this.gravity.y / UNIT;
    for (const [id, f] of this.flips) {
      const can = this.cans.get(id);
      f.age += LIQUID_STEP;
      if (!can || f.age > 4 || this.hand?.can === can) { this.flips.delete(id); continue; }
      const body = can.body;
      const p = body.GetPosition(), v = body.GetLinearVelocity();
      const a = body.GetAngle(), w = body.GetAngularVelocity();
      const reach = Math.abs(Math.cos(a)) * can.hh + Math.abs(Math.sin(a)) * can.hw;
      // What it lands on: the floor, or (stacking) the top of a can standing
      // below it within catching reach - the highest such top.
      let ground = this.bounds.floor;
      let onto: CanBody | null = null;
      for (const other of this.cans.values()) {
        if (other === can || other === this.hand?.can) continue;
        const q = other.body.GetPosition();
        const oa = other.body.GetAngle();
        if (Math.abs(Math.atan2(Math.sin(oa), Math.cos(oa))) > 0.2) continue;
        const top = q.y * UNIT - other.hh;
        if (top < p.y * UNIT || Math.abs(q.x - p.x) * UNIT > STACK_CATCH) continue;
        if (top < ground) { ground = top; onto = other; }
      }
      const gap = (ground - (p.y * UNIT + reach)) / UNIT;
      if (v.y > 0) f.fell = true;
      // Upright is angle 0 (mod 2π): how far is the nearest one either way.
      const tilt = Math.atan2(Math.sin(a), Math.cos(a));
      // Landing: about to touch this step (caught before it bounces off).
      if (f.fell && v.y >= 0 && gap < 0.02 + v.y * LIQUID_STEP * 1.5) {
        if (Math.abs(tilt) < (onto ? STACK_STAND : FLIP_STAND)) {
          // Set squarely on what it landed on (centred on a can below).
          // Squared up only the last few px; off by more, it stays where it landed.
          const ox = onto ? onto.body.GetPosition().x : p.x;
          const x = Math.abs(ox - p.x) * UNIT < 30 ? ox : p.x;
          body.SetTransform(new b.b2Vec2(x, (ground - can.hh) / UNIT), a - tilt);
          body.SetAngularVelocity(0);
          body.SetLinearVelocity(new b.b2Vec2(onto ? 0 : v.x * 0.2, 0));
          if (onto) {
            onto.body.SetLinearVelocity(new b.b2Vec2(0, 0));
            onto.body.SetAngularVelocity(0);
            // Stacked: held to the can below so knocks do not topple the tower
            // (let go again when either is picked up).
            this.weld(onto, can);
          }
          this.stood.push(id);
        }
        this.flips.delete(id);
        continue;
      }
      if (!f.fell || gap <= 0) continue;
      // Time left to the floor: gap = v t + g t² / 2.
      const t = (-v.y + Math.sqrt(v.y * v.y + 2 * g * gap)) / g;
      if (t <= 0.02) continue;
      // Turn still needed to the next upright in the way it spins.
      const dir = Math.sign(w) || 1;
      const base = dir > 0 ? (2 * Math.PI - ((tilt + 2 * Math.PI) % (2 * Math.PI))) % (2 * Math.PI) : -((tilt + 2 * Math.PI) % (2 * Math.PI));
      // Of the uprights ahead (this one, one more turn, two more...), the one
      // that asks the least change of spin.
      let want = base / t;
      for (let k = 1; k < 8; k++) {
        const cand = (base + dir * k * 2 * Math.PI) / t;
        if (Math.abs(cand - w) < Math.abs(want - w)) want = cand;
      }
      // Over a can: drawn sideways to land on its middle.
      if (onto) {
        const dx = onto.body.GetPosition().x - p.x;
        // (A nudge, not a tow: only the last bit of the way.)
        body.SetLinearVelocity(new b.b2Vec2(v.x + (dx / t - v.x) * STACK_PULL, v.y));
      }
      // Gently at first, firmly as the floor nears.
      const k = Math.min(1, FLIP_ASSIST + LIQUID_STEP / t);
      body.SetAngularVelocity(w + (want - w) * k);
    }
  }

  takeDrained(): number[] {
    if (this.drained.size === 0) return [];
    const ids = [...this.drained].filter((id) => this.cans.has(id));
    this.drained.clear();
    for (const id of ids) this.reported.add(id);
    return ids;
  }

  /** Drop cans that left the play area; returns their ids. */
  cullEscaped(): number[] {
    const gone: number[] = [];
    for (const [id, can] of this.cans) {
      const p = can.body.GetPosition();
      const x = p.x * UNIT;
      const y = p.y * UNIT;
      if (x < -ESCAPE_MARGIN || x > this.bounds.width + ESCAPE_MARGIN || y > this.bounds.floor + ESCAPE_MARGIN) gone.push(id);
    }
    for (const id of gone) this.remove(id);
    return gone;
  }

  /** Write every can's pose and every particle to the buffers the app
   *  draws from. */
  publish() {
    let i = 0;
    for (const [id, can] of this.cans) {
      const p = can.body.GetPosition();
      const v = can.body.GetLinearVelocity();
      const o = i++ * STRIDE;
      this.state[o + S_ID] = id;
      this.state[o + S_X] = p.x * UNIT;
      this.state[o + S_Y] = p.y * UNIT;
      this.state[o + S_ANGLE] = can.body.GetAngle();
      this.state[o + S_VX] = v.x * UNIT;
      this.state[o + S_VY] = v.y * UNIT;
    }
    // Liquid that has got out of the play area (thrown over the top of a
    // wall, say) would fall for ever; it is let go.
    {
      const n = this.liquid.GetParticleCount();
      if (n > 0) {
        const xy = new Float32Array(b.HEAPF32.buffer, b.getPointer(this.liquid.GetPositionBuffer()), n * 2);
        const maxX = (this.bounds.width + ESCAPE_MARGIN) / UNIT;
        const maxY = (this.bounds.floor + ESCAPE_MARGIN) / UNIT;
        for (let k = n - 1; k >= 0; k--) {
          const x = xy[k * 2];
          const y = xy[k * 2 + 1];
          if (x < -ESCAPE_MARGIN / UNIT || x > maxX || y > maxY || y < -60) this.liquid.DestroyParticle(k);
        }
      }
    }
    const count = Math.min(this.liquid.GetParticleCount(), Math.floor(this.fluid.length / FLUID_STRIDE));
    let fastest = 0;
    let surface = Infinity;
    if (count > 0) {
      const xy = new Float32Array(b.HEAPF32.buffer, b.getPointer(this.liquid.GetPositionBuffer()), count * 2);
      const vel = new Float32Array(b.HEAPF32.buffer, b.getPointer(this.liquid.GetVelocityBuffer()), count * 2);
      const rgba = new Uint8Array(b.HEAPU8.buffer, b.getPointer(this.liquid.GetColorBuffer()), count * 4);
      const out = this.fluid;
      for (let k = 0; k < count; k++) {
        const o = k * FLUID_STRIDE;
        const x = xy[k * 2] * UNIT;
        const y = xy[k * 2 + 1] * UNIT;
        const vx = vel[k * 2] * UNIT;
        const vy = vel[k * 2 + 1] * UNIT;
        out[o] = x;
        out[o + 1] = y;
        out[o + 2] = vx;
        out[o + 3] = vy;
        out[o + 4] = rgba[k * 4] / 255;
        out[o + 5] = rgba[k * 4 + 1] / 255;
        out[o + 6] = rgba[k * 4 + 2] / 255;
        const speed = Math.abs(vx) + Math.abs(vy);
        if (speed > fastest) fastest = speed;
        if (this.drain !== null && Math.abs(x - this.drain) < 60 && y < surface) surface = y;
      }
    }
    this.info[F_COUNT] = this.depths.frozen > 0 ? this.drawDepths(count) : DEEP_POOL ? this.drawDeep(count) : count;
    this.info[F_BASE] = 0;
    this.info[F_RGB] = this.info[F_RGB + 1] = this.info[F_RGB + 2] = 1;
    this.info[F_LOAD] = this.load;
    this.info[F_FUNNEL] = surface < this.bounds.floor - 1 ? surface : -1;
    this.info[F_SPLASH] = this.splash;
    this.info[F_SLOSH] = this.slosh;
    this.info[F_DRAINING] = this.draining;
    this.still = count === 0 || fastest < REST_SPEED ? this.still + LIQUID_STEP : 0;
    this.meta[M_COUNT] = i;
    this.meta[M_FRAME]++;
  }

  /** Copies of what `publish` wrote, for when memory cannot be shared. */
  snapshot(): Extract<FromSim, { type: "frame" }> {
    const count = this.meta[M_COUNT];
    return {
      type: "frame", count, cans: this.state.slice(0, count * STRIDE),
      fluid: this.fluid.slice(0, this.info[F_COUNT] * FLUID_STRIDE), fluidInfo: this.info.slice(),
    };
  }

  /** True when nothing is held and every can and all the liquid has come
   *  to rest. */
  get idle() {
    if (this.hand || this.drain !== null) return false;
    if (this.still < REST_FOR) return false;
    for (const can of this.cans.values()) if (can.body.IsAwake()) return false;
    return true;
  }
}
