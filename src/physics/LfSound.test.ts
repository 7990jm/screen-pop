// The liquid's sound is driven by three numbers the engine measures. These
// run the engine through what happens in the app and check that what would
// be heard is right: a stream patters, a load of liquid splashes, a pool at
// rest is silent, a tilted pool sloshes, an open drain runs.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { WaterEar } from "../audio/water";
import { LF_PARTICLE_AREA, LfSim } from "./LfSim";
import { STEP } from "./Sim";
import { FLUID_INFO, FLUID_STRIDE, F_COUNT, F_DRAINING, F_SLOSH, F_SPLASH } from "./Fluid";
import { DEFAULT_GRAVITY, FULL_MASS, MAX_CANS, MAX_PARTICLES, STRIDE } from "./protocol";

const WIDTH = 1800;
/** Rest spacing of the engine's particles, px. */
const GAP = Math.sqrt(LF_PARTICLE_AREA);
const FLOOR = 1100;

function make() {
  const meta = new SharedArrayBuffer(8);
  const state = new SharedArrayBuffer(MAX_CANS * STRIDE * 4);
  const fluid = new SharedArrayBuffer(MAX_PARTICLES * FLUID_STRIDE * 4);
  const fluidInfo = new SharedArrayBuffer(FLUID_INFO * 4);
  const sim = new LfSim({
    type: "init", shared: true, meta, state, bounds: { width: WIDTH, floor: FLOOR }, gravity: DEFAULT_GRAVITY,
    fluid, fluidInfo, particles: MAX_PARTICLES, palette: [0.5, 1, 0.3], engine: "lf",
  });
  const info = new Float32Array(fluidInfo);
  const ear = new WaterEar();
  /** Run for `seconds`, listening as the app does, 60 times a second.
   *  Returns the splashes heard and the loudest and average of each loop. */
  const run = (seconds: number, each?: () => void) => {
    const splashes: string[] = [];
    const peak = { patter: 0, slosh: 0 };
    const mean = { patter: 0, slosh: 0 };
    let draining = 0;
    let looks = 0;
    const steps = Math.round(seconds / STEP);
    for (let i = 0; i < steps; i++) {
      each?.();
      sim.step();
      if (i % 2 === 0) continue;
      sim.publish();
      const heard = ear.hear({ pour: 0, splash: info[F_SPLASH], slosh: info[F_SLOSH], count: info[F_COUNT], fizz: 0, dt: 1 / 60 });
      if (heard.splash) splashes.push(heard.splash.size);
      for (const k of ["patter", "slosh"] as const) {
        peak[k] = Math.max(peak[k], heard[k]);
        mean[k] += heard[k];
      }
      draining = Math.max(draining, info[F_DRAINING]);
      looks++;
    }
    mean.patter /= looks;
    mean.slosh /= looks;
    return { splashes, peak, mean, draining };
  };
  const block = (x: number, y: number, cols: number, rows: number) => {
    const data: number[] = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) data.push(x + c * GAP, y + r * GAP, 0, 0, 0);
    sim.handle({ type: "drops", data: new Float32Array(data) });
  };
  const stream = (perStep: number) => {
    let owed = 0;
    return () => {
      for (owed += perStep; owed >= 1; owed--) sim.handle({ type: "drops", data: new Float32Array([900 + Math.random() * 10, 600, 0, 300, 0]) });
    };
  };
  return { sim, run, block, stream };
}

// The engine fetches its WebAssembly by URL, which only a browser can do.
beforeAll(async () => {
  const { readFileSync } = (await import(/* @vite-ignore */ `node:${"fs"}`)) as { readFileSync(path: string): Uint8Array<ArrayBuffer> };
  vi.stubGlobal("fetch", async (url: string) => new Response(readFileSync(`.${url}`), { headers: { "content-type": "application/wasm" } }));
  await LfSim.ready();
});

describe("the sound of the liquid", () => {
  it("patters under a poured stream without a string of separate splashes, and falls silent after", () => {
    const { run, stream } = make();
    const pouring = run(2, stream(0.75) /* drops a step: each is four times the liquid it was */);
    expect(pouring.mean.patter).toBeGreaterThan(0.15);
    expect(pouring.splashes.length).toBeLessThanOrEqual(2);
    // (A whole can tipped right over, and several at once.)
    expect(run(3, stream(4)).splashes.length).toBeLessThanOrEqual(3);
    run(3);
    const after = run(2);
    expect(after.peak.patter).toBeLessThan(0.05);
    expect(after.peak.slosh).toBeLessThan(0.1);
    expect(after.splashes).toEqual([]);
  });

  it("splashes when liquid or a full can drops into a pool, bigger for more", () => {
    const { sim, run, block } = make();
    block(600, 900, 50, 15);
    run(5);
    expect(run(2).splashes).toEqual([]);
    block(880, 300, 6, 6);
    expect(run(1.5).splashes).toContain("small");
    block(800, 200, 30, 30);
    expect(run(1.5).splashes).toContain("big");
    run(3);
    sim.handle({ type: "spawn", id: 1, x: 900, y: 300, vx: 0, vy: 0, angle: 0, spin: 0, mass: FULL_MASS });
    expect(run(1.5).splashes.length).toBeGreaterThan(0);
  });

  it("sloshes while a tilted pool runs across, and not once it has settled", () => {
    const { sim, run, block } = make();
    block(600, 900, 50, 15);
    run(5);
    expect(run(2).peak.slosh).toBe(0);
    sim.handle({ type: "gravity", x: DEFAULT_GRAVITY * 0.3, y: DEFAULT_GRAVITY * 0.95 });
    const tilted = run(1.5);
    expect(tilted.peak.slosh).toBeGreaterThan(0.5);
    // A wave breaking on the far wall may splash, but not like a drum roll.
    expect(tilted.splashes.length).toBeLessThanOrEqual(6);
    sim.handle({ type: "gravity", x: 0, y: DEFAULT_GRAVITY });
    run(8);
    expect(run(2).peak.slosh).toBeLessThan(0.1);
  });

  it("reports how fast the liquid is going down an open drain", () => {
    const { sim, run, block } = make();
    block(600, 900, 50, 15);
    run(5);
    expect(run(1).draining).toBe(0);
    sim.handle({ type: "plug", open: true, x: 900 });
    // Particles a second: fewer since they were made four times larger.
    expect(run(2).draining).toBeGreaterThan(150);
  });
});
