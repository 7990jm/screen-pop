import { describe, expect, it } from "vitest";
import { Fluid, FLUID_INFO, FLUID_STRIDE, F_COUNT, PARTICLE_AREA, SPACING } from "./Fluid";

const WIDTH = 900;
const FLOOR = 700;
const DT = 1 / 60;
const GRAVITY = 5200;

/** Height of the liquid surface above the floor, ignoring stray spray: the
 *  level that 97% of the particles lie below. */
function depthOf(pts: { y: number }[]) {
  const ys = pts.map((p) => p.y).sort((a, b) => a - b);
  return FLOOR - ys[Math.floor(ys.length * 0.03)];
}

function make(max = 4000) {
  const out = new Float32Array(max * FLUID_STRIDE);
  const info = new Float32Array(FLUID_INFO);
  const fluid = new Fluid(max, out, info, [0.2, 1, 0.3, 1, 0.5, 0.1]);
  fluid.resize(WIDTH, FLOOR);
  const points = () => {
    fluid.publish();
    return Array.from({ length: info[F_COUNT] }, (_, i) => ({ x: out[i * FLUID_STRIDE], y: out[i * FLUID_STRIDE + 1] }));
  };
  const run = (seconds: number, gx = 0) => {
    for (let i = 0; i < seconds / DT; i++) fluid.step(DT, gx, GRAVITY);
  };
  /** A block of liquid `cols` by `rows` particles with its top-left at (x, y). */
  const block = (x: number, y: number, cols: number, rows: number, tint = 0) => {
    const data = new Float32Array(cols * rows * 5);
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) data.set([x + c * SPACING, y + r * SPACING, 0, 0, tint], (r * cols + c) * 5);
    fluid.emit(data);
  };
  return { fluid, points, run, block };
}

describe("Fluid", () => {
  it("collapses a column into a level pool of the same volume", () => {
    const { fluid, points, run, block } = make();
    block(400, 300, 12, 40);
    run(6);
    const pts = points();
    expect(pts).toHaveLength(480);
    for (const p of pts) {
      expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
      expect(p.y).toBeLessThanOrEqual(FLOOR);
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.x).toBeLessThanOrEqual(WIDTH);
    }
    // It has spread across most of the floor rather than staying a tower…
    const xs = pts.map((p) => p.x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(WIDTH * 0.7);
    // …into a shallow layer about as deep as its volume implies.
    const depth = depthOf(pts);
    const expected = (480 * PARTICLE_AREA) / WIDTH;
    expect(depth).toBeGreaterThan(expected * 0.5);
    expect(depth).toBeLessThan(expected * 2.5 + 2 * SPACING);
    expect(fluid.asleep).toBe(true);
  });

  it("does not compress: a deep pool keeps roughly its resting spacing", () => {
    const { points, run, block } = make();
    block(4, 300, 110, 12);
    run(5);
    const depth = depthOf(points());
    const ideal = (110 * 12 * PARTICLE_AREA) / WIDTH;
    expect(depth).toBeGreaterThan(ideal * 0.75);
    expect(depth).toBeLessThan(ideal * 1.5);
  });

  it("holds up a deep pool without squashing it flat", () => {
    const { points, run, block } = make(4000);
    block(4, 200, 110, 34);
    run(5);
    const depth = depthOf(points());
    const ideal = (110 * 34 * PARTICLE_AREA) / WIDTH;
    expect(depth).toBeGreaterThan(ideal * 0.65);
    expect(depth).toBeLessThan(ideal * 1.4);
  });

  it("survives many particles emitted on the same spot at speed", () => {
    const { points, run, fluid } = make();
    const data = new Float32Array(300 * 5);
    for (let i = 0; i < 300; i++) data.set([450 + (i % 3), 200, (i % 7) * 100 - 300, -1500, 1], i * 5);
    fluid.emit(data);
    run(3);
    for (const p of points()) expect(Number.isFinite(p.x) && Number.isFinite(p.y) && p.y <= FLOOR).toBe(true);
  });

  it("leans toward the low side when gravity tilts", () => {
    const { points, run, block } = make();
    block(4, 500, 110, 8);
    run(5, GRAVITY * 0.4);
    const pts = points();
    const right = pts.filter((p) => p.x > WIDTH * 0.75).length;
    const left = pts.filter((p) => p.x < WIDTH * 0.25).length;
    expect(right).toBeGreaterThan(left * 2);
  });

  it("rests on a ledge it falls onto and runs off the ends", () => {
    const { fluid, points, run, block } = make();
    fluid.ledges = [{ x1: 300, x2: 600, y: 400 }];
    block(420, 100, 8, 8);
    run(0.6);
    expect(points().filter((p) => p.y < 400 && p.y > 360).length).toBeGreaterThan(20);
    run(8);
    expect(points().filter((p) => p.y > FLOOR - 40).length).toBeGreaterThan(20);
  });

  it("does not count a puddle on a ledge as the pool's surface", () => {
    const { fluid, run, block } = make();
    fluid.ledges = [{ x1: 300, x2: 600, y: 400 }];
    block(380, 330, 16, 6);
    run(0.5);
    // Liquid is sitting on the ledge, but the floor below it is dry.
    expect(fluid.surface(450)).toBe(FLOOR);
    block(4, 560, 110, 10);
    run(4);
    expect(fluid.surface(450)).toBeLessThan(FLOOR - 30);
    expect(fluid.surface(450)).toBeGreaterThan(450);
  });

  it("blends the colours of drinks that are stirred together", () => {
    const { fluid, run, block } = make();
    // Alternating stripes of two drinks, one particle wide: a speckled pool.
    for (let c = 0; c < 100; c++) block(8 + c * SPACING, 560, 1, 10, c % 2);
    run(4);
    fluid.publish();
    const out = (fluid as unknown as { out: Float32Array }).out;
    const reds = Array.from({ length: fluid.count }, (_, i) => out[i * FLUID_STRIDE + 4]);
    // The drinks started 0.8 apart in red; now every particle is near the mix.
    expect(Math.max(...reds) - Math.min(...reds)).toBeLessThan(0.15);
    expect(reds.reduce((sum, r) => sum + r, 0) / reds.length).toBeCloseTo(0.6, 1);
  });

  it("is pushed out of a can", () => {
    const { fluid, points, run, block } = make();
    block(380, 560, 18, 16);
    run(3);
    const box = { x: 450, y: FLOOR - 60, cos: 1, sin: 0, hw: 33, hh: 60 };
    fluid.boxes = [box];
    fluid.wake();
    run(1);
    const inside = points().filter((p) => Math.abs(p.x - box.x) < box.hw - 2 && Math.abs(p.y - box.y) < box.hh - 2);
    expect(inside).toHaveLength(0);
  });

  it("turns overflow into a rising base level instead of losing it", () => {
    const { fluid, run, block } = make(600);
    block(4, 100, 100, 5);
    block(4, 200, 100, 5, 1);
    const poured = 1000 * PARTICLE_AREA;
    run(4);
    expect(fluid.baseLevel).toBeGreaterThan(0);
    expect(fluid.count).toBeLessThanOrEqual(600);
    expect(fluid.volume).toBeCloseTo(poured, -2);
    expect(fluid.surface(450)).toBeLessThan(FLOOR - fluid.baseLevel + 0.001);
  });

  it("does not climb the wall when the screen is tilted", () => {
    const { fluid, points, run, block } = make();
    block(4, 560, 110, 14);
    run(4);
    fluid.wake();
    let highest = FLOOR;
    for (let i = 0; i < 180; i++) {
      run(1 / 60, GRAVITY * 0.5);
      for (const p of points()) highest = Math.min(highest, p.y);
    }
    // A slosh up the low side is fine; a jet up the wall is not.
    expect(highest).toBeGreaterThan(FLOOR - 420);
  });

  it("pools the same way whichever side the screen is tilted to", () => {
    const lean = (dir: number) => {
      const { fluid, points, run, block } = make();
      block(4, 560, 110, 14);
      run(4);
      fluid.wake();
      run(5, dir * GRAVITY * 0.5);
      const pts = points();
      // Share of the liquid that ends up in the low third.
      const low = pts.filter((p) => (dir > 0 ? p.x > (WIDTH * 2) / 3 : p.x < WIDTH / 3)).length / pts.length;
      return low;
    };
    const left = lean(-1);
    const right = lean(1);
    expect(left).toBeGreaterThan(0.6);
    expect(right).toBeGreaterThan(0.6);
    expect(Math.abs(left - right)).toBeLessThan(0.12);
  });

  it("pools against a side wall or the top when the screen is stood on its side or turned over", () => {
    const settle = (gx: number, gy: number) => {
      const { fluid, points, block } = make();
      block(300, 560, 40, 12);
      for (let i = 0; i < 4 / DT; i++) fluid.step(DT, 0, GRAVITY);
      fluid.wake();
      for (let i = 0; i < 6 / DT; i++) {
        fluid.wake();
        fluid.step(DT, gx, gy);
      }
      return points();
    };
    // On its left side: nearly all of it lies against the left wall.
    const side = settle(-GRAVITY, 0);
    expect(side.filter((p) => p.x < 120).length / side.length).toBeGreaterThan(0.9);
    // Upside down: it lies under the top edge and none has left the screen.
    const over = settle(0, -GRAVITY);
    expect(over.every((p) => p.y >= 0)).toBe(true);
    expect(over.filter((p) => p.y < 120).length / over.length).toBeGreaterThan(0.9);
  });

  it("removes a share, and clears", () => {
    const { fluid, block } = make();
    block(100, 300, 40, 25);
    fluid.remove(0.5);
    expect(fluid.count).toBeGreaterThan(350);
    expect(fluid.count).toBeLessThan(650);
    fluid.clear();
    expect(fluid.volume).toBe(0);
  });
});
