// Shared between the main thread and the simulation worker.

/** Screen pixels per physics unit. Keeps a can near unit size for the solver. */
export const UNIT = 100;

/** The can as modelled: the tall energy-drink can, 66 mm across and 168 mm
 *  high at one unit per millimetre (about 1 : 2.5). */
export const DESIGN_W = 66;
export const DESIGN_H = 168;
/** How large cans are on screen relative to that. Smaller cans mean more
 *  of them fit. */
export const CAN_SCALE = 0.6;
/** A can's size on screen and in the physics, in pixels. */
export const CAN_W = DESIGN_W * CAN_SCALE;
export const CAN_H = DESIGN_H * CAN_SCALE;
export const CAN_CORNER = 8 * CAN_SCALE;

/** How much wider than normal a fully swollen can is at its middle, both
 *  as drawn and as it collides. */
export const SWOLLEN_WIDTH = 1.5;
/** Height a fully crushed can keeps, as a share of its full height. */
export const CRUSHED_HEIGHT = 0.42;

export const EMPTY_MASS = 0.015;
export const FULL_MASS = 0.37;

/** Downward acceleration in px/s². Real gravity at this scale is ~9800. */
export const DEFAULT_GRAVITY = 5200;

export const MAX_CANS = 512;
/** Most liquid particles that are ever simulated at once; beyond this the
 *  liquid turns into a rising level (see Fluid). */
export const MAX_PARTICLES = 48_000;
/** Mass (kg) of the liquid a whole can pushes aside. A little more than a
 *  full can weighs, so full cans float low and empty ones ride high. */
export const FLOAT_MASS = 0.42;

/** Per-can record in the shared state buffer, all in pixels and radians. */
export const STRIDE = 8;
export const S_ID = 0;
export const S_X = 1;
export const S_Y = 2;
export const S_ANGLE = 3;
export const S_VX = 4;
export const S_VY = 5;

/** Shared header: live can count, and a counter bumped on every publish. */
export const M_COUNT = 0;
export const M_FRAME = 1;

export type Bounds = { width: number; floor: number };

export type ToSim =
  | {
      type: "init"; meta: ArrayBufferLike; state: ArrayBufferLike; bounds: Bounds; gravity: number;
      /** Whether the buffers are shared memory. In the packaged app they are
       *  not (the webview only allows that in dev), and the worker sends
       *  copies back as "frame" messages instead. */
      shared: boolean;
      /** Liquid readout buffers (see Fluid), particle budget, and drink
       *  colours as r, g, b triples by colour index. */
      fluid: ArrayBufferLike; fluidInfo: ArrayBufferLike; particles: number; palette: number[];
      /** Which engine runs the cans and the liquid: Rapier with our own
       *  particle liquid (the default), or LiquidFun for both. */
      engine?: "rapier" | "lf";
    }
  | { type: "bounds"; bounds: Bounds }
  | { type: "spawn"; id: number; x: number; y: number; vx: number; vy: number; angle: number; spin: number; mass: number }
  /** Hold a can by a point given in its own frame; (x, y) is where the hand is. */
  | { type: "grab"; id: number; localX: number; localY: number; x: number; y: number }
  | { type: "drag"; x: number; y: number }
  | { type: "release" }
  /** Add to a can's velocity (px/s) and spin (rad/s). */
  | { type: "kick"; id: number; vx: number; vy: number; spin: number }
  /** Toss every can and the liquid upward by up to this speed, as when the desk is hit. */
  | { type: "jolt"; speed: number }
  | { type: "mass"; id: number; mass: number }
  /** Push every can and all the liquid sideways by this speed, as when the tray is shaken. */
  | { type: "shove"; vx: number }
  /** Resize a can's body to how crushed (0 to 1) and how swollen (0 to 1)
   *  it is, so what collides matches what is drawn. */
  | { type: "shape"; id: number; crush: number; swell: number }
  /** Gravity vector in px/s², y pointing down the screen. */
  | { type: "gravity"; x: number; y: number }
  /** New liquid: x, y, vx, vy, colour index per particle. */
  | { type: "drops"; data: Float32Array }
  /** Top edges of other apps' windows, which cans and liquid can rest on. */
  | { type: "ledges"; ledges: { id: number; x1: number; x2: number; y: number }[] }
  /** Remove this share of the liquid. */
  | { type: "dry"; share: number }
  /** Pool depth (px) per column of `column` pixels, measured by the GPU
   *  liquid engine, for floating the cans when that engine is in use. */
  | { type: "levels"; depths: Float32Array; column: number }
  /** Pull the drain plug out (liquid runs out through a hole in the floor
   *  at `x`) or put it back. */
  | { type: "plug"; open: boolean; x: number }
  | { type: "remove"; id: number }
  | { type: "clear" };

export type FromSim =
  | { type: "ready" }
  | { type: "gone"; id: number }
  /** A floating can was carried into the open drain by the liquid. */
  | { type: "drained"; id: number }
  /** A flipped can landed standing (see docs, #flip). */
  | { type: "stood"; id: number }
  /** A can was just thrown up into a flip. */
  | { type: "tossed"; id: number }
  /** A copy of the simulation's readout, sent when memory is not shared. */
  | { type: "frame"; count: number; cans: Float32Array; fluid: Float32Array; fluidInfo: Float32Array };
