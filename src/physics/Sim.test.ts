import { beforeAll, describe, expect, it } from "vitest";
import { Sim, STEP } from "./Sim";
import { FLUID_INFO, FLUID_STRIDE, F_COUNT, SPACING } from "./Fluid";
import {
  CAN_H, CAN_W, DEFAULT_GRAVITY, EMPTY_MASS, FULL_MASS, MAX_CANS, M_COUNT, STRIDE, S_ANGLE, S_ID, S_VX, S_VY, S_X, S_Y,
} from "./protocol";

const WIDTH = 1800;
const FLOOR = 1100;

function make() {
  const meta = new SharedArrayBuffer(8);
  const state = new SharedArrayBuffer(MAX_CANS * STRIDE * 4);
  const fluid = new SharedArrayBuffer(4000 * FLUID_STRIDE * 4);
  const fluidInfo = new SharedArrayBuffer(FLUID_INFO * 4);
  const sim = new Sim({
    type: "init", shared: true, meta, state, bounds: { width: WIDTH, floor: FLOOR }, gravity: DEFAULT_GRAVITY,
    fluid, fluidInfo, particles: 4000, palette: [0.5, 1, 0.3],
  });
  const info = new Float32Array(fluidInfo);
  const m = new Int32Array(meta);
  const s = new Float32Array(state);
  const cans = () => {
    sim.publish();
    return Array.from({ length: m[M_COUNT] }, (_, i) => {
      const o = i * STRIDE;
      return { id: s[o + S_ID], x: s[o + S_X], y: s[o + S_Y], angle: s[o + S_ANGLE], vx: s[o + S_VX], vy: s[o + S_VY] };
    });
  };
  const run = (seconds: number) => {
    for (let i = 0; i < seconds / STEP; i++) sim.step();
  };
  const spawn = (id: number, x: number, y: number, angle = 0) =>
    sim.handle({ type: "spawn", id, x, y, vx: 0, vy: 0, angle, spin: 0, mass: FULL_MASS });
  /** Pour a block of liquid `cols` by `rows` particles. */
  const pour = (x: number, y: number, cols: number, rows: number) => {
    const data = new Float32Array(cols * rows * 5);
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) data.set([x + c * SPACING, y + r * SPACING, 0, 0, 0], (r * cols + c) * 5);
    sim.handle({ type: "drops", data });
  };
  const particles = () => {
    sim.publish();
    return info[F_COUNT];
  };
  return { sim, cans, run, spawn, pour, particles };
}

beforeAll(() => Sim.ready());

describe("Sim", () => {
  it("drops a can onto the floor and lets it come to rest upright", () => {
    const { sim, cans, run, spawn } = make();
    spawn(1, 900, 300);
    run(3);
    const [can] = cans();
    expect(can.y).toBeCloseTo(FLOOR - CAN_H / 2, 0);
    expect(Math.abs(can.angle)).toBeLessThan(0.02);
    expect(sim.idle).toBe(true);
  });

  it("keeps a five-can column standing", () => {
    const { cans, run, spawn } = make();
    for (let i = 0; i < 5; i++) spawn(i + 1, 900, FLOOR - CAN_H / 2 - i * (CAN_H + 1));
    run(4);
    for (const can of cans()) {
      expect(Math.abs(can.x - 900)).toBeLessThan(3);
      expect(Math.abs(can.angle)).toBeLessThan(0.03);
    }
  });

  it("settles a pile of fifty cans without losing or launching any", () => {
    const { sim, cans, run, spawn } = make();
    for (let i = 0; i < 50; i++)
      spawn(i + 1, 500 + (i % 10) * 80 + ((i * 37) % 11), 100 - Math.floor(i / 10) * 160, ((i * 53) % 17) / 17 - 0.5);
    run(8);
    const pile = cans();
    expect(pile).toHaveLength(50);
    expect(sim.cullEscaped()).toEqual([]);
    for (const can of pile) {
      expect(Number.isFinite(can.x) && Number.isFinite(can.y)).toBe(true);
      expect(can.y).toBeLessThan(FLOOR - CAN_W / 2 + 2);
      expect(can.x).toBeGreaterThan(0);
      expect(can.x).toBeLessThan(WIDTH);
      expect(Math.hypot(can.vx, can.vy)).toBeLessThan(15);
    }
    expect(sim.idle).toBe(true);
  });

  it("hangs a can from the point it is held by", () => {
    const { sim, cans, run, spawn } = make();
    spawn(1, 900, FLOOR - CAN_H / 2);
    run(0.5);
    // Hold it by the bottom edge and lift: it should swing to hang upside down.
    sim.handle({ type: "grab", id: 1, localX: 0, localY: CAN_H / 2 - 6, x: 900, y: FLOOR - 6 });
    for (let i = 0; i < 60; i++) {
      sim.handle({ type: "drag", x: 900 + i * 2, y: FLOOR - 6 - i * 8 });
      run(1 / 60);
    }
    run(3);
    const [can] = cans();
    const hand = { x: 900 + 59 * 2, y: FLOOR - 6 - 59 * 8 };
    expect(Math.abs(Math.abs(can.angle) - Math.PI)).toBeLessThan(0.25);
    expect(can.y).toBeGreaterThan(hand.y);
    expect(Math.abs(can.x - hand.x)).toBeLessThan(12);
    expect(sim.idle).toBe(false);
  });

  it("swings down when lifted straight up by its base instead of balancing", () => {
    const { sim, cans, run, spawn } = make();
    spawn(1, 900, FLOOR - CAN_H / 2);
    run(1.5);
    sim.handle({ type: "grab", id: 1, localX: 0, localY: CAN_H / 2 - 10, x: 900, y: FLOOR - 10 });
    for (let i = 1; i <= 40; i++) {
      sim.handle({ type: "drag", x: 900, y: FLOOR - 10 - i * 9 });
      run(1 / 60);
    }
    run(2.5);
    expect(Math.abs(Math.abs(cans()[0].angle) - Math.PI)).toBeLessThan(0.4);
  });

  it("throws a released can with the hand's velocity", () => {
    const { sim, cans, run, spawn } = make();
    spawn(1, 300, 600);
    sim.handle({ type: "grab", id: 1, localX: 0, localY: 0, x: 300, y: 600 });
    for (let i = 0; i < 30; i++) {
      sim.handle({ type: "drag", x: 300 + i * 25, y: 600 });
      run(1 / 60);
    }
    sim.handle({ type: "release" });
    const [can] = cans();
    // It carries on the way the hand was going, at a reduced speed.
    expect(can.vx).toBeGreaterThan(250);
  });

  it("throws a short flick much less far than a long swing", () => {
    const flick = (pxPerFrame: number, frames: number) => {
      const { sim, cans, run, spawn } = make();
      spawn(1, 300, 600);
      sim.handle({ type: "grab", id: 1, localX: 0, localY: 0, x: 300, y: 600 });
      run(0.5);
      for (let i = 1; i <= frames; i++) {
        sim.handle({ type: "drag", x: 300 + i * pxPerFrame, y: 600 });
        run(1 / 60);
      }
      const held = cans()[0].vx;
      sim.handle({ type: "release" });
      return { held, thrown: cans()[0].vx };
    };
    // Same hand speed (3000 px/s): 150 px of travel against 900 px.
    const short = flick(50, 3);
    const long = flick(50, 18);
    expect(short.thrown / short.held).toBeLessThan(0.35);
    expect(long.thrown / long.held).toBeGreaterThan(0.42);
    // A slow, long carry is not a throw either.
    const carry = flick(8, 40);
    expect(carry.thrown / carry.held).toBeLessThan(0.3);
    expect(long.thrown).toBeGreaterThan(short.thrown * 2);
  });

  it("drops cans that leave the play area", () => {
    const { sim, cans, spawn } = make();
    spawn(1, 900, FLOOR + 900);
    spawn(2, 900, 500);
    expect(sim.cullEscaped()).toEqual([1]);
    expect(cans().map((c) => c.id)).toEqual([2]);
  });

  it("floats an empty can on a pool and lets a full one sit low", () => {
    const { sim, cans, run, spawn, pour } = make();
    pour(4, 700, 220, 16);
    run(4);
    spawn(1, 500, 700);
    spawn(2, 1200, 700);
    sim.handle({ type: "mass", id: 1, mass: EMPTY_MASS });
    run(6);
    const [empty, full] = cans();
    // The empty can rides clear of the floor; the full one sits deeper.
    expect(empty.y).toBeLessThan(FLOOR - CAN_W / 2 - 15);
    expect(full.y).toBeGreaterThan(empty.y + 10);
  });

  it("rests cans on a window ledge and drops them when it goes away", () => {
    const { sim, cans, run, spawn } = make();
    sim.handle({ type: "ledges", ledges: [{ id: 7, x1: 600, x2: 1100, y: 600 }] });
    spawn(1, 850, 300);
    run(3);
    expect(cans()[0].y).toBeCloseTo(600 - CAN_H / 2, 0);
    // Dragging the window sideways carries the can with it.
    for (let i = 0; i < 120; i++) {
      sim.handle({ type: "ledges", ledges: [{ id: 7, x1: 600 + i * 2, x2: 1100 + i * 2, y: 600 }] });
      run(1 / 120);
    }
    run(1);
    expect(cans()[0].x).toBeGreaterThan(950);
    expect(cans()[0].y).toBeLessThan(620);
    sim.handle({ type: "ledges", ledges: [] });
    run(3);
    expect(cans()[0].y).toBeGreaterThan(FLOOR - CAN_H / 2 - 2);
  });

  it("pushes its neighbours away as it swells, and keeps its weight", () => {
    const { sim, cans, run, spawn } = make();
    spawn(1, 900, FLOOR - CAN_H / 2);
    spawn(2, 900 + CAN_W + 1, FLOOR - CAN_H / 2);
    run(1);
    const before = cans()[1].x - cans()[0].x;
    sim.handle({ type: "shape", id: 1, crush: 0, swell: 1 });
    run(2);
    const [a, b] = cans();
    expect(b.x - a.x).toBeGreaterThan(before + CAN_W * 0.15);
    // Still a full can: it has not been flung away like an empty one.
    expect(Math.abs(a.x - 900)).toBeLessThan(40);
    expect(a.y).toBeGreaterThan(FLOOR - CAN_H);
  });

  it("does not let a dragged can end up inside the pile it is dragged through", () => {
    const { sim, cans, run, spawn } = make();
    for (let i = 0; i < 8; i++) spawn(i + 2, 700 + i * (CAN_W + 6), FLOOR - CAN_H / 2);
    spawn(1, 400, FLOOR - CAN_H / 2);
    run(1.5);
    sim.handle({ type: "grab", id: 1, localX: 0, localY: 0, x: 400, y: FLOOR - CAN_H / 2 });
    // Yank it clean across the row in a tenth of a second.
    for (let i = 0; i < 12; i++) {
      sim.handle({ type: "drag", x: 400 + i * 110, y: FLOOR - CAN_H / 2 });
      run(1 / 120);
    }
    sim.handle({ type: "release" });
    run(3);
    const all = cans();
    for (let i = 0; i < all.length; i++)
      for (let j = i + 1; j < all.length; j++)
        expect(Math.hypot(all[i].x - all[j].x, all[i].y - all[j].y)).toBeGreaterThan(CAN_W - 6);
    for (const can of all) expect(can.y).toBeLessThan(FLOOR - CAN_W / 2 + 3);
  });

  it("lets a can pass a ledge from below or from the side without wedging", () => {
    const { sim, cans, run, spawn } = make();
    sim.handle({ type: "ledges", ledges: [{ id: 7, x1: 600, x2: 1100, y: 600 }] });
    // Thrown upward from underneath: it goes through and then lands on top.
    spawn(1, 850, 900);
    sim.handle({ type: "kick", id: 1, vx: 0, vy: -2600, spin: 0 });
    // Straddling the ledge line when it appears: it must simply fall.
    spawn(2, 700, 600);
    run(4);
    const [thrown, straddler] = cans();
    expect(thrown.y).toBeCloseTo(600 - CAN_H / 2, 0);
    expect(straddler.y).toBeGreaterThan(FLOOR - CAN_H / 2 - 2);
  });

  it("lets an empty can settle on a pool instead of bouncing on it", () => {
    const { sim, cans, run, spawn, pour } = make();
    pour(4, 700, 220, 15);
    run(4);
    spawn(1, 900, 600);
    sim.handle({ type: "mass", id: 1, mass: EMPTY_MASS });
    run(5);
    let low = Infinity;
    let high = -Infinity;
    for (let i = 0; i < 240; i++) {
      run(1 / 120);
      const { y } = cans()[0];
      low = Math.min(low, y);
      high = Math.max(high, y);
    }
    expect(high - low).toBeLessThan(6);
    // Floating, not resting on the floor.
    expect(high).toBeLessThan(FLOOR - CAN_W / 2 - 10);
  });

  it("carries a floating empty can to the low side when the screen tilts", () => {
    for (const dir of [-1, 1]) {
      const { sim, cans, run, spawn, pour } = make();
      pour(4, 700, 220, 15);
      run(4);
      spawn(1, 900, 600);
      sim.handle({ type: "mass", id: 1, mass: EMPTY_MASS });
      run(4);
      const before = cans()[0].x;
      const roll = (20 * Math.PI) / 180;
      sim.handle({ type: "gravity", x: dir * Math.sin(roll) * DEFAULT_GRAVITY, y: Math.cos(roll) * DEFAULT_GRAVITY });
      run(4);
      expect((cans()[0].x - before) * dir).toBeGreaterThan(300);
    }
  });

  it("lays an empty can flat on the pool whatever angle it lands at", () => {
    for (const angle of [0, 0.5, 1.1, 2.4]) {
      const { sim, cans, run, spawn, pour } = make();
      pour(4, 700, 220, 15);
      run(4);
      spawn(1, 900, 640, angle);
      sim.handle({ type: "mass", id: 1, mass: EMPTY_MASS });
      run(8);
      // Lying on its side: the long axis is within about 15 degrees of level.
      expect(Math.abs(Math.cos(cans()[0].angle))).toBeLessThan(0.27);
    }
  });

  it("keeps cans on screen when gravity points up or sideways", () => {
    for (const [gx, gy] of [[0, -DEFAULT_GRAVITY], [-DEFAULT_GRAVITY, 0]]) {
      const { sim, cans, run, spawn } = make();
      spawn(1, 600, 500);
      run(1);
      sim.handle({ type: "gravity", x: gx, y: gy });
      run(4);
      const [can] = cans();
      expect(can.y).toBeGreaterThan(0);
      expect(can.y).toBeLessThan(FLOOR);
      expect(can.x).toBeGreaterThan(0);
      expect(can.x).toBeLessThan(WIDTH);
      if (gy < 0) expect(can.y).toBeLessThan(200);
      else expect(can.x).toBeLessThan(200);
    }
  });

  it("sends a floating can down the open drain with the liquid, but not a can on a dry floor", () => {
    const wet = make();
    wet.pour(4, 700, 220, 15);
    wet.run(4);
    wet.spawn(1, 1000, 640, 1.2);
    wet.sim.handle({ type: "mass", id: 1, mass: EMPTY_MASS });
    wet.run(3);
    wet.sim.handle({ type: "plug", open: true, x: 900 });
    let drained: number[] = [];
    for (let i = 0; i < 240 && drained.length === 0; i++) {
      wet.run(1 / 30);
      drained = wet.sim.takeDrained();
    }
    expect(drained).toEqual([1]);

    const dry = make();
    dry.spawn(1, 930, 600, 1.2);
    dry.sim.handle({ type: "mass", id: 1, mass: EMPTY_MASS });
    dry.run(2);
    dry.sim.handle({ type: "plug", open: true, x: 900 });
    dry.run(3);
    expect(dry.sim.takeDrained()).toEqual([]);
  });

  it("brings back a can thrown off the top of the screen", () => {
    const { sim, cans, run, spawn } = make();
    spawn(1, 900, 300);
    sim.handle({ type: "kick", id: 1, vx: 0, vy: -6000, spin: 0 });
    run(0.6);
    expect(cans()[0].y).toBeLessThan(-500);
    expect(sim.cullEscaped()).toEqual([]);
    run(6);
    expect(cans()[0].y).toBeGreaterThan(FLOOR - CAN_H);
  });

  it("empties a deep pool through the plug hole in reasonable time", () => {
    const { sim, run, pour, particles } = make();
    pour(4, 500, 220, 16);
    run(4);
    const before = particles();
    sim.handle({ type: "plug", open: true, x: 900 });
    run(12);
    expect(particles()).toBeLessThan(before * 0.03);
  });

  it("drains liquid through the plug hole", () => {
    const { sim, run, pour, particles } = make();
    pour(100, 600, 60, 10);
    run(1);
    expect(particles()).toBe(600);
    // Pull the plug: the liquid runs to the hole and is gone; the last film
    // on the floor far from it may take a while.
    sim.handle({ type: "plug", open: true, x: 900 });
    run(6);
    expect(particles()).toBeLessThan(40);
    // Plugged again, new liquid stays.
    sim.handle({ type: "plug", open: false, x: 900 });
    pour(700, 600, 50, 8);
    run(3);
    expect(particles()).toBeGreaterThan(380);
  });
});
