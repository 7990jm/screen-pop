import { describe, expect, it } from "vitest";
import { Can, SHAKE_THRESHOLD } from "./Can";

const DT = 1 / 60;

describe("Can", () => {
  it("does not build pressure from gentle carrying", () => {
    const can = new Can(0);
    for (let i = 0; i < 600; i++) can.shake(SHAKE_THRESHOLD * 0.9, DT);
    expect(can.pressure).toBe(0);
  });

  it("swells fully after a couple of seconds of hard shaking, and bursts if shaken on well past that", () => {
    const can = new Can(0);
    let frames = 0;
    while (can.pressure < 1 && frames < 10_000) {
      expect(can.shake(SHAKE_THRESHOLD * 3, DT)).toBe(0);
      frames++;
    }
    expect(frames * DT).toBeGreaterThan(1.5);
    expect(frames * DT).toBeLessThan(4);
    expect(can.state).toBe("sealed");
    // Full, but not yet over its limit: it holds for a little longer…
    let more = 0;
    let power = 0;
    while (power === 0 && more < 10_000) {
      power = can.shake(SHAKE_THRESHOLD * 3, DT);
      more++;
    }
    expect(more * DT).toBeGreaterThan(1.2);
    expect(more * DT).toBeLessThan(3.5);
    // …then goes off at full power.
    expect(power).toBe(1);
    expect(can.state).toBe("burst");
  });

  it("loses pressure slowly when left alone", () => {
    const can = new Can(0, 0.5);
    can.rest(5);
    expect(can.pressure).toBeGreaterThan(0.2);
    expect(can.pressure).toBeLessThan(0.5);
  });

  it("opens calmly when unshaken, fizzes when a little shaken, bursts when swollen", () => {
    const calm = new Can(0);
    expect(calm.open()).toEqual({ burst: 0, spray: 0 });
    expect(calm.fill).toBe(1);
    expect(calm.open()).toBeNull();

    const fizzy = new Can(0, 0.3);
    const { spray, burst } = fizzy.open()!;
    expect(burst).toBe(0);
    expect(spray).toBeGreaterThan(0.1);
    expect(fizzy.fill).toBeCloseTo(1 - spray);
    expect(fizzy.state).toBe("open");

    const swollen = new Can(0, 0.9);
    expect(swollen.open()).toEqual({ burst: 0.9, spray: 0 });
    expect(swollen.state).toBe("burst");
    expect(swollen.pressure).toBe(0);
    expect(swollen.crushed).toBeGreaterThan(0);
    expect(swollen.vent(0.4)).toBeCloseTo(0.4);
    expect(swollen.vent(5)).toBeCloseTo(0.6);
    expect(swollen.fill).toBe(0);
  });

  it("goes off when knocked only if swollen enough", () => {
    expect(new Can(0, 0.1).knock()).toBe(0);
    const can = new Can(0, 0.6);
    expect(can.knock()).toBe(0.6);
    expect(can.state).toBe("burst");
    expect(can.knock()).toBe(0);
  });

  it("only pours once open and tipped, and ends up empty", () => {
    const can = new Can(0);
    expect(can.pour(1, 1)).toBe(0);
    can.open();
    expect(can.pour(0, 1)).toBe(0);
    let poured = 0;
    for (let i = 0; i < 600; i++) poured += can.pour(1, DT);
    expect(poured).toBeCloseTo(1);
    expect(can.state).toBe("empty");
    expect(can.pour(1, 1)).toBe(0);
  });

  it("only crushes once empty, never springs back, and reports each step", () => {
    const can = new Can(0);
    expect(can.crush(1)).toBe(0);
    can.open();
    can.pour(1, 10);
    expect(can.crushable).toBe(true);
    expect(can.crush(0.3)).toBe(1);
    expect(can.crush(0.2)).toBe(0);
    expect(can.crushed).toBeCloseTo(0.3);
    expect(can.crush(1.5)).toBe(4);
    expect(can.crushed).toBe(1);
  });
});
