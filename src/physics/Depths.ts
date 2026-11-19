// Which parts of the pool are deep enough to stop simulating.
//
// The particle engine cannot hold a deep pool still (its bottom is squeezed
// and heaves) and slows with every particle. But only liquid near a surface
// is ever seen to move. So the screen is cut into square cells, and a cell
// that is full of liquid, resting on the floor or on other such cells, and
// buried under more liquid is "frozen": its particles are taken out and the
// cell stands in for them, solid to the particles above and drawn as the
// same liquid. When a frozen cell is uncovered, or loses what it rests on
// or leans against (the screen is tipped, the drain is opened), it "melts"
// back into the particles it was made from. This file only decides which
// cells freeze and melt; LfSim does the taking out and putting back.

/** Side of a cell, px. */
export const DEPTH_CELL = 30;
/** How many cells of liquid must lie over a cell before it freezes: this is
 *  the depth of live liquid kept at the surface. */
const COVER = 3;
/** Share of a full cell's particles from which a cell counts as full when
 *  deciding to freeze, and (lower, so cells do not flicker) when deciding
 *  whether a frozen cell is still covered and hemmed in. */
const FULL = 0.8;
const STILL_FULL = 0.4;

export class Depths {
  cols = 0;
  rows = 0;
  /** 1 where a cell is frozen. */
  solid = new Uint8Array(0);
  /** How many particles each frozen cell stands for. */
  held = new Uint16Array(0);
  /** The colour of each frozen cell (r, g, b in 0..1). */
  rgb = new Float32Array(0);
  /** Particles in each cell at the last count, and the sum of their colours. */
  private counts = new Uint16Array(0);
  private sums = new Float32Array(0);
  frozen = 0;

  /** `perCell`: particles in a full cell. */
  constructor(width: number, floor: number, private readonly perCell: number) {
    this.resize(width, floor);
  }

  /** Start over for a play area of this size, with nothing frozen. */
  resize(width: number, floor: number) {
    this.cols = Math.max(1, Math.ceil(width / DEPTH_CELL));
    this.rows = Math.max(1, Math.ceil(floor / DEPTH_CELL));
    const n = this.cols * this.rows;
    this.solid = new Uint8Array(n);
    this.held = new Uint16Array(n);
    this.rgb = new Float32Array(n * 3);
    this.counts = new Uint16Array(n);
    this.sums = new Float32Array(n * 3);
    this.frozen = 0;
  }

  /** The cell holding a point, or -1 outside the play area. Row 0 is the
   *  one on the floor. */
  cellAt(x: number, y: number, floor: number) {
    const cx = Math.floor(x / DEPTH_CELL);
    const cy = Math.floor((floor - y) / DEPTH_CELL);
    if (cx < 0 || cy < 0 || cx >= this.cols || cy >= this.rows) return -1;
    return cy * this.cols + cx;
  }

  /** Count the particles in every cell. Positions in px, colours 0..255. */
  count(n: number, xy: Float32Array, scale: number, rgba: Uint8Array, floor: number) {
    this.counts.fill(0);
    this.sums.fill(0);
    for (let k = 0; k < n; k++) {
      const c = this.cellAt(xy[k * 2] * scale, xy[k * 2 + 1] * scale, floor);
      if (c < 0) continue;
      this.counts[c]++;
      this.sums[c * 3] += rgba[k * 4];
      this.sums[c * 3 + 1] += rgba[k * 4 + 1];
      this.sums[c * 3 + 2] += rgba[k * 4 + 2];
    }
  }

  /** What a neighbouring place is: 2 a wall (outside the play area), 1 a
   *  frozen cell, 0 neither. */
  private kind(cx: number, cy: number) {
    if (cx < 0 || cy < 0 || cx >= this.cols || cy >= this.rows) return 2;
    return this.solid[cy * this.cols + cx];
  }

  private filled(cx: number, cy: number, share: number) {
    return this.kind(cx, cy) > 0 || this.counts[cy * this.cols + cx] >= share * this.perCell;
  }

  /** Decide, after `count`, which cells to freeze and which to melt.
   *  (gx, gy): gravity, y down the screen. `drain`: the columns that the
   *  open drain keeps clear, or null. `room`: how many particles may be
   *  put back. Marks the cells as it goes. */
  settle(gx: number, gy: number, drain: { from: number; to: number } | null, room: number) {
    // Gravity to the nearest side of the screen. In cell steps, where rows
    // count up from the floor: (dx, dy) is one step down.
    const sideways = Math.abs(gx) > Math.abs(gy);
    const dx = sideways ? Math.sign(gx) : 0;
    const dy = sideways ? 0 : gy >= 0 ? -1 : 1;
    const px = sideways ? 0 : 1;
    const py = sideways ? 1 : 0;
    const freeze: number[] = [];
    const melt: number[] = [];
    for (let cy = 0; cy < this.rows; cy++) {
      for (let cx = 0; cx < this.cols; cx++) {
        const c = cy * this.cols + cx;
        const drained = drain !== null && cx >= drain.from && cx <= drain.to;
        if (this.solid[c]) {
          const rests = this.kind(cx + dx, cy + dy) > 0;
          const hemmed = this.filled(cx + px, cy + py, STILL_FULL) && this.filled(cx - px, cy - py, STILL_FULL);
          const covered = this.filled(cx - dx, cy - dy, STILL_FULL);
          if ((rests && hemmed && covered && !drained) || this.held[c] > room) continue;
          room -= this.held[c];
          melt.push(c);
          continue;
        }
        if (drained || this.counts[c] < FULL * this.perCell) continue;
        if (this.kind(cx + dx, cy + dy) === 0) continue;
        if (!this.filled(cx + px, cy + py, FULL) || !this.filled(cx - px, cy - py, FULL)) continue;
        let covered = true;
        for (let k = 1; k <= COVER && covered; k++) covered = this.filled(cx - dx * k, cy - dy * k, FULL);
        if (covered) freeze.push(c);
      }
    }
    // Marked only now, so that this pass judged every cell by how things
    // stood at its start.
    for (const c of melt) {
      this.solid[c] = 0;
      this.frozen--;
    }
    for (const c of freeze) {
      const n = this.counts[c];
      this.solid[c] = 1;
      this.frozen++;
      this.rgb[c * 3] = this.sums[c * 3] / n / 255;
      this.rgb[c * 3 + 1] = this.sums[c * 3 + 1] / n / 255;
      this.rgb[c * 3 + 2] = this.sums[c * 3 + 2] / n / 255;
    }
    return { freeze, melt };
  }

  /** Melt every frozen cell that there is room to put back. */
  thawAll(room: number) {
    const melt: number[] = [];
    for (let c = 0; c < this.solid.length; c++) {
      if (!this.solid[c] || this.held[c] > room) continue;
      room -= this.held[c];
      melt.push(c);
    }
    for (const c of melt) {
      this.solid[c] = 0;
      this.frozen--;
    }
    return { freeze: [] as number[], melt };
  }

  /** Thaw everything without putting any liquid back. */
  clear() {
    this.solid.fill(0);
    this.held.fill(0);
    this.frozen = 0;
  }
}
