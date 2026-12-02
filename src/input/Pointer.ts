import { CRUSH_STEPS, crushStage } from "../world/Can";
import { tick } from "./haptics";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { World } from "../world/World";

/** Click-drag to hold a can by the point that was clicked; letting go throws
 *  it with whatever velocity the hand gave it. Shaking it while held builds
 *  pressure (see World). */
export function attachPointer(target: HTMLElement, world: World) {
  let holding = false;
  let heldId: number | null = null;
  let down = { x: 0, y: 0 };
  // Once the cursor has travelled this far the press is a drag, and pressing
  // harder no longer crushes.
  const DRAG_SLOP = 4;
  let dragging = false;

  target.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    // Can badminton: a click on the can coming back hits it.
    if (world.rallyHit(e.clientX, e.clientY)) return;
    const pick = world.pick(e.clientX, e.clientY);
    if (!pick) return;
    holding = true;
    heldId = pick.id;
    fewest = fingers > 0 ? fingers : Infinity;
    down = { x: e.clientX, y: e.clientY };
    dragging = false;
    // Keep the overlay interactive even if the cursor outruns the can.
    void invoke("set_drag_lock", { locked: true });
    world.grab(pick, e.clientX, e.clientY);
  });

  // While a can is held, putting one more finger on the trackpad cracks
  // its tab: hold with one finger, tap with another. The count is compared
  // with the fewest fingers seen during this hold, so it does not matter
  // whether the click itself was made with one finger or two.
  let fingers = 0;
  let fewest = Infinity;
  void listen<{ n: number }>("fingers", ({ payload: { n } }) => {
    const before = fingers;
    fingers = n;
    if (!holding || heldId === null) return;
    if (n > 0) fewest = Math.min(fewest, n);
    if (n > before && n > fewest && n < 3) world.open(heldId);
  });

  // Two-finger tap (right click) cracks the tab.
  target.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    world.openAt(e.clientX, e.clientY);
  });

  // Force click: pressing harder on an empty can crushes it further. The
  // trackpad reports 1 at a normal click and about 3 at full force.
  let lastForce = 0;
  let lastTick = 0;
  addEventListener("webkitmouseforcewillbegin", (e) => e.preventDefault());
  addEventListener("webkitmouseforcechanged", (e) => {
    if (!holding || dragging || heldId === null) return;
    const force = (e as MouseEvent & { webkitForce?: number }).webkitForce ?? 0;
    // In five steps, each needing a harder press than the last.
    const stage = crushStage(force);
    // Texture while pressing: a light click for every bit more force, so
    // the metal is felt giving way between the louder steps (드르륵).
    if (world.crushableNow(heldId)) {
      const now = performance.now();
      if (force > lastForce + 0.08 && now - lastTick > 28) {
        tick(force > 2 ? 4 : 3);
        lastTick = now;
        lastForce = force;
      } else if (force < lastForce - 0.2) {
        lastForce = force;
      }
    }
    if (stage > 0) world.crush(heldId, stage / CRUSH_STEPS);
  });
  // Without a force trackpad, each double-click crushes one notch.
  target.addEventListener("dblclick", (e) => {
    const pick = world.pick(e.clientX, e.clientY);
    if (pick) world.crushStep(pick.id);
  });

  addEventListener("mousemove", (e) => {
    if (!holding) return;
    if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > DRAG_SLOP) dragging = true;
    world.drag(e.clientX, e.clientY);
  });

  const drop = () => {
    if (!holding) return;
    holding = false;
    lastForce = 0;
    heldId = null;
    world.release();
    void invoke("set_drag_lock", { locked: false });
  };
  addEventListener("mouseup", drop);
  addEventListener("blur", drop);
}
