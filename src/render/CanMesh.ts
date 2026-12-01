import * as THREE from "three";
import { CAN_SCALE, DESIGN_H, DESIGN_W, SWOLLEN_WIDTH } from "../physics/protocol";

/** How a can should look this frame, beyond where it is. */
export type Look = { swell: number; crush: number; scale: number; open: boolean };

export type Brand = {
  name: string;
  /** The tagline under the name. */
  line: string;
  /** Ink the wall is printed in. */
  body: string;
  /** Colour of the metallic foil: the emblem, the rules and the name. */
  foil: string;
  /** Ink of the small print. */
  text: string;
  drink: number;
};

/** Fictional brands only: no real trademarks or logos. The look is quiet and
 *  premium: a deep matte ink over most of the wall, one thin foil emblem, the
 *  name in wide-spaced capitals and very little else. No neon.
 *  Licensed artwork is meant to replace these later. */
// The drinks' colours follow how reviewers describe real energy drinks poured
// into a glass (energydrinkmania.net, opened 2026-11-18): "light, slightly
// cloudy lime green", "almost opaque with an orange color", "cloudy light
// blue ... almost like it's glowing". The hex values are our reading of those
// words, not measured from anything. The cans' own inks are chosen to sit
// with those drinks: bottle green, oxblood and porcelain.
export const BRANDS: Brand[] = [
  { name: "VOLT", line: "SPARKLING ENERGY", body: "#1d3329", foil: "#d6c58f", text: "#e9e3d2", drink: 0xc4ea5e },
  { name: "BLAZE", line: "SPARKLING ENERGY", body: "#521f1a", foil: "#e2b27c", text: "#f1e4d3", drink: 0xff9a3c },
  { name: "ARCTIC", line: "SPARKLING ENERGY", body: "#e6e9e8", foil: "#7f93a6", text: "#24364a", drink: 0x8fd6ff },
];

// The mesh is built at design size and scaled down when drawn.
const RADIUS = DESIGN_W / 2;
const HALF = DESIGN_H / 2;

/** The wall is cut into rings so it can bow outward when the can swells. */
const WALL_RINGS = 28;
const WALL_FROM = -HALF + 12;
const WALL_TO = HALF - 14;
/** How far the middle of the wall bows out at full pressure, as a share of
 *  the radius. Deliberately cartoonish, and exactly as wide as the can's
 *  physical body becomes, so a swollen can touches its neighbours instead
 *  of overlapping them. */
const BELLY = SWOLLEN_WIDTH - 1;
/** A swollen can also flushes toward this colour, so it reads at a glance. */
const FLUSH = new THREE.Color(0xff5a48);
const PLAIN = new THREE.Color(0xffffff);

// Side profile from the bottom centre to the top centre, after the tall
// energy-drink can: a domed base inside a narrower foot ring, a short
// chamfer out to the full width, a long straight wall, a short shoulder in
// to the neck, then the rim and the recessed lid.
const PROFILE: [number, number][] = [
  [0, -HALF + 7],
  [RADIUS * 0.7, -HALF + 1.5],
  [RADIUS * 0.8, -HALF],
  ...Array.from({ length: WALL_RINGS + 1 }, (_, i): [number, number] => [
    RADIUS, WALL_FROM + ((WALL_TO - WALL_FROM) * i) / WALL_RINGS,
  ]),
  [RADIUS * 0.85, HALF - 3.5],
  [RADIUS * 0.85, HALF],
  [RADIUS * 0.78, HALF - 1],
  [RADIUS * 0.76, HALF - 5],
  [0, HALF - 5],
];

const geometry = new THREE.LatheGeometry(
  PROFILE.map(([x, y]) => new THREE.Vector2(x, y)),
  64,
);
geometry.computeVertexNormals();

// LatheGeometry spaces v evenly per profile point; respace it by distance
// along the profile so the label is not squeezed into the short wall segment.
const ARC = [0];
for (let i = 1; i < PROFILE.length; i++) {
  const [x0, y0] = PROFILE[i - 1];
  const [x1, y1] = PROFILE[i];
  ARC.push(ARC[i - 1] + Math.hypot(x1 - x0, y1 - y0));
}
const ARC_V = ARC.map((d) => d / ARC[ARC.length - 1]);
{
  const uv = geometry.getAttribute("uv");
  for (let i = 0; i < uv.count; i++) uv.setY(i, ARC_V[Math.round(uv.getY(i) * (PROFILE.length - 1))]);
}
/** Where the straight wall starts and ends in v. */
const WALL_V0 = ARC_V[3];
const WALL_V1 = ARC_V[3 + WALL_RINGS];
/** The printed part runs a little past the wall at both ends: down the
 *  chamfer to the foot ring and up the shoulder to the neck. */
const PRINT_V0 = ARC_V[2];
const PRINT_V1 = ARC_V[4 + WALL_RINGS];

/** How far up the wall a height is, 0 at the foot and 1 at the shoulder;
 *  the base and lid count as 0 and 1 so they travel with the wall's ends. */
const up = (y: number) => Math.min(1, Math.max(0, (y - WALL_FROM) / (WALL_TO - WALL_FROM)));
/** A repeatable pseudo-random number in 0..1 for a pair of integers. */
const dice = (a: number, b: number) => (((a * 73856093) ^ (b * 19349663)) >>> 0) % 1000 / 1000;
/** 0 at both ends of the wall, 1 in the middle. */
const belly = (t: number) => Math.sin(Math.PI * t);

/** A thin-walled cylinder pressed from its ends does not fold smoothly: the
 *  wall snaps into rows of diamond-shaped dents, each row half a diamond
 *  round from the next (the Yoshimura buckling pattern). This is that
 *  pattern on the pristine can, as a point's new place: the first thing a
 *  squeezed can shows, and what gives every crushed shape its creases. */
const DIAMONDS_ROUND = 5;
const DIAMOND_ROWS = 4;
const DIAMOND_DEPTH = 0.3;
function crumple(x: number, y: number, z: number): [number, number, number] {
  const t = up(y);
  if (t <= 0 || t >= 1) return [x, y, z];
  const v = t * DIAMOND_ROWS;
  const row = Math.floor(v);
  const u = (Math.atan2(z, x) / (2 * Math.PI) + 1) * DIAMONDS_ROUND + (row % 2) * 0.5;
  const col = Math.floor(u);
  // 1 at the middle of a diamond, 0 along the ridges between them.
  const inside = Math.max(0, 1 - Math.abs(u - col - 0.5) * 2 - Math.abs(v - row - 0.5) * 2);
  // No two dents are alike, and the wall holds its shape near both ends.
  const depth = DIAMOND_DEPTH * (0.45 + 0.55 * dice(row, col % DIAMONDS_ROUND)) * Math.min(1, belly(t) * 1.6);
  const r = 1 - depth * inside;
  return [x * r, y, z * r];
}

/** How far toward its crushed shape a can has gone at each crush level: the
 *  first presses only dent it, and it gives way more with each one. */
const GIVES = [0, 0.1, 0.27, 0.5, 0.76, 1];
export function crushShare(level: number) {
  const at = Math.min(1, Math.max(0, level)) * (GIVES.length - 1);
  const i = Math.min(GIVES.length - 2, Math.floor(at));
  return GIVES[i] + (GIVES[i + 1] - GIVES[i]) * (at - i);
}

/** The ways a can ends up when it is crushed. Each can gets one at random.
 *  `bend` maps a point of the pristine can to where it ends up fully crushed
 *  (x across, y along the can, z toward the viewer); `height` is how tall
 *  the result stands as a share of the pristine can, which the physics uses. */
export const CRUSH_STYLES: { name: string; height: number; bend: (x: number, y: number, z: number) => [number, number, number] }[] = [
  {
    // Stamped flat from above: a thick pancake of flared, concertinaed rings.
    name: "pancake", height: 0.24,
    bend: (x, y, z) => {
      const t = up(y);
      const flare = 1 + 0.42 * belly(t) + 0.16 * Math.sin(t * Math.PI * 6) * belly(t);
      const tilt = Math.sin(Math.atan2(z, x)) * 4 * t;
      return [x * flare, -HALF + (y + HALF) * 0.24 + tilt, z * flare];
    },
  },
  {
    // Strangled in a fist: almost pinched through at the waist.
    name: "hourglass", height: 0.8,
    bend: (x, y, z) => {
      const t = up(y);
      const waist = Math.exp(-(((t - 0.5) / 0.19) ** 2));
      const groove = 0.74 + 0.1 * Math.cos(Math.atan2(z, x) * 4 + 0.6);
      const r = 1 - waist * groove;
      return [x * r + waist * 9, -HALF + (y + HALF) * 0.8, z * r];
    },
  },
  {
    // The classic: flattened across the middle, with both ends kicked
    // forward so the round lid and base face you.
    name: "classic", height: 0.86,
    bend: (x, y, z) => {
      const t = up(y);
      const turn = 1.2;
      const lower = WALL_FROM + (WALL_TO - WALL_FROM) * 0.36;
      const upper = WALL_FROM + (WALL_TO - WALL_FROM) * 0.64;
      if (t > 0.64) {
        // Hinge the top forward about the upper crease.
        const d = y - upper;
        return [x, upper + d * Math.cos(turn) + z * Math.sin(turn), z * Math.cos(turn) - d * Math.sin(turn) + 12];
      }
      if (t < 0.36) {
        const d = y - lower;
        return [x, lower + d * Math.cos(turn) - z * Math.sin(turn), z * Math.cos(turn) + d * Math.sin(turn) + 12];
      }
      // Between the creases the wall is pressed flat and spreads sideways.
      const mid = belly((t - 0.36) / 0.28);
      return [x * (1 + 0.38 * mid), y, z * (1 - 0.82 * mid)];
    },
  },
  {
    // Folded in half toward you, the top half lying over the bottom half.
    name: "folded", height: 0.56,
    bend: (x, y, z) => {
      const t = up(y);
      const hinge = WALL_FROM + (WALL_TO - WALL_FROM) * 0.5;
      const flat = z * 0.38;
      if (t <= 0.5) return [x * (1 + 0.14 * t * 2), y, flat];
      const turn = 2.9;
      const d = y - hinge;
      const depth = flat + 16;
      return [x * (1 + 0.14 * (1 - t) * 2) + 5, hinge + d * Math.cos(turn) + depth * Math.sin(turn) * 0.3, depth * 1 - d * Math.sin(turn) + 10];
    },
  },
  {
    // Wrung out like a towel: a tight corkscrew.
    name: "corkscrew", height: 0.74,
    bend: (x, y, z) => {
      const t = up(y);
      const twist = (t - 0.5) * 4.6;
      const r = 1 - 0.62 * belly(t) + 0.16 * Math.cos(Math.atan2(z, x) * 3) * belly(t);
      const c = Math.cos(twist);
      const sn = Math.sin(twist);
      return [(x * c - z * sn) * r, -HALF + (y + HALF) * 0.74, (x * sn + z * c) * r];
    },
  },
  {
    // Trodden flat on its side: a wide, jagged sheet.
    name: "sheet", height: 0.94,
    bend: (x, y, z) => {
      const t = up(y);
      const band = Math.floor(t * 7);
      const zig = (band % 2 ? 1 : -1) * 9 * belly(t) + (dice(band, 3) - 0.5) * 8 * belly(t);
      return [x * (1 + 0.62 * belly(t)) + zig, -HALF + (y + HALF) * 0.94, z * (1 - 0.86 * belly(t))];
    },
  },
  {
    // Beaten from every side: deep, uneven craters and a slumped top.
    name: "battered", height: 0.5,
    bend: (x, y, z) => {
      const t = up(y);
      const facet = Math.floor(((Math.atan2(z, x) + Math.PI) / (2 * Math.PI)) * 5);
      const band = Math.floor(t * 3);
      const dent = 0.1 + 0.78 * dice(facet, band);
      const r = 1 - dent * belly(t);
      const slump = (dice(band, 7) - 0.5) * 30 * t;
      return [x * r + slump, -HALF + (y + HALF) * 0.5, z * r];
    },
  },
  {
    // Stamped on at an angle: one side driven right down into a wedge.
    name: "wedge", height: 0.62,
    bend: (x, y, z) => {
      const t = up(y);
      const side = x / RADIUS;
      const keep = 0.62 - 0.4 * side;
      const cave = Math.max(0, side) * belly(t) * 0.55;
      return [x * (1 - cave) - t * 14 * (1 - 0.3 * side), -HALF + (y + HALF) * (1 - t * (1 - keep)), z * (1 - 0.3 * belly(t))];
    },
  },
  {
    // Bent over a knee into a banana.
    name: "banana", height: 0.84,
    bend: (x, y, z) => {
      const t = up(y);
      const arc = (t - 0.5) * 2.1;
      const radius = 62;
      const kink = 1 - 0.38 * Math.exp(-(((t - 0.5) / 0.16) ** 2)) * (x > 0 ? 1 : 0.2);
      const out = radius + x * kink;
      return [out * Math.cos(arc) - radius + 16, -HALF * 0.84 + HALF * 0.84 + out * Math.sin(arc) * 0.92, z * (0.75 + 0.25 * kink)];
    },
  },
];

// Swelling is a morph target: every wall vertex moves straight out from the
// axis, most at mid-height and not at all where the wall meets the ends, so
// the sides balloon into an oval while the lid and base stay put.
{
  const at = geometry.getAttribute("position");
  const bulge = new Float32Array(at.count * 3);
  for (let i = 0; i < at.count; i++) {
    const y = at.getY(i);
    const along = (y - WALL_FROM) / (WALL_TO - WALL_FROM);
    if (along <= 0 || along >= 1) continue;
    const out = BELLY * Math.sin(Math.PI * along);
    bulge[i * 3] = at.getX(i) * out;
    bulge[i * 3 + 2] = at.getZ(i) * out;
  }
  // Each way of being crushed is a further morph target, with matching
  // normals so the creases catch the light.
  const base = geometry.getAttribute("normal");
  const positions: THREE.BufferAttribute[] = [new THREE.BufferAttribute(bulge, 3)];
  const normals: THREE.BufferAttribute[] = [new THREE.BufferAttribute(new Float32Array(at.count * 3), 3)];
  // (Last of them: the dents alone, which every style is seen through.)
  for (const style of [...CRUSH_STYLES, { bend: crumple }]) {
    const moved = geometry.clone();
    const to = moved.getAttribute("position");
    const delta = new Float32Array(at.count * 3);
    for (let i = 0; i < at.count; i++) {
      // The shapes are designed as seen from the front (x across the screen,
      // z toward the viewer), which is a quarter turn from how the can is
      // modelled; see FACING.
      const [vx, y, vz] = style.bend(-at.getZ(i), at.getY(i), at.getX(i));
      const x = vz;
      const z = -vx;
      to.setXYZ(i, x, y, z);
      delta.set([x - at.getX(i), y - at.getY(i), z - at.getZ(i)], i * 3);
    }
    moved.deleteAttribute("normal");
    moved.morphAttributes = {};
    moved.computeVertexNormals();
    const bent = moved.getAttribute("normal");
    const turn = new Float32Array(at.count * 3);
    for (let i = 0; i < at.count; i++)
      turn.set([bent.getX(i) - base.getX(i), bent.getY(i) - base.getY(i), bent.getZ(i) - base.getZ(i)], i * 3);
    positions.push(new THREE.BufferAttribute(delta, 3));
    normals.push(new THREE.BufferAttribute(turn, 3));
    moved.dispose();
  }
  geometry.morphAttributes.position = positions;
  geometry.morphAttributes.normal = normals;
  geometry.morphTargetsRelative = true;
}

/** The label image is square but wraps a can whose girth (2πr) and wall
 *  height differ; drawing this much narrower keeps shapes undistorted. */
const LABEL_SQUEEZE = ((WALL_TO - WALL_FROM) / (WALL_V1 - WALL_V0)) / (2 * Math.PI * RADIUS);

const materials = new Map<string, THREE.MeshStandardMaterial>();

// Pull tab and the opening it leaves, shared by every can.
const tabGeometry = new THREE.TorusGeometry(6.5, 1.7, 8, 20).rotateX(Math.PI / 2).scale(1, 1, 1.5);
const tabMaterial = new THREE.MeshStandardMaterial({ color: 0xd8dcde, metalness: 0.9, roughness: 0.3 });
const mouthGeometry = new THREE.CircleGeometry(8, 20).rotateX(-Math.PI / 2).scale(1, 1, 1.3);
const mouthMaterial = new THREE.MeshBasicMaterial({ color: 0x050505 });

/** Each brand's emblem: a fine single line drawn in a 100-unit box centred
 *  on the origin, stroked rather than filled so it reads as engraved foil.
 *  All three are original marks. */
const EMBLEMS: Record<string, (g: CanvasRenderingContext2D) => void> = {
  // A lightning bolt in outline.
  VOLT: (g) => {
    g.beginPath();
    for (const [x, y] of [[10, -48], [-22, 6], [-3, 6], [-12, 48], [24, -8], [4, -8], [19, -48]]) g.lineTo(x, y);
    g.closePath();
    g.stroke();
  },
  // A flame in outline, with a smaller flame inside it.
  BLAZE: (g) => {
    g.beginPath();
    g.moveTo(0, -48);
    g.bezierCurveTo(30, -18, 32, 12, 22, 30);
    g.bezierCurveTo(13, 46, -13, 46, -22, 30);
    g.bezierCurveTo(-32, 10, -15, -4, -11, -22);
    g.bezierCurveTo(-4, -11, 4, -21, 0, -48);
    g.stroke();
    g.beginPath();
    g.moveTo(0, -4);
    g.bezierCurveTo(13, 10, 13, 26, 6, 33);
    g.bezierCurveTo(2, 37, -2, 37, -6, 33);
    g.bezierCurveTo(-13, 26, -9, 14, 0, -4);
    g.stroke();
  },
  // A six-armed ice crystal.
  ARCTIC: (g) => {
    for (let arm = 0; arm < 6; arm++) {
      g.save();
      g.rotate((arm * Math.PI) / 3);
      g.beginPath();
      g.moveTo(0, -8);
      g.lineTo(0, -46);
      g.moveTo(0, -24);
      g.lineTo(-11, -35);
      g.moveTo(0, -24);
      g.lineTo(11, -35);
      g.stroke();
      g.restore();
    }
    g.beginPath();
    for (let k = 0; k < 6; k++) g.lineTo(8 * Math.sin((k * Math.PI) / 3), -8 * Math.cos((k * Math.PI) / 3));
    g.closePath();
    g.stroke();
  },
};

/** Fonts that ship with macOS, with plain fallbacks. */
const SANS = "'Avenir Next', 'Futura', 'Helvetica Neue', Arial, sans-serif";

/** Text with extra space between the letters, centred on x. `track` is
 *  the gap as a share of the font size. */
function spaced(g: CanvasRenderingContext2D, text: string, x: number, y: number, track: number) {
  const size = parseFloat(/(\d+(?:\.\d+)?)px/.exec(g.font)?.[1] ?? "10");
  const gap = size * track;
  const widths = [...text].map((ch) => g.measureText(ch).width);
  const total = widths.reduce((a, w) => a + w, 0) + gap * (text.length - 1);
  let at = x - total / 2;
  const align = g.textAlign;
  g.textAlign = "left";
  [...text].forEach((ch, i) => {
    g.fillText(ch, at, y);
    at += widths[i] + gap;
  });
  g.textAlign = align;
}

/** What each part of the print is made of: the colour it shows, or (for the
 *  finish map) how rough and how metallic it is. */
type Inks = { bare: string; body: string; foil: string; text: string };
/** Roughness in green and metalness in blue, as three.js reads them. Bare
 *  aluminium is bright and smooth, the printed ink matte, the foil a
 *  smooth full metal. */
const FINISH: Inks = { bare: "rgb(0,77,230)", body: "rgb(0,140,70)", foil: "rgb(0,60,255)", text: "rgb(0,140,70)" };

/** The label wraps the lathe: u runs around the can, v from base to lid.
 *  Front and back carry the same design: a foil emblem in a fine ring,
 *  the name in wide-spaced capitals with a short foil rule and the tagline
 *  under it, the volume at the foot, and a fine foil rule round the top
 *  and bottom of the wall. Drawn once for colour and once for the finish. */
function paintLabel(g: CanvasRenderingContext2D, w: number, h: number, brand: Brand, ink: Inks) {
  g.fillStyle = ink.bare;
  g.fillRect(0, 0, w, h);
  // Canvas y grows downward while v grows toward the lid.
  const top = h * (1 - WALL_V1);
  const bottom = h * (1 - WALL_V0);
  const tall = bottom - top;
  g.fillStyle = ink.body;
  g.fillRect(0, h * (1 - PRINT_V1), w, h * (PRINT_V1 - PRINT_V0));
  // Fine double rules round the top and the foot of the wall.
  g.fillStyle = ink.foil;
  for (const [y, t] of [[top + tall * 0.045, 2], [top + tall * 0.058, 1], [bottom - tall * 0.058, 1], [bottom - tall * 0.045, 2]])
    g.fillRect(0, y, w, t);
  for (let side = 0; side < 2; side++) {
    const cx = w * (0.25 + 0.5 * side);
    // The canvas is stretched around the can, so everything is drawn
    // narrow to come out with its proper proportions.
    g.save();
    g.translate(cx, top + tall * 0.3);
    const unit = tall * 0.0024;
    g.scale(unit * LABEL_SQUEEZE, unit);
    g.strokeStyle = ink.foil;
    g.lineJoin = "round";
    g.lineCap = "round";
    g.lineWidth = 2.2;
    g.beginPath();
    g.arc(0, 0, 66, 0, Math.PI * 2);
    g.stroke();
    g.lineWidth = 0.9;
    g.beginPath();
    g.arc(0, 0, 72, 0, Math.PI * 2);
    g.stroke();
    g.lineWidth = 3.4;
    EMBLEMS[brand.name]?.(g);
    g.restore();

    g.save();
    g.translate(cx, 0);
    g.scale(LABEL_SQUEEZE, 1);
    g.textBaseline = "middle";
    g.textAlign = "center";
    g.fillStyle = ink.foil;
    g.font = `600 ${Math.round(tall * 0.072)}px ${SANS}`;
    spaced(g, brand.name, 0, top + tall * 0.6, 0.32);
    g.fillRect(-tall * 0.05, top + tall * 0.66, tall * 0.1, 2);
    g.fillStyle = ink.text;
    g.font = `500 ${Math.round(tall * 0.024)}px ${SANS}`;
    spaced(g, brand.line, 0, top + tall * 0.7, 0.42);
    g.globalAlpha = 0.9;
    g.font = `500 ${Math.round(tall * 0.021)}px ${SANS}`;
    spaced(g, "500 ML", 0, top + tall * 0.88, 0.4);
    g.restore();
  }
  // Small print up the seam between the two faces.
  for (const at of [0, 0.5]) {
    g.save();
    g.translate(w * at + w * 0.02, top + tall * 0.5);
    g.rotate(-Math.PI / 2);
    g.scale(1, LABEL_SQUEEZE);
    g.fillStyle = ink.text;
    g.globalAlpha = 0.55;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.font = `500 ${Math.round(tall * 0.016)}px ${SANS}`;
    spaced(g, "CARBONATED · NO. 0" + (BRANDS.indexOf(brand) + 1), 0, 0, 0.4);
    g.restore();
  }
}

function labelMaps(brand: Brand) {
  const make = (ink: Inks) => {
    const c = document.createElement("canvas");
    c.width = 2048;
    c.height = 2048;
    paintLabel(c.getContext("2d")!, c.width, c.height, brand, ink);
    const texture = new THREE.CanvasTexture(c);
    texture.wrapS = THREE.RepeatWrapping;
    texture.anisotropy = 8;
    return texture;
  };
  const color = make({ bare: "#cfd4d6", body: brand.body, foil: brand.foil, text: brand.text });
  color.colorSpace = THREE.SRGBColorSpace;
  return { color, finish: make(FINISH) };
}

/** The user's own picture as the can's print: the same picture on the front
 *  and the back half of the wall, each half filled edge to edge (cropped to
 *  the wall's proportions, CUSTOM_ASPECT wide to 1 tall). */
export const CUSTOM_ASPECT = (Math.PI * RADIUS) / (WALL_TO - WALL_FROM);
let custom: THREE.CanvasTexture | null = null;
export function customLabel() {
  return custom;
}
export async function setCustomLabel(dataUrl: string) {
  if (!dataUrl) { custom = null; return; }
  const img = new Image();
  img.src = dataUrl;
  await img.decode();
  const w = 1024, h = 1024;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  g.fillStyle = "#cfd4d6";
  g.fillRect(0, 0, w, h);
  const top = h * (1 - WALL_V1);
  const tall = h * (WALL_V1 - WALL_V0);
  // Crop the picture to the wall's shape, centred.
  let sw = img.width, sh = img.height;
  if (sw / sh > CUSTOM_ASPECT) sw = sh * CUSTOM_ASPECT;
  else sh = sw / CUSTOM_ASPECT;
  const sx = (img.width - sw) / 2, sy = (img.height - sh) / 2;
  for (let side = 0; side < 2; side++) g.drawImage(img, sx, sy, sw, sh, side * (w / 2), top, w / 2, tall);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = THREE.RepeatWrapping;
  t.anisotropy = 8;
  custom = t;
}

function materialFor(brand: Brand) {
  let material = materials.get(brand.name);
  if (!material) {
    const { color, finish } = labelMaps(brand);
    // The finish map sets roughness and metalness point by point; these
    // multiply it.
    material = new THREE.MeshStandardMaterial({
      map: color,
      roughnessMap: finish,
      metalnessMap: finish,
      metalness: 1,
      roughness: 1,
      envMapIntensity: 1.15,
    });
    materials.set(brand.name, material);
  }
  return material;
}

/** A user's picture is printed as before: one even, fairly glossy metal. */
const CUSTOM_FINISH = { metalness: 0.85, roughness: 0.32 };

/** Where the tab and the opening sit on the lid of a pristine can. */
const TAB_AT = [0, HALF - 2.2, 7] as const;
const MOUTH_AT = [0, HALF - 3.7, -9] as const;

/** Turn at which the front of the label faces the viewer. */
const FACING = -Math.PI / 2;

/** A can. The group follows the physics body; the inner mesh only spins. */
export class CanMesh {
  readonly group = new THREE.Group();
  private readonly mesh: THREE.Mesh;
  private readonly mouth = new THREE.Mesh(mouthGeometry, mouthMaterial);
  private readonly tab = new THREE.Mesh(tabGeometry, tabMaterial);
  /** Own copy (sharing the label texture) so each can flushes separately. */
  private readonly material: THREE.MeshStandardMaterial;
  /** Turn about the can's own axis. Starts with the label facing out, give
   *  or take a little so a row of cans does not look stamped. */
  private spin = FACING + (Math.random() - 0.5) * 0.5;

  /** `style` picks which of CRUSH_STYLES this can will crush into. */
  private crushShown = 0;

  constructor(brand: Brand, private readonly style: number) {
    this.material = materialFor(brand).clone();
    this.ownMap = this.material.map;
    this.ownFinish = this.material.roughnessMap;
    if (custom) this.relabel(custom);
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.morphTargetInfluences = new Array(2 + CRUSH_STYLES.length).fill(0);
    this.mouth.visible = false;
    this.mesh.add(this.tab, this.mouth);
    this.mesh.rotation.y = this.spin;
    this.group.add(this.mesh);
  }

  private readonly ownMap: THREE.Texture | null;
  private readonly ownFinish: THREE.Texture | null;
  /** Print the user's picture, or the can's own brand again (null). */
  relabel(map: THREE.Texture | null) {
    this.material.map = map ?? this.ownMap;
    this.material.roughnessMap = this.material.metalnessMap = map ? null : this.ownFinish;
    this.material.metalness = map ? CUSTOM_FINISH.metalness : 1;
    this.material.roughness = map ? CUSTOM_FINISH.roughness : 1;
    this.material.needsUpdate = true;
  }

  /** Pose from the physics state, in y-down screen pixels. */
  update(
    x: number, y: number, angle: number, vx: number, vy: number, dt: number, screenH: number,
    look: Look,
  ) {
    // Past half pressure the can starts to tremble.
    const shake = Math.max(0, look.swell - 0.5) * 5;
    this.group.position.set(x + (Math.random() - 0.5) * shake, screenH - y + (Math.random() - 0.5) * shake, 0);
    // A very swollen belly also throbs a little.
    const throb = look.swell > 0.45 ? 1 + 0.08 * Math.sin(performance.now() / 45) : 1;
    // Eased so even a lightly shaken can is visibly rounder than a calm one.
    this.mesh.morphTargetInfluences![0] = Math.pow(look.swell, 0.6) * throb;
    // The can snaps to each new crush level rather than sliding to it.
    this.crushShown += (look.crush - this.crushShown) * Math.min(1, dt * 22);
    if (Math.abs(look.crush - this.crushShown) < 0.002) this.crushShown = look.crush;
    const given = crushShare(this.crushShown);
    this.mesh.morphTargetInfluences![1 + (this.style % CRUSH_STYLES.length)] = given;
    // Dented all over from the first press; the dents stay as it collapses.
    this.mesh.morphTargetInfluences![1 + CRUSH_STYLES.length] = Math.min(1, this.crushShown * 2.5);
    this.mouth.visible = look.open;
    // The tab and the opening ride on the lid, wherever crushing takes it.
    const bend = CRUSH_STYLES[this.style % CRUSH_STYLES.length].bend;
    for (const [part, rest] of [[this.tab, TAB_AT], [this.mouth, MOUTH_AT]] as const) {
      const [vx2, by, vz2] = bend(-rest[2], rest[1], rest[0]);
      const bx = vz2;
      const bz = -vx2;
      part.position.set(
        rest[0] + (bx - rest[0]) * given, rest[1] + (by - rest[1]) * given, rest[2] + (bz - rest[2]) * given,
      );
    }
    this.material.color.lerpColors(PLAIN, FLUSH, look.swell * 0.75);
    this.material.emissive.copy(FLUSH).multiplyScalar(look.swell * 0.25);
    // The crushed shape, including how much shorter it is, lives in the
    // morph target; the mesh only shrinks when a can is being cleared away.
    this.mesh.scale.setScalar(look.scale * CAN_SCALE);
    this.group.rotation.z = -angle;
    // A flat physics body cannot roll, so a can lying down turns about its
    // own axis in proportion to how fast it slides along that axis.
    const sin = Math.sin(angle);
    const along = vx * sin - vy * Math.cos(angle);
    // A crushed can no longer rolls, and turns to show its crushed face.
    this.spin += (along / (RADIUS * CAN_SCALE)) * dt * sin * sin * (1 - look.crush);
    if (look.crush > 0) {
      const off = Math.atan2(Math.sin(FACING - this.spin), Math.cos(FACING - this.spin));
      this.spin += off * Math.min(1, look.crush * 12 * dt + (look.crush >= 1 ? 0.2 : 0));
    }
    this.mesh.rotation.y = this.spin;
  }
}
