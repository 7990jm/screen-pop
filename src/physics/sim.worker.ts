// The whole simulation runs in this one worker so rigid bodies and (later)
// the fluid step against each other without cross-thread syncing.
import { LfSim } from "./LfSim";
import { Sim, STEP } from "./Sim";
import type { FromSim, ToSim } from "./protocol";

const TICK_MS = 4;
const MAX_CATCH_UP = 0.05;

// Typed by hand: pulling in the webworker lib would retype the DOM globals
// for every other file in the project.
const post = (msg: FromSim, transfer: Transferable[] = []) =>
  (self as unknown as { postMessage(m: FromSim, t: Transferable[]): void }).postMessage(msg, transfer);

let sim: Sim | LfSim;
let shared = true;

/** Publish, and without shared memory also send the result across. */
function publish() {
  sim.publish();
  if (shared) return;
  const frame = sim.snapshot();
  post(frame, [frame.cans.buffer, frame.fluid.buffer, frame.fluidInfo.buffer]);
}
let timer: ReturnType<typeof setInterval> | undefined;
let lastTick = 0;
let debt = 0;
/** Smoothed share of real time spent stepping. */
let load = 0;

function tick() {
  const now = performance.now();
  debt += Math.min(MAX_CATCH_UP, (now - lastTick) / 1000);
  lastTick = now;
  if (debt < STEP) return;
  let steps = 0;
  while (debt >= STEP) {
    sim.step();
    debt -= STEP;
    steps++;
  }
  load += ((performance.now() - now) / (steps * STEP * 1000) - load) * 0.05;
  sim.load = load;
  for (const id of sim.cullEscaped()) post({ type: "gone", id });
  for (const id of sim.takeDrained()) post({ type: "drained", id });
  for (const id of sim.takeStood()) post({ type: "stood", id });
  for (const id of sim.takeTossed()) post({ type: "tossed", id });
  publish();

  // Nothing moving and nothing held: stop burning CPU until the next message.
  if (sim.idle) {
    clearInterval(timer);
    timer = undefined;
  }
}

function wake() {
  if (timer !== undefined) return;
  lastTick = performance.now();
  debt = 0;
  timer = setInterval(tick, TICK_MS);
}


let starting: Promise<void> | undefined;

self.onmessage = async (e: MessageEvent<ToSim>) => {
  const m = e.data;
  if (m.type === "init") {
    // Messages queue behind this, so none is handled before the engine is up.
    starting = (async () => {
      if (m.engine === "lf") {
        await LfSim.ready();
        sim = new LfSim(m);
      } else {
        await Sim.ready();
        sim = new Sim(m);
      }
    })();
    await starting;
    shared = m.shared;
    post({ type: "ready" });
    return;
  }
  await starting;
  sim.handle(m);
  publish();
  wake();
};
