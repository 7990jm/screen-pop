// Works out which stretches of other windows' top edges are actually
// visible, so cans and liquid only rest where the user can see a window.

export type Win = { id: number; x: number; y: number; w: number; h: number };
export type Area = { width: number; top: number; floor: number };
export type Ledge = { id: number; x1: number; x2: number; y: number };

/** A window filling at least this share of the usable screen in both
 *  directions is maximised or full-screen and offers no ledge. */
const FILLS = 0.95;
const MIN_WINDOW_W = 160;
const MIN_WINDOW_H = 80;
/** Visible stretches narrower than this cannot hold a can. */
const MIN_LEDGE = 40;
/** At most this many separate stretches are kept per window. */
const PER_WINDOW = 8;

/** `windows` are front-most first, in the overlay's coordinates. */
export function ledgesFrom(windows: Win[], area: Area): Ledge[] {
  const usable = area.floor - area.top;
  const ledges: Ledge[] = [];
  windows.forEach((win, depth) => {
    if (win.w < MIN_WINDOW_W || win.h < MIN_WINDOW_H) return;
    if (win.w >= area.width * FILLS && win.h >= usable * FILLS) return;
    if (win.y <= area.top + 1 || win.y >= area.floor) return;

    // Start with the whole edge and cut out whatever windows in front hide.
    let visible: [number, number][] = [[Math.max(0, win.x), Math.min(area.width, win.x + win.w)]];
    for (const front of windows.slice(0, depth)) {
      if (win.y <= front.y || win.y >= front.y + front.h) continue;
      const a = front.x;
      const b = front.x + front.w;
      visible = visible.flatMap(([x1, x2]): [number, number][] =>
        b <= x1 || a >= x2 ? [[x1, x2]] : [[x1, Math.min(x2, a)], [Math.max(x1, b), x2]]);
    }
    visible
      .filter(([x1, x2]) => x2 - x1 >= MIN_LEDGE)
      .slice(0, PER_WINDOW)
      .forEach(([x1, x2], i) => ledges.push({ id: win.id * PER_WINDOW + i, x1, x2, y: win.y }));
  });
  return ledges;
}
