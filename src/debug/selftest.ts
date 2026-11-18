// A scripted run for checking a build without anyone at the trackpad: start
// the app with SCREENPOP_SELFTEST=1 and read the "SELFTEST" lines it prints.
// It also saves pictures of the scene at each stage.
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { CAN_H, CAN_W } from "../physics/protocol";
import type { World } from "../world/World";

const say = (msg: string) => void invoke("diag", { msg: `SELFTEST ${msg}` });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function armSelfTest(world: World, width: number, floor: number) {
  const shot = async (name: string, maxWidth = 1500) => {
    const bytes = await world.capture(maxWidth);
    const path = await invoke<string>("save_shot", { name, bytes: Array.from(bytes) }).catch((e) => String(e));
    say(`shot ${name}: ${path}`);
  };

  // Filming: frames of a scene saved one after another as it plays, to be
  // joined into a video afterwards (`npm run film`). Each frame is taken
  // off the canvases, since the app may not capture the screen itself.
  let filming: { name: string; frame: number } | null = null;
  const film = (name: string) => {
    const mine = (filming = { name, frame: 0 });
    void (async () => {
      while (filming === mine) {
        const bytes = await world.capture(900);
        if (filming !== mine) break;
        await invoke<string>("save_shot", { name: `film-${name}-${String(++mine.frame).padStart(4, "0")}`, bytes: Array.from(bytes) }).catch(() => "");
        await wait(40);
      }
      say(`film ${name}: ${mine.frame} frames`);
    })();
  };
  const cut = () => {
    filming = null;
  };

  void listen("selftest", async () => {
    say(`engine: ${world.engine}`);
    {
      // Is the page being animated at all? A hidden or covered window is not.
      let ticks = 0;
      let on = true;
      const tick = () => {
        ticks++;
        if (on) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      await wait(1000);
      on = false;
      say(`animation frames in one second: ${ticks}, page ${document.visibilityState}`);
    }
    world.ledgesLocked = true;
    world.setLedges([], true);
    // --- looks: a row of cans, one of them swollen, then a pile ---------------
    world.clear();
    await wait(300);
    for (let i = 0; i < 9; i++) world.spawn(width * 0.3 + i * (CAN_W + 14), floor - CAN_H);
    await wait(2500);
    await shot("01-row");
    const middle = world.pick(width * 0.3 + 4 * (CAN_W + 14), floor - CAN_H / 2);
    if (middle) for (let p = 0.1; p <= 1.001; p += 0.1) {
      world.pressurise(middle.id, p);
      await wait(150);
    }
    await wait(1500);
    await shot("02-swollen-in-row");
    for (let i = 0; i < 90; i++) world.spawn(width * 0.2 + (i % 15) * 62, floor - 300 - Math.floor(i / 15) * 150);
    await wait(6000);
    await wait(4000);
    await shot("03-pile");

    // --- every crushed shape, side by side, on a shelf at mid-screen ----------
    world.clear();
    world.setLedges([{ id: 9, x1: 40, x2: width - 40, y: floor - 500 }], true);
    await wait(300);
    for (let i = 0; i < world.crushStyles; i++) world.spawn(width * 0.14 + i * 150, floor - 620, 0, 0, 0, i);
    await wait(2500);
    for (const id of world.ids()) world.forceCrush(id);
    await wait(2000);
    await shot("03b-crushed-styles", 3600);

    // --- the five steps of a crush, for three of the shapes ---------------------
    world.clear();
    await wait(300);
    for (let row = 0; row < 3; row++)
      for (let step = 0; step <= 5; step++) world.spawn(width * 0.1 + (row * 6 + step) * 78, floor - 620, 0, 0, 0, [2, 0, 1][row]);
    await wait(2500);
    world.ids().forEach((id, i) => { if (i % 6 > 0) world.forceCrush(id, (i % 6) / 5); });
    await wait(2000);
    await shot("03c-crush-steps", 3600);
    world.setLedges([], true);

    // --- a swollen can, burst by opening it ----------------------------------
    world.clear();
    await wait(300);
    world.spawn(width * 0.3, floor - 300, 0, 0, 0.9);
    await wait(1800);
    const at = world.newest();
    if (at) world.openAt(at.x, at.y);
    await wait(450);
    await shot("04-burst");
    say(`after burst: cans=${world.count} liquid=${world.liquid.particles}`);
    await wait(5000);
    say(`settled: cans=${world.count} liquid=${world.liquid.particles} base=${world.liquid.base.toFixed(1)}`);
    await shot("05-puddle");
    world.setPlug(true, width / 2);
    await wait(1500);
    await shot("05b-draining");
    await wait(6000);
    world.setPlug(false, width / 2);
    say(`after pulling the plug: liquid=${world.liquid.particles} wet=${world.wet}`);

    // --- a calm can: open, lift by the base so it empties, crush, bin --------
    world.clear();
    await wait(300);
    world.spawn(width * 0.5, floor - 200);
    await wait(1500);
    let can = world.newest();
    if (can) world.openAt(can.x, can.y);
    // Whichever way up it ended, take hold of it near its base.
    const picked = can && world.pick(can.x, can.y);
    const held = picked && { id: picked.id, localX: 0, localY: CAN_H / 2 - 14 };
    if (can && held) {
      world.grab(held, can.x, can.y + 60);
      // Lift it, and take the picture while it is in full flow.
      film("pour");
      let taken = false;
      for (let i = 1; i <= 150; i++) {
        world.drag(can.x, can.y + 60 - Math.min(i, 40) * 12);
        await wait(16);
        if (!taken && (world.newest()?.fill ?? 1) < 0.6) {
          taken = true;
          await shot("06-pour");
        }
        // Two more a moment apart, to see whether the stream holds together.
        if (i === 60) await shot("06b-pour");
        if (i === 75) await shot("06c-pour");
      }
      await wait(1500);
      cut();
      await wait(3000);
      world.release();
      await wait(2500);
    }
    say(`poured: liquid=${world.liquid.particles} (a full can is about ${world.dropsPerCan.toFixed(0)})`);
    can = world.newest();
    const id = can ? world.pick(can.x, can.y)?.id : undefined;
    if (id !== undefined) {
      world.crush(id, 1);
      await wait(600);
      await shot("07-crushed-in-puddle");
      // Throw it straight up off the top of the screen.
      world.grab({ id, localX: 0, localY: 0 }, can!.x, can!.y);
      for (let i = 1; i <= 14; i++) {
        world.drag(can!.x, can!.y - i * 70);
        await wait(16);
      }
      world.release();
      await wait(2500);
    }
    await wait(500);
    say(`after crushing and throwing it up: cans=${world.count} (expected 0)`);
    // An uncrushed can thrown the same way must come back.
    world.spawn(width * 0.4, floor - 200);
    await wait(1500);
    const full = world.newest();
    const fullId = full ? world.pick(full.x, full.y)?.id : undefined;
    if (full && fullId !== undefined) {
      world.grab({ id: fullId, localX: 0, localY: 0 }, full.x, full.y);
      for (let i = 1; i <= 14; i++) {
        world.drag(full.x, full.y - i * 70);
        await wait(16);
      }
      world.release();
      await wait(4500);
    }
    say(`uncrushed can thrown up: cans=${world.count} (expected 1)`);

    // --- ledge, deep liquid with floating cans, tilt, sweep -------------------
    world.setLedges([{ id: 1, x1: width * 0.2, x2: width * 0.6, y: floor - 400 }], true);
    for (let i = 0; i < 6; i++) world.spawn(width * (0.25 + i * 0.06), floor - 700);
    for (let i = 0; i < 5; i++) world.spawn(width * (0.66 + i * 0.05), floor - 300, 0, 0, 0.95);
    await wait(2500);
    say(`on ledge: ${world.heights().filter((y) => y < floor - 400).length} of 6 cans`);
    film("burst-and-flood");
    // Burst the five swollen ones to flood the floor.
    for (let i = 0; i < 5; i++) world.openAt(width * (0.66 + i * 0.05), floor - CAN_H / 2);
    await wait(700);
    await shot("08-chain-burst");
    await wait(7000);
    await shot("09-flooded-with-ledge");
    cut();
    say(`flooded: cans=${world.count} liquid=${world.liquid.particles} base=${world.liquid.base.toFixed(1)} load=${world.liquid.load.toFixed(2)}`);
    say(`cans hanging in mid-air: ${world.heights().filter((y) => y > floor - 380 && y < floor - 190).length} (expected 0)`);
    world.setGravity(2600, 4500);
    await wait(2500);
    await shot("10-tilted");
    world.setGravity(0, 5200);
    world.jolt(900);
    await wait(1500);
    world.setLedges([], true);
    for (let i = 0; i < 30; i++) {
      world.shove(i % 10 < 5 ? 400 : -400);
      if (i % 3 === 0) world.sweep(0.25);
      await wait(60);
    }
    await wait(1500);
    say(`after sweep: cans=${world.count} liquid=${world.liquid.particles} (expected near 0)`);
    // --- the same input events a hand would cause -----------------------------
    // Real trackpad input cannot be synthesised from here, but the events it
    // turns into can, which exercises every handler from the event onward.
    const mouse = (type: string, x: number, y: number, on: EventTarget = window) =>
      on.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true }));
    const stage = document.getElementById("stage")!;
    const stopper = document.getElementById("stopper")!;
    const vortex = document.getElementById("vortex")!;

    // Frame rate with a flooded floor.
    world.clear();
    await wait(300);
    for (let i = 0; i < 8; i++) world.spawn(width * (0.2 + i * 0.08), floor - 300, 0, 0, 0.95);
    await wait(2500);
    for (const at of world.positions()) world.openAt(at.x, at.y);
    await wait(2500);
    let frames = 0;
    const count = () => {
      frames++;
      if (counting) requestAnimationFrame(count);
    };
    let counting = true;
    requestAnimationFrame(count);
    await wait(3000);
    counting = false;
    say(`frame rate flooded (${world.engine}): ${(frames / 3).toFixed(0)} fps with ${world.count} cans, liquid=${world.liquid.particles}`);

    // Does the pool come to rest? Left alone for a while, its surface
    // should stop moving: compare the depth of every column a few times.
    const stillness = async (label: string) => {
      let last = world.surfaceDepths();
      if (!last) {
        // Engines run in the worker report no depths; how fast the fastest
        // particle and can are still moving says the same thing.
        let liquid = 0;
        let fastest = 0;
        for (let k = 0; k < 10; k++) {
          await wait(250);
          const m = world.motion();
          liquid = Math.max(liquid, m.liquid);
          fastest = Math.max(fastest, m.fastest);
        }
        say(`pool at rest ${label} (${world.engine}): fastest particle ${liquid.toFixed(0)} px/s, fastest can ${fastest.toFixed(0)} px/s`);
        return;
      }
      let moved = 0;
      let samples = 0;
      let fastest = 0;
      let which = "";
      let airborne = 0;
      for (let k = 0; k < 10; k++) {
        await wait(250);
        const m = world.motion();
        if (m.fastest > fastest) which = m.which;
        fastest = Math.max(fastest, m.fastest);
        airborne = Math.max(airborne, m.airborne);
        const now = world.surfaceDepths()!;
        for (let c = 0; c < now.length; c++) moved += Math.abs(now[c] - last[c]);
        samples += now.length;
        last = now;
      }
      const depth = last.reduce((sum, d) => sum + d, 0) / last.length;
      say(`pool at rest ${label} (${world.engine}): surface moves ${(moved / samples).toFixed(2)} px per quarter second, mean depth ${depth.toFixed(0)} px, fastest can ${fastest.toFixed(0)} px/s, droplets in the air ${airborne} [${which}]`);
    };
    await wait(6000);
    await stillness("with cans afloat");
    await shot("09b-pool-at-rest");
    world.removeCans();
    await wait(5000);
    await stillness("with no cans");
    await shot("09c-pool-alone");

    // Turn the screen right over, a couple of degrees at a time as the
    // sensor would report it, and see that the liquid goes with it.
    const upright = world.liquid.particles;
    film("turn-right-over");
    for (let deg = 2; deg <= 180; deg += 2) {
      const t = (deg * Math.PI) / 180;
      world.setGravity(Math.sin(t) * 5200, Math.cos(t) * 5200);
      await wait(33);
      if (deg === 44) await shot("11a-turned-45");
      if (deg === 90) await shot("11b-turned-90");
      if (deg === 134) await shot("11c-turned-135");
    }
    await wait(1500);
    await shot("11d-turned-180");
    say(`turned right over (${world.engine}): liquid ${upright} before, ${world.liquid.particles} after`);
    for (let deg = 180; deg >= 0; deg -= 4) {
      const t = (deg * Math.PI) / 180;
      world.setGravity(Math.sin(t) * 5200, Math.cos(t) * 5200);
      await wait(33);
    }
    await wait(2500);
    cut();
    await stillness("after turning over and back");
    // And flipped over all at once, as when the laptop is turned quickly:
    // the liquid should come away and pour, not creep round the edge.
    film("flip-at-once");
    await wait(300);
    world.setGravity(0, -5200);
    let most = 0;
    for (let k = 0; k < 30; k++) {
      await wait(50);
      most = Math.max(most, world.motion().airborne);
    }
    say(`flipped at once (${world.engine}): most droplets in the air ${most}`);
    await shot("12-flipped-at-once");
    world.setGravity(0, 5200);
    await wait(2500);
    cut();
    await shot("11e-back-upright");

    // Drag the stopper out of the drain, then back in.
    const box = stopper.getBoundingClientRect();
    const sx = box.x + box.width / 2;
    const sy = box.y + box.height / 2;
    const pooledBefore = world.pooled;
    mouse("mousedown", sx, sy, stopper);
    for (let i = 1; i <= 10; i++) {
      mouse("mousemove", sx + i * 14, sy - i * 10);
      await wait(16);
    }
    mouse("mouseup", sx + 140, sy - 100);
    await wait(1800);
    say(`stopper dragged out: whirlpool ${vortex.hidden ? "hidden" : `shown, ${vortex.style.width} wide`}, draining=${world.wet}`);
    await wait(11000);
    say(`after draining by drag: ${((world.pooled / Math.max(1, pooledBefore)) * 100).toFixed(1)}% of the pool is left`);
    const out = stopper.getBoundingClientRect();
    mouse("mousedown", out.x + out.width / 2, out.y + out.height / 2, stopper);
    mouse("mousemove", sx, sy);
    mouse("mouseup", sx, sy);
    await wait(600);
    const back = stopper.getBoundingClientRect();
    say(`stopper dragged back: ${Math.abs(back.x + back.width / 2 - sx) < 4 ? "seated in the drain" : "NOT seated"}`);

    // Force-click an empty can: press, then harder.
    world.clear();
    await wait(300);
    world.spawn(width * 0.5, floor - 200);
    await wait(1800);
    const target = world.newest()!;
    const targetId = world.pick(target.x, target.y)!.id;
    world.emptyCan(targetId);
    mouse("mousedown", target.x, target.y, stage);
    for (const force of [1.4, 1.9, 2.4, 3]) {
      window.dispatchEvent(Object.assign(new Event("webkitmouseforcechanged"), { webkitForce: force }));
      await wait(120);
    }
    mouse("mouseup", target.x, target.y);
    say(`force click: crushed=${world.newest()?.crushed.toFixed(2)} (expected 1.00)`);

    // Three fingers dragged left and right.
    for (let i = 0; i < 20; i++) world.spawn(width * (0.15 + i * 0.035), floor - 250);
    await wait(2500);
    const before = world.count;
    for (let i = 0; i < 240; i++) {
      await emit("fingers", { n: 3, x: 0.5 + 0.35 * Math.sin(i / 6), y: 0.5 });
      await wait(16);
    }
    await emit("fingers", { n: 0, x: 0, y: 0 });
    await wait(1200);
    say(`three-finger drag: cans ${before} -> ${world.count}`);

    world.clear();
    world.ledgesLocked = false;
    say("done");
  });
}
