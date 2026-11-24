// The simulation itself, free of timers and worker plumbing so tests can
// step it directly.
import * as RAPIER from "@dimforge/rapier2d-compat";
import { Fluid, type Box, type Sample } from "./Fluid";
import {
  CAN_CORNER, CAN_H, CAN_W, CRUSHED_HEIGHT, FLOAT_MASS, MAX_CANS, SWOLLEN_WIDTH, M_COUNT, M_FRAME, STRIDE, S_ANGLE, S_ID, S_VX, S_VY, S_X, S_Y, UNIT,
  type Bounds, type FromSim, type ToSim,
} from "./protocol";

export const STEP = 1 / 120;

// A held can is pinned by the grabbed point to an invisible "hand" body that
// follows the cursor, so it hangs and swings from wherever it was picked up.
// (An explicit spring force here went unstable: the lever arm makes the can
// much lighter at the grab point than its mass suggests.)
export const tuning = {
  /** Share of the remaining distance the hand closes each step. Below 1 so
   *  cursor updates arriving slower than the physics rate still give the can
   *  a continuous velocity to be thrown with. */
  handFollow: 0.45,
  /** Furthest the hand may move in one step, px. A hand that could jump
   *  any distance would ram the held can straight through a pile. */
  handReach: 42,
  /** Rotational drag while held, so a hanging can settles instead of
   *  swinging forever. */
  heldAngularDamping: 6,
  freeAngularDamping: 0.4,
};
/** How far outside the play area a can may get before it is dropped. There
 *  is no limit upward: a can thrown off the top of the screen comes back. */
const ESCAPE_MARGIN = 400;
/** Spin (rad/s) given to a can as it is picked up. */
const GRAB_NUDGE = 0.9;
/** No can may move faster than this (px/s); beyond it contacts are missed
 *  and cans end up wedged inside each other. */
const MAX_CAN_SPEED = 6500;
/** Share of its speed a can keeps when let go: THROW_KEEP_MIN when barely
 *  moving, rising to THROW_KEEP_MAX at THROW_FULL_SPEED (px/s) and above. */
const THROW_KEEP_MIN = 0.15;
const THROW_KEEP_MAX = 0.9;
const THROW_FULL_SPEED = 5000;
/** How far (px) the hand must have travelled in the last THROW_WINDOW
 *  steps for the throw to count as a full swing. */
const THROW_FULL_STROKE = 500;
const THROW_WINDOW = 30;
/** Solver passes per step. The default (4) lets cans in a pile sink into
 *  one another under load. */
const SOLVER_PASSES = 12;
/** How strongly liquid slows a can floating at its natural depth, per
 *  second. High enough that a can dropped into a pool settles in a bob or
 *  two instead of bouncing. */
const LIQUID_DRAG = 9;
/** How quickly the liquid motion felt by a can follows the sampled one, per
 *  second. The raw sample jumps as particles cross the band's edge. */
const FLOW_FOLLOW = 20;
/** Share of the liquid's turning that a can in it picks up. The sampled
 *  turning is noisy; taking all of it makes a floating can twitch. */
const SPIN_FOLLOW = 0.5;
/** Mass (kg) up to which liquid splashing against a can that is not afloat
 *  (a stream hitting a can on the dry floor) grips it fully; heavier cans
 *  are gripped less, by the square root of how much heavier. */
const SPLASH_MASS = 0.08;
/** Where on a can the liquid's lift is applied, as fractions of its half
 *  width and half height: two columns of five down its length. */
const FLOAT_SAMPLES: [number, number][] = [];
for (const fx of [-0.5, 0.5]) for (const fy of [-0.8, -0.4, 0, 0.4, 0.8]) FLOAT_SAMPLES.push([fx, fy]);
const sampleWet = new Float32Array(FLOAT_SAMPLES.length);
/** The most lift a can gets, as a multiple of its own weight. An empty can
 *  weighs a twenty-eighth of the liquid it could displace; uncapped, the
 *  first step under water would fire it into the air. */
const MAX_LIFT = 2.2;
/** No can floats with less than this share of itself under water. A truly
 *  empty can would ride a few pixels deep, less than the liquid's surface
 *  can be measured to, and would jitter on it. */
const MIN_FLOAT_DEPTH = 0.2;
/** How quickly the liquid level felt by a can follows the measured one,
 *  per second; the raw measurement steps as particles move. */
const LEVEL_FOLLOW = 10;
/** How far (px) an open drain reaches for floating cans, how hard it draws
 *  them in (units/s²) and how fast it sets them spinning (rad/s²). */
const DRAIN_DRAW = 420;
const DRAIN_DRAW_ACCEL = 9;
const DRAIN_SPIN = 14;
/** The top of the screen is closed off once the downward share of gravity
 *  falls below this (the screen tipped more than about 60°). */
const CEILING_FROM = 0.5;
/** A floating can this close (px) to the open hole is swallowed. */
const DRAIN_SWALLOW = 70;
/** Half-thickness of a window ledge's collider, in pixels. */
const LEDGE_HALF = 5;
/** A ledge that jumps further than this was not dragged there (the window
 *  was resized or restored), so it is moved without sweeping cans along. */
const LEDGE_TELEPORT = 300;

type LedgeBody = { body: RAPIER.RigidBody; width: number; x: number; y: number };
/** How far (px) below a ledge's top a can's lowest point may be and still
 *  count as standing on it. */
const LEDGE_TOLERANCE = 12;

type Init = Extract<ToSim, { type: "init" }>;

export class Sim {
  static ready = () => RAPIER.init();

  private readonly world: RAPIER.World;
  private readonly meta: Int32Array;
  private readonly state: Float32Array;
  private readonly bodies = new Map<number, RAPIER.RigidBody>();
  private bounds: Bounds;
  private walls: RAPIER.Collider[] = [];
  private ceiling: RAPIER.Collider | null = null;
  private readonly shapes = new Map<number, {
    crush: number; swell: number; mass: number; level?: number;
    /** The liquid's motion around the can, smoothed (see FLOW_FOLLOW). */
    flow?: { ux: number; uy: number; omega: number };
  }>();
  private readonly ledges = new Map<number, LedgeBody>();
  /** Ledges by collider handle, for the one-way test below. */
  private readonly ledgeTops = new Map<number, LedgeBody>();
  /** By body handle: where each can's lowest point (px) was a step ago, so
   *  that a fast faller which has already sunk in a little still lands. */
  private readonly lowest = new Map<number, number>();
  private readonly events = new RAPIER.EventQueue(false);
  /** A window's top edge holds up what lands on it and nothing else: a can
   *  arriving from below or from the side passes in front of the window, as
   *  it visibly would. A solid ledge wedged cans against it. */
  private readonly hooks: RAPIER.PhysicsHooks = {
    filterContactPair: (c1, c2, b1, b2) => {
      const first = this.ledgeTops.get(c1);
      const ledge = first ?? this.ledgeTops.get(c2);
      if (!ledge) return RAPIER.SolverFlags.COMPUTE_IMPULSE;
      // The world cannot be queried from inside a step, so this reads what
      // `couple` noted down just before it.
      const lowest = this.lowest.get(first ? b2 : b1);
      if (lowest === undefined) return RAPIER.SolverFlags.COMPUTE_IMPULSE;
      return lowest <= ledge.y - LEDGE_HALF + LEDGE_TOLERANCE ? RAPIER.SolverFlags.COMPUTE_IMPULSE : null;
    },
    filterIntersectionPair: () => true,
  };
  private readonly fluid: Fluid;
  private gravity: { x: number; y: number };
  /** Share of real time the simulation is using; set by whoever drives it. */
  load = 0;
  private odd = false;
  private drained = new Set<number>();
  /** Already reported as drained, so each can is reported once. */
  private reported = new Set<number>();
  private trail: { x: number; y: number }[] = [];
  private trailAt = 0;
  private hand: { can: RAPIER.RigidBody; grip: RAPIER.RigidBody; joint: RAPIER.ImpulseJoint; x: number; y: number } | null = null;

  /** Call only after `Sim.ready()` has resolved. */
  constructor(init: Init) {
    this.meta = new Int32Array(init.meta);
    this.state = new Float32Array(init.state);
    this.bounds = init.bounds;
    this.world = new RAPIER.World({ x: 0, y: init.gravity / UNIT });
    this.world.timestep = STEP;
    this.world.numSolverIterations = SOLVER_PASSES;
    this.gravity = { x: 0, y: init.gravity };
    this.fluid = new Fluid(init.particles, new Float32Array(init.fluid), new Float32Array(init.fluidInfo), init.palette);
    this.fluid.resize(init.bounds.width, init.bounds.floor);
    this.buildWalls();
  }

  private buildWalls() {
    for (const wall of this.walls) this.world.removeCollider(wall, true);
    const w = this.bounds.width / UNIT;
    const floor = this.bounds.floor / UNIT;
    const thick = 2;
    const tall = 200;
    const box = (hx: number, hy: number, x: number, y: number) =>
      this.world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy).setTranslation(x, y).setFriction(0.7));
    this.walls = [
      box(w / 2 + thick * 2, thick, w / 2, floor + thick),
      box(thick, tall, -thick, floor - tall),
      box(thick, tall, w + thick, floor - tall),
    ];
    // A lid over the top of the screen, used only while the screen is
    // tipped far enough that things would otherwise fall out of the top.
    this.ceiling = box(w / 2 + thick * 2, thick, w / 2, -thick);
    this.walls.push(this.ceiling);
    this.setCeiling();
  }

  private setCeiling() {
    const g = Math.hypot(this.gravity.x, this.gravity.y) || 1;
    this.ceiling?.setEnabled(this.gravity.y / g < CEILING_FROM);
  }

  /** Apply one message from the main thread. */
  handle(m: Exclude<ToSim, Init>) {
    switch (m.type) {
      case "bounds":
        this.bounds = m.bounds;
        this.fluid.resize(m.bounds.width, m.bounds.floor);
        this.buildWalls();
        for (const body of this.bodies.values()) body.wakeUp();
        break;
      case "spawn": {
        if (this.bodies.size >= MAX_CANS) break;
        const body = this.world.createRigidBody(
          RAPIER.RigidBodyDesc.dynamic()
            .setTranslation(m.x / UNIT, m.y / UNIT)
            .setRotation(m.angle)
            .setLinvel(m.vx / UNIT, m.vy / UNIT)
            .setAngvel(m.spin)
            .setAngularDamping(tuning.freeAngularDamping)
            .setCcdEnabled(true),
        );
        this.world.createCollider(canShape(0, 0).setMass(m.mass), body);
        this.bodies.set(m.id, body);
        this.shapes.set(m.id, { crush: 0, swell: 0, mass: m.mass });
        break;
      }
      case "grab": {
        const can = this.bodies.get(m.id);
        if (!can) break;
        this.letGo();
        const local = { x: m.localX / UNIT, y: m.localY / UNIT };
        const p = can.translation();
        const a = can.rotation();
        // Start the hand exactly on the grabbed point so nothing snaps.
        const grip = this.world.createRigidBody(
          RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(
            p.x + Math.cos(a) * local.x - Math.sin(a) * local.y,
            p.y + Math.sin(a) * local.x + Math.cos(a) * local.y,
          ),
        );
        const joint = this.world.createImpulseJoint(RAPIER.JointData.revolute({ x: 0, y: 0 }, local), grip, can, true);
        can.setAngularDamping(tuning.heldAngularDamping);
        // A can held exactly below its balance point would stand on the hand
        // like a broom on a palm; a small turn makes it swing down instead.
        can.setAngvel(can.angvel() + (Math.random() < 0.5 ? -1 : 1) * GRAB_NUDGE, true);
        this.hand = { can, grip, joint, x: m.x / UNIT, y: m.y / UNIT };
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
        const body = this.bodies.get(m.id);
        if (!body) break;
        const v = body.linvel();
        body.setLinvel({ x: v.x + m.vx / UNIT, y: v.y + m.vy / UNIT }, true);
        body.setAngvel(body.angvel() + m.spin, true);
        break;
      }
      case "jolt":
        for (const body of this.bodies.values()) {
          const v = body.linvel();
          body.setLinvel({ x: v.x, y: v.y - (m.speed / UNIT) * (0.5 + Math.random() * 0.5) }, true);
        }
        this.fluid.jolt(m.speed * 0.6);
        break;
      case "mass":
        this.bodies.get(m.id)?.collider(0).setMass(m.mass);
        if (this.shapes.has(m.id)) this.shapes.get(m.id)!.mass = m.mass;
        break;
      case "shove":
        for (const body of this.bodies.values()) {
          const v = body.linvel();
          body.setLinvel({ x: v.x + m.vx / UNIT, y: v.y }, true);
        }
        this.fluid.shove(m.vx);
        break;
      case "drops":
        this.fluid.emit(m.data);
        break;
      case "dry":
        this.fluid.remove(m.share);
        break;
      case "plug":
        this.fluid.drain = m.open ? m.x : null;
        this.fluid.wake();
        break;
      case "ledges":
        this.setLedges(m.ledges);
        break;
      case "levels":
        this.fluid.external = { depths: m.depths, column: m.column };
        // Cans resting in liquid that has moved need to notice.
        for (const body of this.bodies.values()) body.wakeUp();
        break;
      case "shape": {
        const body = this.bodies.get(m.id);
        const shape = this.shapes.get(m.id);
        if (!body || !shape) break;
        shape.crush = m.crush;
        shape.swell = m.swell;
        this.world.removeCollider(body.collider(0), true);
        this.world.createCollider(canShape(m.crush, m.swell).setMass(shape.mass), body);
        break;
      }
      case "gravity":
        this.gravity = { x: m.x, y: m.y };
        this.fluid.wake();
        this.world.gravity = { x: m.x / UNIT, y: m.y / UNIT };
        this.setCeiling();
        for (const body of this.bodies.values()) body.wakeUp();
        break;
      case "remove":
        this.remove(m.id);
        break;
      case "clear":
        for (const id of [...this.bodies.keys()]) this.remove(id);
        this.fluid.clear();
        break;
    }
  }

  private letGo(thrown = false) {
    if (!this.hand) return;
    const { can, grip, joint } = this.hand;
    if (thrown) {
      // A cursor crosses the screen far faster than a hand moves a real
      // can, so the speed at release is scaled down. How much is kept
      // depends on both how fast the hand was going and how long the stroke
      // was: a short flick barely tosses the can, a long swing hurls it.
      const v = can.linvel();
      const speed = Math.hypot(v.x, v.y) * UNIT;
      const p = grip.translation();
      const from = this.trail[this.trailAt % this.trail.length] ?? p;
      const stroke = Math.hypot(p.x - from.x, p.y - from.y) * UNIT;
      const power = Math.min(1, speed / THROW_FULL_SPEED) * Math.min(1, stroke / THROW_FULL_STROKE);
      const keep = THROW_KEEP_MIN + (THROW_KEEP_MAX - THROW_KEEP_MIN) * power;
      can.setLinvel({ x: v.x * keep, y: v.y * keep }, true);
      can.setAngvel(can.angvel() * keep, true);
    }
    this.trail.length = 0;
    this.trailAt = 0;
    this.world.removeImpulseJoint(joint, true);
    this.world.removeRigidBody(grip);
    can.setAngularDamping(tuning.freeAngularDamping);
    this.hand = null;
  }

  private remove(id: number) {
    const body = this.bodies.get(id);
    if (!body) return;
    if (this.hand?.can === body) this.letGo();
    this.lowest.delete(body.handle);
    this.world.removeRigidBody(body);
    this.bodies.delete(id);
    this.shapes.delete(id);
    this.reported.delete(id);
  }

  private moveHand() {
    if (!this.hand) return;
    const { grip, x, y } = this.hand;
    const p = grip.translation();
    let mx = (x - p.x) * tuning.handFollow;
    let my = (y - p.y) * tuning.handFollow;
    const reach = tuning.handReach / UNIT;
    const far = Math.hypot(mx, my);
    if (far > reach) {
      mx *= reach / far;
      my *= reach / far;
    }
    grip.setNextKinematicTranslation({ x: p.x + mx, y: p.y + my });
    // Where the hand was over the last THROW_WINDOW steps, oldest at trailAt.
    if (this.trail.length < THROW_WINDOW) this.trail.push({ x: p.x, y: p.y });
    else this.trail[this.trailAt++ % THROW_WINDOW] = { x: p.x, y: p.y };
  }

  /** Make the window ledges match this list, carrying along anything
   *  resting on a ledge that was dragged. */
  private setLedges(list: Extract<ToSim, { type: "ledges" }>["ledges"]) {
    const seen = new Set<number>();
    for (const l of list) {
      seen.add(l.id);
      const width = l.x2 - l.x1;
      const x = (l.x1 + l.x2) / 2;
      const y = l.y + LEDGE_HALF;
      let ledge = this.ledges.get(l.id);
      if (ledge && Math.abs(ledge.width - width) > 0.5) {
        this.ledgeTops.delete(ledge.body.collider(0).handle);
        this.world.removeRigidBody(ledge.body);
        ledge = undefined;
      }
      if (!ledge) {
        const body = this.world.createRigidBody(
          RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(x / UNIT, y / UNIT),
        );
        const collider = this.world.createCollider(
          RAPIER.ColliderDesc.cuboid(width / 2 / UNIT, LEDGE_HALF / UNIT)
            .setFriction(0.8)
            .setActiveHooks(RAPIER.ActiveHooks.FILTER_CONTACT_PAIRS),
          body,
        );
        ledge = { body, width, x, y };
        this.ledges.set(l.id, ledge);
        this.ledgeTops.set(collider.handle, ledge);
      } else if (ledge.x !== x || ledge.y !== y) {
        const to = { x: x / UNIT, y: y / UNIT };
        if (Math.hypot(x - ledge.x, y - ledge.y) > LEDGE_TELEPORT) ledge.body.setTranslation(to, true);
        else ledge.body.setNextKinematicTranslation(to);
        ledge.x = x;
        ledge.y = y;
      }
    }
    let removed = false;
    for (const [id, ledge] of this.ledges) {
      if (seen.has(id)) continue;
      this.ledgeTops.delete(ledge.body.collider(0).handle);
      this.world.removeRigidBody(ledge.body);
      this.ledges.delete(id);
      removed = true;
    }
    // Whatever stood on a ledge that vanished has to start falling.
    if (removed) for (const body of this.bodies.values()) body.wakeUp();
    this.fluid.ledges = list;
    this.fluid.wake();
  }

  /** Float cans in the liquid, and tell the liquid where the cans are. */
  private couple() {
    const boxes: Box[] = [];
    for (const [id, body] of this.bodies) {
      const p = body.translation();
      const a = body.rotation();
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      const shape = this.shapes.get(id);
      const { hw, hh } = canSize(shape?.crush ?? 0, shape?.swell ?? 0);
      const x = p.x * UNIT;
      const y = p.y * UNIT;
      const box = { x, y, cos, sin, hw, hh };
      boxes.push(box);
      this.lowest.set(body.handle, y - Math.max(0, body.linvel().y) * UNIT * STEP + Math.abs(cos) * hh + Math.abs(sin) * hw);
      if (body.isSleeping()) continue;
      const speed = Math.hypot(body.linvel().x, body.linvel().y) * UNIT;
      if (speed > MAX_CAN_SPEED) {
        const v = body.linvel();
        body.setLinvel({ x: (v.x * MAX_CAN_SPEED) / speed, y: (v.y * MAX_CAN_SPEED) / speed }, false);
      }

      body.resetForces(false);
      body.resetTorques(false);
      const mass = shape?.mass ?? body.mass();
      // Share of the can's floating depth it is under (0 when not afloat).
      const afloat = this.float(id, body, box, mass);
      // How hard the liquid moving past grips the can. A can afloat is
      // gripped by the pool it floats in; any can, afloat or not, is also
      // gripped by liquid filling the band around it, so a stream poured
      // onto a can standing on the dry floor pushes it too.
      const around = this.fluid.sampleAround(id, box);
      const touch = Math.max(afloat, around.wet * Math.min(1, Math.sqrt(SPLASH_MASS / mass)));
      const flow = this.feel(shape, around);
      if (touch <= 0) continue;
      // Relax the can's motion toward the liquid's: v → u + (v − u)·e^(−k·Δt).
      // The exact solution of linear drag, so it never overshoots whatever
      // the grip or the age of the sample.
      const slow = Math.exp(-LIQUID_DRAG * touch * STEP);
      const v = body.linvel();
      const ux = flow.ux / UNIT;
      const uy = flow.uy / UNIT;
      body.setLinvel({ x: ux + (v.x - ux) * slow, y: uy + (v.y - uy) * slow }, false);
      const spin = flow.omega * SPIN_FOLLOW;
      body.setAngvel(spin + (body.angvel() - spin) * slow, false);
      // A can moving through resting liquid stirs it.
      if (Math.hypot(v.x, v.y) * UNIT > 30) this.fluid.wake();
    }
    this.fluid.boxes = boxes;
  }

  /** The liquid's motion around a can, smoothed over time (FLOW_FOLLOW). */
  private feel(shape: { flow?: { ux: number; uy: number; omega: number } } | undefined, around: Sample) {
    if (!shape) return around;
    const f = (shape.flow ??= { ux: around.ux, uy: around.uy, omega: around.omega });
    const follow = 1 - Math.exp(-FLOW_FOLLOW * STEP);
    f.ux += (around.ux - f.ux) * follow;
    f.uy += (around.uy - f.uy) * follow;
    f.omega += (around.omega - f.omega) * follow;
    return f;
  }

  /** Lift a can by the liquid it sits in, measured from the surface level
   *  beside it, and let an open drain draw it in. Returns how far afloat it
   *  is, as a share of the depth it floats at (0 when not in liquid). */
  private float(id: number, body: RAPIER.RigidBody, box: Box, mass: number) {
    const { x, y, cos, sin, hw, hh } = box;
    const shape = this.shapes.get(id);
    const half = Math.abs(cos) * hh + Math.abs(sin) * hw;
    // The can pushes liquid out of its own footprint, so the level is read
    // just to either side of it.
    const reach = Math.abs(cos) * hw + Math.abs(sin) * hh + 28;
    const measured = (this.fluid.surface(x - reach) + this.fluid.surface(x + reach)) / 2;
    const level = shape?.level === undefined ? measured : shape.level + (measured - shape.level) * Math.min(1, LEVEL_FOLLOW * STEP);
    if (shape) shape.level = level;
    const depth = y + half - level;
    if (depth <= 0) return 0;
    // How much of the can is under the surface, sampled over its body so
    // that the lift can act where the can is actually wet.
    const cell = hw / 2;
    let wet = 0;
    for (let k = 0; k < FLOAT_SAMPLES.length; k++) {
      const lx = FLOAT_SAMPLES[k][0] * hw;
      const ly = FLOAT_SAMPLES[k][1] * hh;
      const wy = y + sin * lx + cos * ly;
      const share = Math.min(1, Math.max(0, (wy + cell - level) / (2 * cell)));
      sampleWet[k] = share;
      wet += share;
    }
    if (wet <= 0) return 0;
    const under = wet / FLOAT_SAMPLES.length;
    // Lift grows with depth and equals the can's weight at the depth it
    // floats at, so it settles there instead of being thrown past it;
    // never more than a few times the can's own weight.
    const floatsAt = Math.max(MIN_FLOAT_DEPTH, Math.min(1, mass / FLOAT_MASS));
    const lift = mass * Math.min(MAX_LIFT, under / floatsAt);
    // Only upward: when the screen is tilted the sideways pull is left
    // on the can, so it drifts to the low side along with the liquid.
    // Pushing at each wet spot rather than at the middle is what turns a
    // can: an end that is deeper is lifted harder, so an empty can tips
    // over and lies flat on the surface instead of hanging at any angle.
    for (let k = 0; k < FLOAT_SAMPLES.length; k++) {
      if (sampleWet[k] <= 0) continue;
      const lx = FLOAT_SAMPLES[k][0] * hw;
      const ly = FLOAT_SAMPLES[k][1] * hh;
      body.addForceAtPoint(
        { x: 0, y: (-Math.max(0, this.gravity.y) / UNIT) * lift * (sampleWet[k] / wet) },
        { x: (x + cos * lx - sin * ly) / UNIT, y: (y + sin * lx + cos * ly) / UNIT },
        false,
      );
    }
    // A can afloat near an open drain is drawn in and set turning.
    const hole = this.fluid.drain;
    if (hole !== null && Math.abs(hole - x) < DRAIN_DRAW) {
      const toward = (hole - x) / DRAIN_DRAW;
      body.addForce({ x: mass * DRAIN_DRAW_ACCEL * toward * (1 - Math.abs(toward)) * 4, y: 0 }, false);
      body.setAngvel(body.angvel() + Math.sign(toward || 1) * DRAIN_SPIN * (1 - Math.abs(toward)) * STEP, false);
      // Carried right over the hole by the liquid, it goes down with it.
      // Only a can that is afloat: one standing on the dry floor stays.
      if (!this.reported.has(id) && Math.abs(hole - x) < DRAIN_SWALLOW && under >= Math.min(0.5, floatsAt * 0.6)) this.drained.add(id);
    }
    return Math.min(1, under / floatsAt);
  }

  /** Advance one fixed step. */
  step() {
    this.moveHand();
    this.couple();
    // The contact filter only runs when an event queue is passed as well.
    this.world.step(this.events, this.hooks);
    // The liquid is stepped at half the rigid-body rate: it is by far the
    // costlier of the two and stays stable at the longer step.
    this.odd = !this.odd;
    if (this.odd) return;
    this.fluid.step(2 * STEP, this.gravity.x, this.gravity.y);
  }

  /** Cans the open drain has swallowed since this was last asked. */
  takeTossed(): number[] {
    return [];
  }
  takeStood(): number[] {
    return [];
  }

  takeDrained(): number[] {
    if (this.drained.size === 0) return [];
    const ids = [...this.drained].filter((id) => this.bodies.has(id));
    this.drained.clear();
    for (const id of ids) this.reported.add(id);
    return ids;
  }

  /** Drop cans that left the play area; returns their ids. */
  cullEscaped(): number[] {
    const gone: number[] = [];
    for (const [id, body] of this.bodies) {
      const p = body.translation();
      const x = p.x * UNIT;
      const y = p.y * UNIT;
      if (x < -ESCAPE_MARGIN || x > this.bounds.width + ESCAPE_MARGIN
        || y > this.bounds.floor + ESCAPE_MARGIN) gone.push(id);
    }
    for (const id of gone) this.remove(id);
    return gone;
  }

  /** Write every can's pose to the shared buffer. */
  publish() {
    let i = 0;
    for (const [id, body] of this.bodies) {
      const p = body.translation();
      const v = body.linvel();
      const o = i++ * STRIDE;
      this.state[o + S_ID] = id;
      this.state[o + S_X] = p.x * UNIT;
      this.state[o + S_Y] = p.y * UNIT;
      this.state[o + S_ANGLE] = body.rotation();
      this.state[o + S_VX] = v.x * UNIT;
      this.state[o + S_VY] = v.y * UNIT;
    }
    this.fluid.load = this.load;
    this.fluid.publish();
    this.meta[M_COUNT] = i;
    this.meta[M_FRAME]++;
  }

  /** Copies of what `publish` wrote, for when memory cannot be shared. */
  snapshot(): Extract<FromSim, { type: "frame" }> {
    const count = this.meta[M_COUNT];
    return { type: "frame", count, cans: this.state.slice(0, count * STRIDE), ...this.fluid.snapshot() };
  }

  /** True when nothing is held and every can and all the liquid has come
   *  to rest. */
  get idle() {
    if (this.hand) return false;
    if (!this.fluid.asleep && this.fluid.count > 0) return false;
    for (const body of this.bodies.values()) if (!body.isSleeping()) return false;
    return true;
  }
}

/** Half-width and half-height (px) of a can's body for how crushed and how
 *  swollen it is. */
function canSize(crush: number, swell: number) {
  return {
    // Eased like the picture, so a lightly shaken can is already wider.
    hw: (CAN_W / 2) * (1 + (SWOLLEN_WIDTH - 1) * Math.pow(swell, 0.6)),
    hh: (CAN_H * (1 - (1 - CRUSHED_HEIGHT) * crush)) / 2,
  };
}

/** Side-on outline of a can. A swollen can also gets rounder corners, so it
 *  rolls off its neighbours like the oval it is drawn as. */
function canShape(crush: number, swell: number) {
  const { hw, hh } = canSize(crush, swell);
  const corner = Math.min(hw, hh, CAN_CORNER + (hw - CAN_CORNER) * 0.75 * swell) / UNIT;
  return RAPIER.ColliderDesc.roundCuboid(Math.max(0.001, hw / UNIT - corner), Math.max(0.001, hh / UNIT - corner), corner)
    .setFriction(0.55)
    .setRestitution(0.18);
}
