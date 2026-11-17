// "How many cans have I destroyed" counters, for today and all time.
export const STATS = ["summoned", "opened", "burst", "crushed", "binned", "slaps"] as const;
export type Stat = (typeof STATS)[number];
type Counts = Record<Stat, number>;
type Saved = { day: string; today: Counts; total: Counts };

const KEY = "screenpop.stats";
const zero = (): Counts => ({ summoned: 0, opened: 0, burst: 0, crushed: 0, binned: 0, slaps: 0 });
const today = () => new Date().toLocaleDateString("sv");

/** Current counters, with "today" reset if the date has changed. */
export function readStats(): Saved {
  let saved: Saved;
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as Saved | null;
    saved = raw ? { day: raw.day, today: { ...zero(), ...raw.today }, total: { ...zero(), ...raw.total } } : { day: today(), today: zero(), total: zero() };
  } catch {
    saved = { day: today(), today: zero(), total: zero() };
  }
  if (saved.day !== today()) saved = { day: today(), today: zero(), total: saved.total };
  return saved;
}

export function bump(stat: Stat, by = 1) {
  const saved = readStats();
  saved.today[stat] += by;
  saved.total[stat] += by;
  try {
    localStorage.setItem(KEY, JSON.stringify(saved));
  } catch {
    // Counting is best-effort.
  }
}
