// On-screen readout of the platform assumptions the app depends on (plan
// step S0). Each row turns green the first time the matching input arrives.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Rect } from "../world/World";

type Status = "ok" | "bad" | "unk";

const checks = new Map<string, { status: Status; detail: string }>();
let hud: HTMLDivElement;
let onResize = () => {};

function render() {
  const rows = [...checks]
    .map(([k, v]) => `<tr><td>${k}</td><td class="${v.status}">${v.detail}</td></tr>`)
    .join("");
  hud.innerHTML =
    `<h1>Screen Pop · 검증 패널</h1><table>${rows}</table>` +
    `<button data-h="0">햅틱 generic</button><button data-h="1">alignment</button>` +
    `<button data-h="2">levelChange</button><button data-w>창 목록</button>`;
  onResize();
}

export function report(name: string, status: Status, detail: string) {
  const prev = checks.get(name);
  if (prev?.status === status && prev.detail === detail) return;
  checks.set(name, { status, detail });
  if (prev?.status !== status) void invoke("diag", { msg: `${name}: ${status} — ${detail}` });
  render();
}

export function hudRect(): Rect[] {
  if (hud.hidden) return [];
  const b = hud.getBoundingClientRect();
  return [{ x: b.x, y: b.y, w: b.width, h: b.height }];
}

async function checkWindows() {
  const list = await invoke<Rect[]>("list_windows");
  const sized = list.filter((w) => w.w > 0 && w.h > 0);
  report("⑥ 창 bounds", sized.length ? "ok" : "bad",
    sized.length
      ? `${sized.length}개 · 맨 앞 ${sized[0].w.toFixed(0)}×${sized[0].h.toFixed(0)} @ ${sized[0].x.toFixed(0)},${sized[0].y.toFixed(0)}`
      : "창 목록이 비어 있음");
}

export function startHud(element: HTMLDivElement, resized: () => void) {
  hud = element;
  onResize = resized;

  addEventListener("mousedown", (e) =>
    report("②③ 클릭 수신", "ok", `button ${e.button} @ ${e.clientX},${e.clientY} — 아래 앱 포커스가 유지되는지 확인`));
  addEventListener("contextmenu", (e) => {
    e.preventDefault();
    report("③ 두 손가락 탭", "ok", `contextmenu @ ${e.clientX},${e.clientY}`);
  });
  addEventListener("wheel", (e) => {
    e.preventDefault();
    report("③ 스크롤", "ok", `deltaY ${e.deltaY.toFixed(1)}`);
  }, { passive: false });
  for (const type of ["gesturestart", "gesturechange"]) {
    addEventListener(type, (e) => {
      e.preventDefault();
      const rotation = (e as Event & { rotation?: number }).rotation ?? 0;
      report("③ 회전 제스처", "ok", `${type} ${rotation.toFixed(1)}°`);
    });
  }
  addEventListener("webkitmouseforcechanged", (e) => {
    const force = (e as MouseEvent & { webkitForce?: number }).webkitForce ?? 0;
    report("③ 포스 클릭", "ok", `webkitForce ${force.toFixed(2)}`);
  });

  let swipeAnchor: number | null = null;
  void listen<{ n: number; x: number }>("fingers", ({ payload }) => {
    if (payload.n === 3) {
      swipeAnchor ??= payload.x;
      report("⑦ 세 손가락", "ok", `3 fingers · 가로 이동 ${((payload.x - swipeAnchor) * 100).toFixed(0)}%`);
    } else {
      swipeAnchor = null;
      if (payload.n > 0) report("⑦ 세 손가락", "ok", `손가락 ${payload.n}개 감지`);
    }
  });

  hud.addEventListener("click", async (e) => {
    const el = e.target as HTMLElement;
    if (el.dataset.h !== undefined) {
      await invoke("haptic", { pattern: Number(el.dataset.h) });
      report("④ 햅틱", "unk", `pattern ${el.dataset.h} 요청 — 손끝에서 느껴지는지 확인`);
    } else if (el.dataset.w !== undefined) {
      await checkWindows();
    }
  });

  const isolated = crossOriginIsolated && typeof SharedArrayBuffer === "function";
  report("⑤ SharedArrayBuffer", isolated ? "ok" : "unk", isolated ? "공유 메모리 사용" : "사용 불가 — 복사 방식으로 동작");
  report("②③ 클릭 수신", "unk", "캔이나 이 패널을 클릭");
  report("③ 두 손가락 탭", "unk", "캔 위에서 두 손가락 탭");
  report("③ 스크롤", "unk", "캔 위에서 두 손가락 스크롤");
  report("③ 회전 제스처", "unk", "캔 위에서 두 손가락 회전");
  report("③ 포스 클릭", "unk", "캔을 꾹 누르기");
  report("④ 햅틱", "unk", "아래 버튼");
  report("⑦ 세 손가락", "unk", "트랙패드에 세 손가락을 올리고 좌우로");
  void checkWindows();
}
