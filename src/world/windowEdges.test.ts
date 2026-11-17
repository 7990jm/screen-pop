import { describe, expect, it } from "vitest";
import { ledgesFrom } from "./windowEdges";

const area = { width: 1800, top: 38, floor: 1100 };
const win = (id: number, x: number, y: number, w: number, h: number) => ({ id, x, y, w, h });

describe("ledgesFrom", () => {
  it("gives a plain window one ledge along its top", () => {
    expect(ledgesFrom([win(1, 300, 200, 800, 500)], area)).toEqual([{ id: 8, x1: 300, x2: 1100, y: 200 }]);
  });

  it("ignores maximised and full-screen windows", () => {
    expect(ledgesFrom([win(1, 0, 38, 1800, 1062)], area)).toEqual([]);
    expect(ledgesFrom([win(1, 0, 0, 1800, 1169)], area)).toEqual([]);
    expect(ledgesFrom([win(1, 20, 50, 1760, 1040)], area)).toEqual([]);
  });

  it("ignores tiny windows and ones tucked under the menu bar", () => {
    expect(ledgesFrom([win(1, 300, 200, 100, 500), win(2, 300, 200, 500, 40), win(3, 0, 38, 900, 700)], area)).toEqual([]);
  });

  it("cuts out the part of an edge hidden behind a window in front", () => {
    const ledges = ledgesFrom([win(1, 500, 100, 400, 600), win(2, 300, 300, 800, 500)], area);
    expect(ledges).toEqual([
      { id: 8, x1: 500, x2: 900, y: 100 },
      { id: 16, x1: 300, x2: 500, y: 300 },
      { id: 17, x1: 900, x2: 1100, y: 300 },
    ]);
  });

  it("hides everything behind a maximised window in front", () => {
    expect(ledgesFrom([win(1, 0, 38, 1800, 1062), win(2, 300, 300, 800, 500)], area)).toEqual([]);
  });

  it("keeps an edge that lies above or below the window in front", () => {
    const ledges = ledgesFrom([win(1, 500, 400, 400, 300), win(2, 300, 300, 800, 500)], area);
    expect(ledges.find((l) => l.y === 300)).toEqual({ id: 16, x1: 300, x2: 1100, y: 300 });
  });

  it("clips to the screen and drops slivers", () => {
    expect(ledgesFrom([win(1, -200, 300, 500, 400)], area)).toEqual([{ id: 8, x1: 0, x2: 300, y: 300 }]);
    expect(ledgesFrom([win(1, 320, 100, 760, 600), win(2, 300, 300, 800, 500)], area).filter((l) => l.y === 300)).toEqual([]);
  });
});
