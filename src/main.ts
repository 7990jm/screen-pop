import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { drainSound, sfx } from "./audio/AudioBus";
import { hudRect, report, startHud } from "./debug/Hud";
import { armSelfTest } from "./debug/selftest";
import { attachPointer } from "./input/Pointer";
import { DEFAULT_GRAVITY } from "./physics/protocol";
import { settings, update, watch, type SlapLevel } from "./settings/schema";
import { bump, readStats } from "./settings/stats";
import { ledgesFrom, type Win } from "./world/windowEdges";
import { MpmFluid } from "./gpu/MpmFluid";
import type { LiquidEngine } from "./gpu/MpmFluid";
import { PoolFluid } from "./gpu/PoolFluid";
import { BRANDS } from "./render/CanMesh";
import { World, type Rect } from "./world/World";
import { setCustomLabel } from "./render/CanMesh";

/** This overlay's display: where it sits on the desktop, whether it is the
 *  main one, and its usable area (below the menu bar, above the Dock). */
type Layout = { x: number; y: number; primary: boolean; width: number; height: number; top: number; floor: number };

const SUMMON_REPEAT_MS = 110;
/** Pressure a can summoned "pre-shaken" starts with. */
const FIZZY = 0.8;

/** Weakest hit (g) that counts as a slap at each sensitivity, 0 (off) to 5.
 *  Typing on the built-in keyboard reaches roughly 0.15 to 0.3 g, so the
 *  top step, which is as low as the detector reports, reacts to typing. */
const SLAP_FROM = [Infinity, 2.0, 1.4, 0.9, 0.4, 0.12];
const SLAP_LABEL = ["끔", "1 (아주 세게 쳐야)", "2", "3 (기본)", "4", "5 (타자만 쳐도)"];
/** How much harder (g) each extra can costs, up to the cap. */
const SLAP_PER_CAN = 0.3;
const SLAP_MAX_CANS = 1;
/** Slaps harder than this drop some pre-shaken cans. */
const SLAP_FIZZY_FROM = 1.2;

/** Tilt smaller than this is treated as a level desk. */
const TILT_DEADZONE = (3 * Math.PI) / 180;
/** Gravity (g) the sensor must see across the screen to trust its direction. */
const TILT_MIN_G = 0.3;
/** Only bother the simulation when the tilt has changed this much. */
const TILT_STEP = (1 * Math.PI) / 180;

/** Three-finger sweep: sideways speed (px/s) given to everything per full
 *  trackpad width of finger travel, and the share cleared per width. */
const SWEEP_PUSH = 9000;
const SWEEP_CLEARS = 0.1;
/** Finger travel is banked until it adds up to this much before clearing. */
const SWEEP_CHUNK = 0.25;
/** Sideways speed (px/s) everything gets when the desktop is switched. */
const SPACE_SHOVE = 2600;
/** Share of the liquid that evaporates each second when that is turned on. */
const EVAPORATION = 0.03;
/** Spin (rad/s) given to a can per pixel of two-finger scroll. */
const SCROLL_TWIST = 0.05;

// Surface script errors in the dev terminal; the overlay has no console.
for (const level of ["error", "warn"] as const) {
  const original = console[level];
  console[level] = (...args: unknown[]) => {
    original(...args);
    void invoke("diag", { msg: `console.${level}: ${args.map(String).join(" ").slice(0, 600)}` });
  };
}
addEventListener("error", (e) => void invoke("diag", { msg: `JS error: ${e.message} @ ${e.filename}:${e.lineno}` }));
addEventListener("unhandledrejection", (e) => void invoke("diag", { msg: `JS rejection: ${String(e.reason)}` }));

const canvas = document.getElementById("stage") as HTMLCanvasElement;
const hud = document.getElementById("hud") as HTMLDivElement;
const guide = document.getElementById("guide") as HTMLDivElement;
const tutorial = document.getElementById("tutorial") as HTMLDivElement;
const drain = document.getElementById("drain") as HTMLDivElement;
const stopper = document.getElementById("stopper") as HTMLDivElement;
const vortex = document.getElementById("vortex") as HTMLDivElement;

const rectOf = (el: HTMLElement): Rect[] => {
  if (el.hidden) return [];
  const b = el.getBoundingClientRect();
  return [{ x: b.x, y: b.y, w: b.width, h: b.height }];
};

async function boot() {
  let layout = await invoke<Layout>("layout");
  // The liquid engine is chosen once, at start-up; changing it in the
  // settings restarts the overlay. "lf" is LiquidFun, which runs the cans
  // as well as the liquid; the others keep Rapier for the cans.
  const wanted = (await invoke<string | null>("engine_override")) ?? settings.fluidEngine;
  const world = new World(canvas, { width: layout.width, floor: layout.floor }, undefined, wanted === "lf" ? "lf" : "rapier");

  // The liquid engine is chosen once, at start-up; changing it in the
  // settings restarts the overlay.
  if (wanted !== "cpu" && wanted !== "lf") {
    const palette = BRANDS.flatMap((b) => [((b.drink >> 16) & 255) / 255, ((b.drink >> 8) & 255) / 255, (b.drink & 255) / 255]);
    // "pool": height-field water with droplets (the default). "flip" and
    // "gpu" are the particle solvers, which need WebGPU.
    const engine: LiquidEngine | null = wanted === "flip" || wanted === "gpu"
      ? await MpmFluid.create(layout.width, layout.floor, palette, wanted === "flip" ? "flip" : "mpm").catch(() => null)
      : await PoolFluid.create(layout.width, layout.floor, palette);
    if (engine) {
      canvas.after(engine.canvas);
      world.useGpu(engine);
      addEventListener("resize", () => engine.resize());
    }
  }
  void invoke("diag", { msg: `liquid engine: ${world.engine}${wanted !== "cpu" && world.engine === "cpu" ? " (GPU not available here)" : ""}` });
  let engineAtStart = settings.fluidEngine;
  world.extraRegions = () => [...hudRect(), ...rectOf(guide), ...rectOf(tutorial), ...rectOf(stopper)];
  attachPointer(canvas, world);
  const LOOKS = { drink: 0, water: 1, glass: 2, cloudy: 3 } as const;
  let lookOverride: string | null = null;
  const applyLook = () => world.setLook(LOOKS[(lookOverride ?? settings.liquidLook) as keyof typeof LOOKS] ?? 3);
  void invoke<string | null>("look_override").then((v) => { lookOverride = v; applyLook(); });
  setInterval(applyLook, 1000);
  // For trying the liquid out: fill the floor to half the screen's height,
  // or as deep as the engine can manage (tray menu, or SCREENPOP_FILL=1).
  const fill = () => void invoke("diag", { msg: `filled to ${world.fill(layout.floor / 2).toFixed(0)} px of ${(layout.floor / 2).toFixed(0)} asked` });
  void listen("fill", fill);
  // How still the liquid is (SCREENPOP_FILL runs only), for tuning it.
  void invoke<boolean>("start_filled").then((yes) => {
    if (yes) setInterval(() => { const m = world.motion(); void invoke("diag", { msg: `stillness: ${world.liquid.particles - m.still} live + ${m.still} frozen dots, depth ${m.depth.toFixed(0)} px, live mean ${(m.mean * world.liquid.particles / Math.max(1, world.liquid.particles - m.still)).toFixed(1)} px/s, fastest ${m.liquid.toFixed(0)} px/s, load ${world.liquid.load.toFixed(2)}` }); }, 5000);
  });
  void invoke<boolean>("start_filled").then((yes) => { if (yes) setTimeout(fill, 1500); });
  startHud(hud, () => world.invalidate());

  // --- first-run guide ------------------------------------------------------
  const showGuide = (show: boolean) => {
    guide.hidden = !show;
    world.invalidate();
  };
  document.getElementById("guide-close")!.addEventListener("click", () => {
    localStorage.setItem("screenpop.guideSeen", "1");
    showGuide(false);
  });
  // --- first-run tutorial (docs, #tutorial) --------------------------------
  // Shown once, the first time the app runs; finishing or skipping it is
  // remembered on this computer, so it never comes back by itself. The
  // settings window's "tutorial again" button starts it over.
  const TUT_DONE = "screenpop.tutorialDone";
  const steps: { wait: string; title: string; text: string }[] = [
    { wait: "spawn", title: "캔 부르기", text: "커서를 좌우로 빠르게 흔들어 보세요. (단축키 ⌃⌥E, 또는 맥북을 톡 쳐도 돼요)" },
    { wait: "throw", title: "잡아서 던지기", text: "캔을 클릭한 채 끌다가 휙 놓아 보세요." },
    { wait: "stood", title: "던져 세우기", text: "캔을 잡고 동그랗게 휙휙 돌리다가 놓아 보세요. 똑바로 서면 성공! 선 캔 위에 올려 탑도 쌓을 수 있어요." },
    { wait: "rally", title: "흔들어서 따기", text: "캔을 잡고 세게 흔들어 빨갛게 부풀린 뒤, 캔 위에서 두 손가락으로 탭해 따 보세요. 캔이 화면 안쪽으로 날아가요!" },
    { wait: "hit", title: "배드민턴", text: "날아갔던 캔이 다시 다가오면 클릭해서 받아치세요. 칠 때마다 빨라지고, 점수판에 연속 횟수와 최고 기록이 떠요." },
  ];
  let step = -1;
  const showStep = () => {
    if (step >= steps.length) {
      localStorage.setItem(TUT_DONE, "1");
      tutorial.hidden = true;
      world.invalidate();
      return;
    }
    const s = steps[step];
    document.getElementById("tut-step")!.textContent = `튜토리얼 ${step + 1} / ${steps.length}`;
    document.getElementById("tut-title")!.textContent = s.title;
    document.getElementById("tut-text")!.textContent = s.text;
    document.getElementById("tut-next")!.textContent = step === steps.length - 1 ? "마치기" : "건너뛰기";
    tutorial.hidden = false;
    world.invalidate();
  };
  const startTutorial = () => { step = 0; showStep(); };
  world.onTutorial = (what) => {
    if (step < 0 || step >= steps.length || steps[step].wait !== what) return;
    const text = document.getElementById("tut-text")!;
    text.innerHTML = `<span class="done">좋아요!</span> ${text.textContent}`;
    const was = step;
    setTimeout(() => { if (step === was) { step++; showStep(); } }, 1200);
  };
  document.getElementById("tut-next")!.addEventListener("click", () => { step++; showStep(); });
  document.getElementById("tut-end")!.addEventListener("click", () => { step = steps.length; showStep(); });
  void listen("tutorial", () => layout.primary && startTutorial());
  // Only the main display shows it, only the first time.
  if (layout.primary && localStorage.getItem(TUT_DONE) === null) startTutorial();
  void listen("guide", () => layout.primary && showGuide(guide.hidden !== false));
  void listen("toggle-hud", () => {
    hud.hidden = !hud.hidden;
    world.invalidate();
  });

  // --- cursor and summoning -------------------------------------------------
  // `inside` is whether the cursor is on this overlay's display; with more
  // than one display, only that one answers a summon.
  let cursor = { x: layout.width / 2, y: layout.height / 3, inside: layout.primary };
  let cursorEvents = 0;
  void listen<typeof cursor>("cursor", ({ payload }) => {
    cursor = payload;
    cursorEvents++;
  });
  setInterval(() => {
    if (cursorEvents) report("① 커서 스트림", "ok", `${cursorEvents} Hz · 캔 ${world.count}개`);
    cursorEvents = 0;
  }, 1000);

  const summon = (x: number, y: number, pressure = 0) =>
    world.spawn(x, y, (Math.random() - 0.5) * 300, -200, pressure);

  // Holding a summon shortcut keeps pouring cans out of the cursor.
  let repeat: ReturnType<typeof setInterval> | undefined;
  const holdToSummon = (event: string, pressure: number) =>
    void listen<boolean>(event, ({ payload: pressed }) => {
      clearInterval(repeat);
      if (!pressed || !cursor.inside) return;
      summon(cursor.x, cursor.y, pressure);
      repeat = setInterval(() => summon(cursor.x, cursor.y, pressure), SUMMON_REPEAT_MS);
    });
  holdToSummon("summon", 0);
  holdToSummon("fizzy", FIZZY);
  void listen<{ x: number; y: number }>("summon-at", ({ payload }) => summon(payload.x, payload.y));
  void listen("clear", () => world.clear());
  setInterval(() => {
    if (settings.evaporation && world.wet) world.dry(EVAPORATION);
  }, 1000);

  // Two-finger scroll over a can turns it.
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    world.twistAt(e.clientX, e.clientY, e.deltaY * SCROLL_TWIST);
  }, { passive: false });

  // --- slaps ----------------------------------------------------------------
  // Hitting the laptop rains cans from the top of the screen and makes the
  // ones already there jump.
  const showSlap = (last = "") => {
    const from = SLAP_FROM[settings.slapLevel];
    report("⑧ 때리기", "ok", `민감도 ${SLAP_LABEL[settings.slapLevel]}${Number.isFinite(from) ? ` (${from}g 이상)` : ""}${last}`);
  };
  void listen<string>("slap-level", ({ payload }) => {
    const level = Number(payload);
    if (Number.isInteger(level) && level >= 0 && level < SLAP_FROM.length) update({ slapLevel: level as SlapLevel });
  });
  void listen<{ a: number }>("slap", ({ payload: { a } }) => {
    const from = SLAP_FROM[settings.slapLevel];
    if (a < from) {
      showSlap(` · 무시됨 ${a.toFixed(2)}g`);
      return;
    }
    // Every display jumps, but the cans only rain where the cursor is.
    const n = cursor.inside ? Math.min(SLAP_MAX_CANS, 1 + Math.floor((a - from) / SLAP_PER_CAN)) : 0;
    for (let i = 0; i < n; i++) {
      const fizzy = a > SLAP_FIZZY_FROM && Math.random() < 0.4;
      world.spawn(80 + Math.random() * (world.width - 160), -100 - i * 170, (Math.random() - 0.5) * 200, 400, fizzy ? FIZZY : 0);
    }
    if (settings.deviceJolt) world.jolt(250 + 900 * Math.min(1, a));
    if (cursor.inside) {
      sfx.thud();
      bump("slaps");
    }
    showSlap(` · ${readStats().today.slaps}회째 ${a.toFixed(2)}g → 캔 ${n}개`);
  });
  void listen<string>("motion-unavailable", ({ payload }) => report("⑧ 때리기", "bad", payload));

  // --- tilt -----------------------------------------------------------------
  // Tilting the laptop sideways tilts gravity with it.
  let roll = 0;
  const applyGravity = () => {
    const g = DEFAULT_GRAVITY * settings.gravity;
    world.setGravity(Math.sin(roll) * g, Math.cos(roll) * g);
  };
  void listen<{ x: number; y: number; z: number }>("gravity", ({ payload: g }) => {
    // Which way is down across the screen. The sensor sits in the base: x
    // runs left to right and z up through the keyboard, so the pair gives
    // the full turn, including the laptop stood on its side (90°) or held
    // upside down (180°). With the base on end (neither axis sees much
    // gravity) the direction is not known, and the last one is kept.
    if (settings.tilt && Math.hypot(g.x, g.z) < TILT_MIN_G) return;
    let next = settings.tilt ? Math.atan2(g.x, -g.z) * (settings.tiltFlip ? -1 : 1) : 0;
    next = Math.abs(next) < TILT_DEADZONE ? 0 : Math.sign(next) * (Math.abs(next) - TILT_DEADZONE);
    if (Math.abs(next - roll) < TILT_STEP && (next !== 0 || roll === 0)) return;
    roll = next;
    applyGravity();
    report("⑧ 기울기", "ok", `${((roll * 180) / Math.PI).toFixed(0)}°`);
  });

  // --- the drain plug ---------------------------------------------------------
  // A bathtub drain in the middle of the floor. Drag the stopper out and the
  // drink runs down the hole, a whirlpool forming over it; drag it back in
  // and the drink stays.
  const STOPPER_FREE = 34;
  const STOPPER_SNAP = 46;
  let unplugged = false;
  let gurgling: ReturnType<typeof setInterval> | undefined;
  const hole = () => ({ x: layout.width / 2, y: layout.floor });
  const moveStopper = (cx: number, bottom: number) => {
    stopper.style.left = `${cx - stopper.offsetWidth / 2}px`;
    stopper.style.top = `${bottom - stopper.offsetHeight}px`;
    world.invalidate();
  };
  /** Particles a second down the drain at which it is at its loudest. (Measured: about 700 from a deep pool, 60 at the last.) */
  const DRAIN_FULL = 500;
  const setPlug = (open: boolean) => {
    if (open === unplugged) return;
    unplugged = open;
    world.setPlug(open, hole().x);
    clearInterval(gurgling);
    drainSound.stop();
    if (!open) return;
    // The drain sound (if one has been supplied) lasts as long as there is
    // liquid going down.
    let flowing = false;
    const follow = () => {
      if (world.wet && !flowing) drainSound.start();
      if (!world.wet && flowing) {
        drainSound.stop();
        sfx.gurgle();
      }
      flowing = world.wet;
      // Louder the more is going down. (Not every engine counts it.)
      const rate = world.liquid.draining;
      if (flowing && rate >= 0) drainSound.level(rate / DRAIN_FULL);
    };
    follow();
    gurgling = setInterval(follow, 200);
  };
  /** Let go of the stopper at `cx`: into the hole if it is close, else it
   *  drops to the floor where it is. */
  const settleStopper = (cx: number) => {
    const home = Math.abs(cx - hole().x) < STOPPER_SNAP;
    stopper.classList.add("settling");
    moveStopper(home ? hole().x : Math.min(layout.width - 40, Math.max(40, cx)), hole().y + (home ? 3 : 0));
    setTimeout(() => stopper.classList.remove("settling"), 260);
    setPlug(!home);
  };
  const placeDrain = () => {
    drain.style.left = `${hole().x - drain.offsetWidth / 2}px`;
    drain.style.top = `${hole().y - drain.offsetHeight}px`;
    moveStopper(unplugged ? hole().x + 120 : hole().x, hole().y + (unplugged ? 0 : 3));
  };
  let grip: { dx: number; dy: number } | null = null;
  stopper.addEventListener("mousedown", (e) => {
    const box = stopper.getBoundingClientRect();
    grip = { dx: e.clientX - (box.x + box.width / 2), dy: e.clientY - box.bottom };
    stopper.classList.add("held");
    void invoke("set_drag_lock", { locked: true });
    e.preventDefault();
  });
  addEventListener("mousemove", (e) => {
    if (!grip) return;
    const cx = e.clientX - grip.dx;
    const bottom = Math.min(hole().y + 3, e.clientY - grip.dy);
    moveStopper(cx, bottom);
    // It comes free once it is lifted or dragged clear of the hole.
    if (Math.hypot(cx - hole().x, bottom - hole().y) > STOPPER_FREE) setPlug(true);
  });
  addEventListener("mouseup", () => {
    if (!grip) return;
    const box = stopper.getBoundingClientRect();
    grip = null;
    stopper.classList.remove("held");
    void invoke("set_drag_lock", { locked: false });
    settleStopper(box.x + box.width / 2);
  });
  placeDrain();
  // The shortcut does the same without the mouse.
  void listen("drain", () => settleStopper(unplugged ? hole().x : hole().x + 120));

  // The whirlpool sits on the liquid's surface above the open drain and
  // grows with the depth of liquid left to go down.
  setInterval(() => {
    const surface = world.liquid.funnel;
    const depth = unplugged && surface >= 0 ? hole().y - surface : 0;
    vortex.hidden = depth < 5;
    if (vortex.hidden) return;
    const size = Math.min(240, Math.max(80, depth * 1.7));
    vortex.style.width = vortex.style.height = `${size}px`;
    vortex.style.left = `${hole().x - size / 2}px`;
    // It sits in the dip over the hole, a little below the level around it.
    vortex.style.top = `${Math.min(hole().y - size * 0.2, surface + depth * 0.35) - size / 2}px`;
  }, 50);

  world.onBinned = () => bump("binned");

  // --- three-finger sweep and desktop switches ------------------------------
  // Three fingers dragged left and right shake everything like a tray, and
  // the longer the shaking goes on the more of it is cleared away.
  let lastX: number | null = null;
  let banked = 0;
  let lastSwipe = { at: 0, direction: 0 };
  void listen<{ n: number; x: number }>("fingers", ({ payload }) => {
    if (payload.n < 3) {
      lastX = null;
      banked = 0;
      return;
    }
    if (lastX !== null) {
      const dx = payload.x - lastX;
      if (dx !== 0) lastSwipe = { at: performance.now(), direction: Math.sign(dx) };
      if (payload.n === 3) {
        world.shove(dx * SWEEP_PUSH);
        banked += Math.abs(dx);
        if (banked >= SWEEP_CHUNK) {
          world.sweep(SWEEP_CLEARS * banked);
          banked = 0;
        }
      }
    }
    lastX = payload.x;
  });
  // Arriving on another desktop, everything keeps sliding the way the
  // desktops moved (the way the fingers went), as if carried along.
  void listen("space-changed", () => {
    if (!settings.spaceInertia) return;
    const recent = performance.now() - lastSwipe.at < 800 ? lastSwipe.direction : 0;
    world.shove((recent || (Math.random() < 0.5 ? -1 : 1)) * SPACE_SHOVE);
  });

  // --- other apps' windows --------------------------------------------------
  let windows: Win[] = [];
  // Windows are reported in desktop coordinates; shift them into this display's.
  const applyLedges = () =>
    world.setLedges(
      settings.windowLedges
        ? ledgesFrom(
            windows.map((w) => ({ ...w, x: w.x - layout.x, y: w.y - layout.y })),
            { width: layout.width, top: layout.top, floor: layout.floor },
          )
        : [],
    );
  void listen<Win[]>("windows", ({ payload }) => {
    windows = payload;
    applyLedges();
  });
  windows = await invoke<Win[]>("list_windows");

  addEventListener("resize", async () => {
    layout = await invoke<Layout>("layout");
    world.setBounds({ width: layout.width, floor: layout.floor });
    placeDrain();
    if (unplugged) world.setPlug(true, hole().x);
    applyLedges();
  });

  // --- preferences ----------------------------------------------------------
  let shownImage = "";
  watch(() => {
    if (settings.fluidEngine !== engineAtStart) {
      engineAtStart = settings.fluidEngine;
      location.reload();
      return;
    }
    void invoke("set_shake_summon", { enabled: settings.shakeSummon });
    applyGravity();
    // The user's own picture on the cans, when it changes.
    if (settings.canImage !== shownImage) {
      shownImage = settings.canImage;
      void setCustomLabel(shownImage).then(() => world.relabel());
    }
    applyLedges();
    showSlap();
  });
  const failed = await invoke<Record<string, string>>("set_shortcuts", { shortcuts: settings.shortcuts });
  for (const [action, why] of Object.entries(failed)) void invoke("diag", { msg: `shortcut ${action}: ${why}` });

  if (layout.primary) for (let i = -1; i <= 1; i++) world.spawn(layout.width / 2 + i * 110, layout.floor - 400);

  // Which graphics paths this webview offers, for choosing the liquid engine.
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  const adapter = gpu ? await gpu.requestAdapter().catch(() => null) : null;
  void invoke("diag", { msg: `graphics: WebGPU ${gpu ? (adapter ? "available" : "present but no adapter") : "absent"}, cores ${navigator.hardwareConcurrency}` });
  armSelfTest(world, layout.width, layout.floor);
}

void boot();
