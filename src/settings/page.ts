// The settings window. Every control writes straight to the shared
// preferences; the overlay picks the change up immediately.
import { invoke } from "@tauri-apps/api/core";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import { ACTIONS, DEFAULTS, settings, update, watch, type Action, type Settings } from "./schema";
import { readStats, STATS, type Stat } from "./stats";

const app = document.getElementById("app")!;

type Flag = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];
type Amount = { [K in keyof Settings]: Settings[K] extends number ? K : never }[keyof Settings];

/** Controls re-read their value from the preferences when asked. */
const refreshers: (() => void)[] = [];

/** Create an element, set some of its properties, and add children. The
 *  properties are loosely typed: spelling out every element's own type
 *  makes the compiler give up. */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: (Node | string)[]) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

function row(label: string, hint: string, control: Node) {
  const text = el("span", {}, label);
  if (hint) text.append(el("small", {}, hint));
  return el("div", { className: "row" }, text, control);
}

function toggle(key: Flag, label: string, hint = "") {
  const box = el("input", { type: "checkbox" });
  box.addEventListener("change", () => update({ [key]: box.checked }));
  refreshers.push(() => (box.checked = settings[key]));
  return row(label, hint, box);
}

function slider(key: Amount, label: string, min: number, max: number, step: number, show: (v: number) => string, hint = "") {
  const input = el("input", { type: "range", min: String(min), max: String(max), step: String(step) });
  const out = el("output");
  input.addEventListener("input", () => update({ [key]: Number(input.value) }));
  refreshers.push(() => {
    input.value = String(settings[key]);
    out.textContent = show(settings[key]);
  });
  return row(label, hint, el("span", {}, input, out));
}

/** The user's own picture for the cans. Any image works; it is cropped to
 *  the can wall (about 0.73 wide to 1 tall, e.g. 1024 x 1400 px) and kept
 *  small (JPEG, at most that size). */
function canPicture() {
  const file = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp" });
  const clear = el("button", { type: "button", textContent: "기본으로" });
  const preview = el("img", {});
  Object.assign(preview.style, { width: "36px", height: "50px", objectFit: "cover", borderRadius: "4px", verticalAlign: "middle" });
  file.addEventListener("change", async () => {
    const f = file.files?.[0];
    if (!f) return;
    const img = new Image();
    img.src = URL.createObjectURL(f);
    await img.decode();
    const W = 1024, H = 1400;
    let sw = img.width, sh = img.height;
    if (sw / sh > W / H) sw = sh * (W / H);
    else sh = sw * (H / W);
    const scale = Math.min(1, W / sw);
    const c = document.createElement("canvas");
    c.width = Math.round(sw * scale);
    c.height = Math.round(sh * scale);
    c.getContext("2d")!.drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, 0, 0, c.width, c.height);
    URL.revokeObjectURL(img.src);
    update({ canImage: c.toDataURL("image/jpeg", 0.88) });
  });
  clear.addEventListener("click", () => update({ canImage: "" }));
  refreshers.push(() => {
    preview.src = settings.canImage;
    preview.style.display = settings.canImage ? "" : "none";
  });
  return row("캔 이미지", "내 그림을 캔에 입힙니다. 권장 1024×1400px(세로형, 약 3:4), 중요한 부분은 가운데에", el("span", {}, preview, file, clear));
}

const times = (v: number) => `${v.toFixed(1)}×`;
const percent = (v: number) => `${Math.round(v * 100)}%`;

// --- shortcuts ---------------------------------------------------------------
const ACTION_LABEL: Record<Action, string> = {
  summon: "캔 소환 (누르고 있으면 연속)",
  fizzy: "흔들어진 캔 소환",
  drain: "배수구 마개 뽑기 / 끼우기",
  clear: "전체 청소",
  panic: "숨기기 / 보이기",
};
const SYMBOL: Record<string, string> = { Control: "⌃", Alt: "⌥", Shift: "⇧", Super: "⌘" };
const pretty = (keys: string) =>
  keys ? keys.split("+").map((k) => SYMBOL[k] ?? k.replace(/^Key|^Digit/, "")).join(" ") : "없음";

const problems = new Map<Action, HTMLElement>();

/** Hand the bindings to the app and show which ones it could not take. */
async function applyShortcuts() {
  const failed = await invoke<Record<string, string>>("set_shortcuts", { shortcuts: settings.shortcuts });
  for (const action of ACTIONS) {
    const note = problems.get(action)!;
    note.textContent = failed[action] ? `등록 실패: ${failed[action]}` : "";
  }
}

function shortcut(action: Action) {
  const button = el("button", { className: "keys" });
  const note = el("small", { className: "bad" });
  problems.set(action, note);
  let recording = false;
  const show = () => {
    button.textContent = recording ? "키를 누르세요…" : pretty(settings.shortcuts[action]);
    button.classList.toggle("recording", recording);
  };
  button.addEventListener("click", () => {
    recording = !recording;
    show();
  });
  button.addEventListener("keydown", (e) => {
    if (!recording) return;
    e.preventDefault();
    if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return;
    recording = false;
    // Escape cancels; Backspace removes the binding.
    if (e.code !== "Escape") {
      const mods = [e.ctrlKey && "Control", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Super"].filter(Boolean);
      const keys = e.code === "Backspace" ? "" : [...mods, e.code].join("+");
      update({ shortcuts: { ...settings.shortcuts, [action]: keys } });
      void applyShortcuts();
    }
    show();
  });
  button.addEventListener("blur", () => {
    recording = false;
    show();
  });
  refreshers.push(show);
  const text = el("span", {}, ACTION_LABEL[action], note);
  return el("div", { className: "row" }, text, button);
}

// --- statistics --------------------------------------------------------------
const STAT_LABEL: Record<Stat, string> = {
  summoned: "소환한 캔", opened: "딴 캔", burst: "터뜨린 캔", crushed: "찌그러뜨린 캔", binned: "버린 캔", slaps: "때린 횟수",
};
const statsBody = el("tbody");
function showStats() {
  const stats = readStats();
  statsBody.replaceChildren(
    ...STATS.map((s) => el("tr", {}, el("td", {}, STAT_LABEL[s]), el("td", {}, String(stats.today[s])), el("td", {}, String(stats.total[s])))),
  );
}

// --- page --------------------------------------------------------------------
// Sensitivity is a five-step slider, like a volume control; the checkbox
// beside it turns slapping off without losing the chosen step.
const SLAP_NAMES = ["끔", "1 · 아주 세게 쳐야", "2", "3 · 기본", "4", "5 · 타자만 쳐도"];
const slapOn = el("input", { type: "checkbox" });
const slapRange = el("input", { type: "range", min: "1", max: "5", step: "1" });
const slapName = el("small", {});
let slapStep: number = settings.slapLevel || 3;
const slap = el("span", { className: "slap" }, slapOn, slapRange, slapName);
slapOn.addEventListener("change", () => update({ slapLevel: (slapOn.checked ? slapStep : 0) as Settings["slapLevel"] }));
slapRange.addEventListener("input", () => {
  slapStep = Number(slapRange.value);
  update({ slapLevel: slapStep as Settings["slapLevel"] });
});
refreshers.push(() => {
  if (settings.slapLevel > 0) slapStep = settings.slapLevel;
  slapOn.checked = settings.slapLevel > 0;
  slapRange.disabled = settings.slapLevel === 0;
  slapRange.value = String(slapStep);
  slapName.textContent = SLAP_NAMES[settings.slapLevel];
});

const engine = el("select", {},
  el("option", { value: "lf" }, "LiquidFun (캔과 물을 한 엔진으로)"), el("option", { value: "pool" }, "수면 높이 + 물방울"), el("option", { value: "flip" }, "입자 물 (GPU · FLIP)"), el("option", { value: "gpu" }, "이전 방식 (GPU · MLS-MPM)"),
  el("option", { value: "cpu" }, "예비 (CPU · PBF, 물이 많으면 느려짐)"));
engine.addEventListener("change", () => update({ fluidEngine: engine.value as Settings["fluidEngine"] }));
refreshers.push(() => (engine.value = settings.fluidEngine));

const look = el("select", {},
  el("option", { value: "cloudy" }, "실제 음료처럼 (뿌옇고 밝게)"), el("option", { value: "glass" }, "투명 (음료 색이 살짝 비침)"), el("option", { value: "water" }, "투명한 물"), el("option", { value: "drink" }, "음료 색 그대로"));
look.addEventListener("change", () => update({ liquidLook: look.value as Settings["liquidLook"] }));
refreshers.push(() => (look.value = settings.liquidLook));

const reset = el("button", {}, "기본값으로 되돌리기");
reset.addEventListener("click", () => {
  update(structuredClone(DEFAULTS));
  void applyShortcuts();
});

// Launch at login is kept by the system, not in the preferences.
const autostart = el("input", { type: "checkbox" });
autostart.addEventListener("change", async () => {
  try {
    await (autostart.checked ? enable() : disable());
  } finally {
    autostart.checked = await isEnabled();
  }
});
void isEnabled().then((on) => (autostart.checked = on));

app.append(
  el("h2", {}, "일반"),
  row("로그인할 때 자동으로 실행", "", autostart),

  el("h2", {}, "입력"),
  toggle("shakeSummon", "커서 흔들어 소환", "커서를 좌우로 빠르게 흔들면 캔이 나옵니다"),
  row("때리기 민감도", "오른쪽으로 갈수록 살짝 쳐도 반응합니다", slap),
  toggle("haptics", "트랙패드 진동"),

  el("h2", {}, "기기 움직임"),
  toggle("tilt", "기울이면 쏠림", "맥북을 좌우로 기울이면 중력이 따라 기웁니다"),
  toggle("tiltFlip", "기울기 방향 반대로", "반대쪽으로 쏠릴 때 켜세요"),
  toggle("deviceJolt", "때리면 들썩임"),
  toggle("spaceInertia", "데스크톱 전환 때 쏠림"),

  el("h2", {}, "물리"),
  slider("gravity", "중력", 0.2, 2, 0.1, times),
  slider("burstPower", "터질 때 날아가는 힘", 0.3, 2.5, 0.1, times),
  toggle("windowLedges", "창 위에 쌓이기", "창 모드로 떠 있는 창의 윗변에 캔과 음료가 얹힙니다"),
  slider("maxCans", "최대 캔 수", 20, 400, 10, (v) => `${v}개`, "넘으면 오래된 캔부터 사라집니다"),
  canPicture(),
  row("튜토리얼", "처음 켰을 때 나온 기능 튜토리얼을 다시 해 봅니다", (() => {
    const b = el("button", { type: "button", textContent: "튜토리얼 다시 하기" });
    b.addEventListener("click", () => void import("@tauri-apps/api/event").then(({ emit }) => emit("tutorial")));
    return b;
  })()),

  el("h2", {}, "음료"),
  row("음료 모습", "바로 바뀝니다", look),
  row("유체 엔진", "바꾸면 화면이 비워지고 다시 시작합니다", engine),
  slider("drinkVolume", "캔 하나의 음료 양", 1, 10, 0.5, times, "캔 크기 대비 몇 배가 나오는지"),
  toggle("evaporation", "음료 증발", "시간이 지나면 서서히 사라집니다"),

  el("h2", {}, "소리"),
  slider("volume", "음량", 0, 1, 0.05, percent),

  el("h2", {}, "단축키"),
  ...ACTIONS.map(shortcut),
  el("div", { className: "row" }, el("span", {}, el("small", {}, "버튼을 누르고 새 조합을 입력하세요. Esc 취소, Backspace 해제.")), reset),

  el("h2", {}, "통계"),
  el("table", {}, el("thead", {}, el("tr", {}, el("th", {}, ""), el("th", {}, "오늘"), el("th", {}, "누적"))), statsBody),
);

watch(() => refreshers.forEach((r) => r()));
showStats();
setInterval(showStats, 2000);
void applyShortcuts();
