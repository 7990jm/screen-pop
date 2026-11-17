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
import { FLUID_STRIDE, F_BASE, F_COUNT, F_FUNNEL, F_LOAD, F_RGB } from "./Fluid";
import {
  CAN_H, CAN_W, CRUSHED_HEIGHT, MAX_CANS, M_COUNT, M_FRAME, STRIDE, SWOLLEN_WIDTH, S_ANGLE, S_ID, S_VX, S_VY, S_X, S_Y, UNIT,
  type Bounds, type FromSim, type ToSim,
} from "./protocol";
import { STEP, tuning } from "./Sim";

/** Radius of a liquid particle, px. Smaller looks finer and costs more:
 *  measured at this screen size, about 5,700 particles of radius 5 take
 *  4.4 ms a step and 11,500 of radius 3.5 take 10.7 ms. */
export const LF_PARTICLE_RADIUS = 4;
/** Liquid (px²) one particle stands for: they sit about 1.5 radii apart. */
export const LF_PARTICLE_AREA = (LF_PARTICLE_RADIUS * 1.5) ** 2;
/** The engine is stepped at half the rate the worker ticks, with this many
 *  passes over the cans' velocities and positions and over the particles. */
const LIQUID_STEP = 2 * STEP;
const VELOCITY_PASSES = 8;
const POSITION_PASSES = 3;
const PARTICLE_PASSES = 4;
const ESCAPE_MARGIN = 400;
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
/** Drag (per second) on a can fully in the liquid, the number of particles
 *  touching it that counts as fully in, and the size of one of the engine's
 *  particle-body contact records in 4-byte words. */
const LIQUID_DRAG = 7;
const WET_AT = 14;
const CONTACT_WORDS = 7;
const REST_SPEED = 6;
const REST_FOR = 1;

type Init = Extract<ToSim, { type: "init" }>;
// The typings shipped with the package cover thousands of members; the
// handful used here are spelled out by use instead.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type B2 = any;
type CanBody = { body: B2; fixture: B2; crush: number; swell: number; mass: number; hw: number; hh: number };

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

  /** Call only after `LfSim.ready()` has resolved. */
  constructor(init: Init) {
    this.meta = new Int32Array(init.meta);
    this.state = new Float32Array(init.state);
    this.fluid = new Float32Array(init.fluid);
    this.info = new Float32Array(init.fluidInfo);
    this.palette = init.palette;
    this.bounds = init.bounds;
    this.gravity = { x: 0, y: init.gravity };
    this.world = new b.b2World(new b.b2Vec2(0, init.gravity / UNIT));
    this.ground = this.world.CreateBody(new b.b2BodyDef());
    const def = new b.b2ParticleSystemDef();
    def.radius = LF_PARTICLE_RADIUS / UNIT;
    // As dense as the cans are reckoned against: a full can just floats.
    def.density = 1;
    // Half the engine's usual surface tension: at full strength the liquid
    // held together in lumps, like jelly, where a can pushed through it.
    def.surfaceTensionPressureStrength = 0.1;
    def.surfaceTensionNormalStrength = 0.1;
    def.maxCount = Math.floor(this.fluid.length / FLUID_STRIDE);
    this.liquid = this.world.CreateParticleSystem(def);
    // At the limit the oldest liquid makes way for new.
    this.liquid.SetDestructionByAge(true);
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
    return (can.mass * CAN_DENSITY) / ((4 * can.hw * can.hh) / (UNIT * UNIT));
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
    can.fixture = can.body.CreateFixture(def);
  }

  /** Apply one message from the main thread. */
  handle(m: Exclude<ToSim, Init>) {
    this.still = 0;
    switch (m.type) {
      case "bounds":
        this.bounds = m.bounds;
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
      const v = can.body.GetLinearVelocity();
      const speed = Math.hypot(v.x, v.y) * UNIT;
      const from = this.trail[0];
      const stroke = from ? Math.hypot(this.hand.tx - from.x, this.hand.ty - from.y) * UNIT : 0;
      const power = Math.min(1, speed / THROW_FULL_SPEED) * Math.min(1, stroke / THROW_FULL_STROKE);
      const keep = THROW_KEEP_MIN + (THROW_KEEP_MAX - THROW_KEEP_MIN) * power;
      can.body.SetLinearVelocity(new b.b2Vec2(v.x * keep, v.y * keep));
      can.body.SetAngularVelocity(can.body.GetAngularVelocity() * keep);
    }
    this.world.DestroyJoint(joint);
    can.body.SetAngularDamping(tuning.freeAngularDamping);
    this.hand = null;
    this.trail = [];
  }

  private remove(id: number) {
    const can = this.cans.get(id);
    if (!can) return;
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
      if (this.trail.length > THROW_WINDOW) this.trail.shift();
    }
    if (this.drain !== null) this.runDrain(this.drain);
    this.world.Step(LIQUID_STEP, VELOCITY_PASSES, POSITION_PASSES, PARTICLE_PASSES);
    this.drag();
  }

  /** Liquid drags on a can moving through it. The engine pushes cans and
   *  particles off each other but has no such drag, and without it a can
   *  dropped on the surface bounced on it like a ball. How much of a can is
   *  in the liquid is read off the engine's list of particles touching it. */
  private drag() {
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
      const wet = Math.min(1, (touching.get(b.getPointer(can.body)) ?? 0) / WET_AT);
      can.body.SetLinearDamping(LIQUID_DRAG * wet);
      if (this.hand?.can !== can) can.body.SetAngularDamping(tuning.freeAngularDamping + LIQUID_DRAG * 0.6 * wet);
    }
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
    if (taken === 0) return;
    for (const [id, can] of this.cans) {
      if (this.reported.has(id)) continue;
      const p = can.body.GetPosition();
      if (Math.abs(p.x * UNIT - x) < DRAIN_SWALLOW && p.y * UNIT > this.bounds.floor - CAN_H) this.drained.add(id);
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
    this.info[F_COUNT] = count;
    this.info[F_BASE] = 0;
    this.info[F_RGB] = this.info[F_RGB + 1] = this.info[F_RGB + 2] = 1;
    this.info[F_LOAD] = this.load;
    this.info[F_FUNNEL] = surface < this.bounds.floor - 1 ? surface : -1;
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
