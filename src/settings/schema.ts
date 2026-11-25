// User preferences, shared by the overlay and the settings window. Both
// windows keep a copy; whichever changes one saves it and announces it.
import { emit, listen } from "@tauri-apps/api/event";

export const ACTIONS = ["summon", "fizzy", "drain", "clear", "panic"] as const;
export type Action = (typeof ACTIONS)[number];
/** How easily a hit on the laptop counts as a slap: 0 is off, 1 needs a
 *  hard blow, 3 is the default, 5 reacts to typing. */
export type SlapLevel = 0 | 1 | 2 | 3 | 4 | 5;

export type Settings = {
  /** How hard the laptop must be hit to drop cans. */
  slapLevel: SlapLevel;
  /** Wiggle the cursor to summon a can. */
  shakeSummon: boolean;
  haptics: boolean;
  /** Master volume, 0 to 1. */
  volume: number;
  /** Tilting the laptop tilts gravity. */
  tilt: boolean;
  /** For Macs whose sensor reads left and right the other way round. */
  tiltFlip: boolean;
  /** Hitting the laptop makes everything on screen jump. */
  deviceJolt: boolean;
  /** Cans and liquid rest on other apps' windows. */
  windowLedges: boolean;
  /** Switching desktops makes everything slide. */
  spaceInertia: boolean;
  /** Gravity strength as a multiple of the default. */
  gravity: number;
  /** Liquid in a can, as a multiple of what its outline would hold. */
  drinkVolume: number;
  /** How hard a burst can flies, as a multiple of the default. */
  burstPower: number;
  /** Liquid slowly disappears by itself. */
  evaporation: boolean;
  /** Which liquid solver runs: "cpu" is the Position Based Fluids one,
   *  "gpu" the MLS-MPM one with far finer liquid (needs WebGPU). */
  /** "lf": LiquidFun (Box2D), which runs the cans and the liquid together, the default. "pool": height-field water with droplets. "flip": FLIP particles (GPU). "gpu": the earlier MLS-MPM solver. "cpu":
   *  the PBF solver, used where WebGPU is missing. */
  fluidEngine: "lf" | "pool" | "flip" | "cpu" | "gpu";
  /** How the liquid is drawn: clear and tinted by the drink (the default), clear water, or the drinks' full colours. */
  liquidLook: "cloudy" | "glass" | "water" | "drink";
  /** Marks settings saved since the GPU liquid became the default. */
  engineDefault: number;
  /** Oldest cans are cleared away beyond this many. */
  maxCans: number;
  /** The user's own picture printed on every can (a JPEG data URL), or "". */
  canImage: string;
  /** Key combination per action, e.g. "Control+Alt+KeyE"; empty for none. */
  shortcuts: Record<Action, string>;
};

export const DEFAULTS: Settings = {
  slapLevel: 3,
  shakeSummon: true,
  haptics: true,
  volume: 0.8,
  tilt: true,
  tiltFlip: false,
  deviceJolt: true,
  windowLedges: true,
  spaceInertia: true,
  gravity: 1,
  drinkVolume: 7,
  burstPower: 1,
  evaporation: false,
  fluidEngine: "lf",
  liquidLook: "cloudy",
  engineDefault: 6,
  maxCans: 200,
  canImage: "",
  shortcuts: {
    summon: "Control+Alt+KeyE",
    fizzy: "Control+Alt+KeyR",
    drain: "Control+Alt+KeyD",
    clear: "Control+Alt+KeyC",
    panic: "Control+Alt+KeyH",
  },
};

const KEY = "screenpop.settings";
const CHANGED = "settings-changed";

function read(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Settings>;
    // Sensitivity used to be a name ("low", "mid", …); start those over at the default.
    if (typeof saved.slapLevel !== "number") delete saved.slapLevel;
    // A cap below the slider's least (a later build saved 1, for one toy at a
    // time) made each new can fade the last one; start it over.
    if (typeof saved.maxCans === "number" && saved.maxCans < 20) delete saved.maxCans;
    // The GPU liquid became the default (the CPU one bogs down once much
    // has been poured); a choice saved before that is started over once.
    if (((saved as { engineDefault?: number }).engineDefault ?? 0) < 6) {
      delete saved.fluidEngine;
      delete saved.liquidLook;
      delete (saved as { engineDefault?: number }).engineDefault;
    }
    return { ...DEFAULTS, ...saved, shortcuts: { ...DEFAULTS.shortcuts, ...saved.shortcuts } };
  } catch {
    return structuredClone(DEFAULTS);
  }
}

/** The live preferences. Read fields directly; change them with `update`. */
export const settings: Settings = read();

const watchers: (() => void)[] = [];

/** Change some preferences, save them, and tell the other window. */
export function update(patch: Partial<Settings>) {
  Object.assign(settings, patch);
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // Still applies for this session; it just will not survive a restart.
  }
  for (const w of watchers) w();
  void emit(CHANGED, settings);
}

/** Run `fn` now and again whenever preferences change in either window. */
export function watch(fn: () => void) {
  watchers.push(fn);
  fn();
}

void listen<Settings>(CHANGED, ({ payload }) => {
  if (JSON.stringify(payload) === JSON.stringify(settings)) return;
  Object.assign(settings, payload);
  for (const w of watchers) w();
});
