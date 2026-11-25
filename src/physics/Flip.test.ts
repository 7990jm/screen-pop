// Flip (docs, #flip): a can whirled in the hand and let go while spinning
// is helped to land standing; one let go without spin is not a flip.
import { beforeAll, expect, it, vi } from "vitest";
import { LfSim } from "./LfSim";
import { FLUID_INFO, FLUID_STRIDE } from "./Fluid";
import { CAN_H, CAN_W, DEFAULT_GRAVITY, MAX_CANS, MAX_PARTICLES, STRIDE, S_ANGLE, S_ID, S_Y } from "./protocol";

const FLOOR = 1100;
beforeAll(async () => {
  const { readFileSync } = (await import(/* @vite-ignore */ `node:${"fs"}`)) as { readFileSync(path: string): Uint8Array<ArrayBuffer> };
  vi.stubGlobal("fetch", async (url: string) => new Response(readFileSync(`.${url}`), { headers: { "content-type": "application/wasm" } }));
  await LfSim.ready();
});

function make() {
  const state = new SharedArrayBuffer(MAX_CANS * STRIDE * 4);
  const sim = new LfSim({
    type: "init", shared: true, meta: new SharedArrayBuffer(8), state, bounds: { width: 1800, floor: FLOOR }, gravity: DEFAULT_GRAVITY,
    fluid: new SharedArrayBuffer(MAX_PARTICLES * FLUID_STRIDE * 4), fluidInfo: new SharedArrayBuffer(FLUID_INFO * 4), particles: MAX_PARTICLES, palette: [0.5, 1, 0.3], engine: "lf",
  });
  return { sim, s: new Float32Array(state) };
}

function flip(seed: number, turns: number, radius: number) {
  const { sim, s } = make();
  const stood: number[] = [];
  sim.handle({ type: "spawn", id: 1, x: 900, y: 600, vx: 0, vy: 0, angle: 0, spin: 0, mass: 0.05 });
  sim.handle({ type: "grab", id: 1, localX: 0, localY: -CAN_H * 0.4, x: 900, y: 600 - CAN_H * 0.4 });
  // Whirl the hand in small circles, then let go going up.
  const steps = Math.round(turns * 18);
  for (let i = 0; i < steps; i++) {
    const a = (i / 18) * Math.PI * 2 + seed;
    sim.handle({ type: "drag", x: 900 + Math.cos(a) * radius, y: 500 + Math.sin(a) * radius });
    sim.step(); sim.step();
  }
  sim.publish();
  let spin = 0;
  for (let i = 0; i < MAX_CANS; i++) if (s[i * STRIDE + S_ID] === 1) spin = s[i * STRIDE + 7];
  const can = (sim as unknown as { cans: Map<number, { body: { GetAngularVelocity(): number } }> }).cans.get(1)!;
  spin = can.body.GetAngularVelocity();
  sim.handle({ type: "release" });
  const flipping = (sim as unknown as { flips: Map<number, unknown> }).flips.size > 0;
  for (let i = 0; i < 60 * 8; i++) { sim.step(); stood.push(...sim.takeStood()); }
  sim.publish();
  let angle = 0, y = 0;
  for (let i = 0; i < MAX_CANS; i++) if (s[i * STRIDE + S_ID] === 1) { angle = s[i * STRIDE + S_ANGLE]; y = s[i * STRIDE + S_Y]; }
  return { stood: stood.length > 0, tilt: Math.abs(Math.atan2(Math.sin(angle), Math.cos(angle))), y, spin, flipping };
}

it("a can whirled and let go lands standing, most times", () => {
  const runs = [0, 0.7, 1.4, 2.1, 2.8, 3.5, 4.2, 4.9].map((seed) => flip(seed, 3, 120));
  console.log(runs.map((r) => `${r.stood ? "stood" : "fell"} ${(r.tilt * 57).toFixed(0)}° y${r.y.toFixed(0)} w${r.spin.toFixed(1)} ${r.flipping ? "flip" : "-"}`).join(", "));
  const ok = runs.filter((r) => r.stood && r.tilt < 0.05).length;
  expect(ok).toBeGreaterThanOrEqual(5);
});

it("a can flicked upward without whirling is tossed in an arc, not dropped", () => {
  const { sim, s } = make();
  sim.handle({ type: "spawn", id: 1, x: 900, y: 800, vx: 0, vy: 0, angle: 0, spin: 0, mass: 0.05 });
  sim.handle({ type: "grab", id: 1, localX: 0, localY: 0, x: 900, y: 800 });
  for (let i = 0; i < 30; i++) { sim.step(); sim.step(); }
  // A short upward flick, then let go.
  for (let i = 0; i < 8; i++) { sim.handle({ type: "drag", x: 900, y: 800 - i * 25 }); sim.step(); sim.step(); }
  sim.handle({ type: "release" });
  sim.publish();
  const y0 = s[S_Y];
  let top = y0;
  for (let i = 0; i < 120; i++) { sim.step(); sim.publish(); top = Math.min(top, s[S_Y]); }
  console.log(`toss: rose ${(y0 - top).toFixed(0)} px`);
  expect(y0 - top).toBeGreaterThan(150);
});

it("a toss from high up stays on screen (never over the top)", () => {
  const { sim, s } = make();
  sim.handle({ type: "spawn", id: 1, x: 900, y: 300, vx: 0, vy: 0, angle: 0, spin: 0, mass: 0.05 });
  sim.handle({ type: "grab", id: 1, localX: 0, localY: 0, x: 900, y: 300 });
  for (let i = 0; i < 30; i++) { sim.step(); sim.step(); }
  for (let i = 0; i < 8; i++) { sim.handle({ type: "drag", x: 900, y: 300 - i * 30 }); sim.step(); sim.step(); }
  sim.handle({ type: "release" });
  let top = Infinity;
  for (let i = 0; i < 200; i++) { sim.step(); sim.publish(); top = Math.min(top, s[S_Y]); }
  console.log(`high toss: highest centre ${top.toFixed(0)} px`);
  expect(top).toBeGreaterThan(CAN_H / 2);
  // And it ends on the floor (a can that stood is not sent elsewhere).
  expect(s[S_Y]).toBeGreaterThan(FLOOR - CAN_H);
});

it("a can tossed up from 60 px aside of a standing can lands on top of it (a tower)", () => {
  const { sim, s } = make();
  sim.handle({ type: "spawn", id: 2, x: 900, y: FLOOR - CAN_H / 2, vx: 0, vy: 0, angle: 0, spin: 0, mass: 0.05 });
  for (let i = 0; i < 60; i++) sim.step();
  sim.handle({ type: "spawn", id: 1, x: 960, y: 600, vx: 0, vy: 0, angle: 0, spin: 0, mass: 0.05 });
  sim.handle({ type: "grab", id: 1, localX: 0, localY: 0, x: 960, y: 600 });
  for (let i = 0; i < 30; i++) { sim.step(); sim.step(); }
  for (let i = 0; i < 8; i++) { sim.handle({ type: "drag", x: 960, y: 600 - i * 25 }); sim.step(); sim.step(); }
  sim.handle({ type: "release" });
  for (let i = 0; i < 60 * 6; i++) sim.step();
  sim.publish();
  const at: Record<number, number[]> = {};
  for (let i = 0; i < MAX_CANS; i++) at[s[i * STRIDE + S_ID]] = [s[i * STRIDE + 1], s[i * STRIDE + S_Y]];
  console.log(`stack: tossed can at ${at[1].map((v) => v.toFixed(0))}, standing can at ${at[2].map((v) => v.toFixed(0))}`);
  expect(at[1][1]).toBeLessThan(at[2][1] - CAN_H * 0.8);
  // Knocked: the tower holds together.
  sim.handle({ type: "kick", id: 2, vx: 500, vy: 0, spin: 0 });
  for (let i = 0; i < 60 * 3; i++) sim.step();
  sim.publish();
  const after: Record<number, number[]> = {};
  for (let i = 0; i < MAX_CANS; i++) after[s[i * STRIDE + S_ID]] = [s[i * STRIDE + 1], s[i * STRIDE + S_Y]];
  console.log(`knocked: top at ${after[1].map((v) => v.toFixed(0))}, bottom at ${after[2].map((v) => v.toFixed(0))}`);
  expect(after[1][1]).toBeLessThan(after[2][1] - CAN_H * 0.8);
});

it("a can landing well to the side of a standing can is not dragged onto it", () => {
  const { sim, s } = make();
  sim.handle({ type: "spawn", id: 2, x: 1020, y: FLOOR - CAN_H / 2, vx: 0, vy: 0, angle: 0, spin: 0, mass: 0.05 });
  for (let i = 0; i < 60; i++) sim.step();
  sim.handle({ type: "spawn", id: 1, x: 900, y: 500, vx: 0, vy: 0, angle: 0, spin: 0, mass: 0.05 });
  sim.handle({ type: "grab", id: 1, localX: 0, localY: -CAN_H * 0.4, x: 900, y: 500 - CAN_H * 0.4 });
  for (let i = 0; i < 54; i++) {
    const a = (i / 18) * Math.PI * 2;
    sim.handle({ type: "drag", x: 900 + Math.cos(a) * 120, y: 400 + Math.sin(a) * 120 });
    sim.step(); sim.step();
  }
  sim.handle({ type: "release" });
  for (let i = 0; i < 60 * 6; i++) sim.step();
  sim.publish();
  const at: Record<number, number[]> = {};
  for (let i = 0; i < MAX_CANS; i++) at[s[i * STRIDE + S_ID]] = [s[i * STRIDE + 1], s[i * STRIDE + S_Y]];
  console.log(`aside: thrown can at ${at[1].map((v) => v.toFixed(0))}, standing can at ${at[2].map((v) => v.toFixed(0))}`);
  expect(at[1][1]).toBeGreaterThan(at[2][1] - CAN_H * 0.5);
});
