import * as THREE from "three";
import { CAN_SCALE, DESIGN_H, DESIGN_W, SWOLLEN_WIDTH } from "../physics/protocol";

/** How a can should look this frame, beyond where it is. */
export type Look = { swell: number; crush: number; scale: number; open: boolean };

export type Brand = { name: string; body: string; accent: string; text: string; drink: number };

/** Fictional brands only: no real trademarks or logos. The can itself is
 *  the tall energy-drink shape with a dark, neon-accented look.
 *  Licensed artwork is meant to replace these later. */
// The drinks' colours follow how reviewers describe real energy drinks poured
// into a glass (energydrinkmania.net, opened 2026-11-18): "light, slightly
// cloudy lime green", "almost opaque with an orange color", "cloudy light
// blue ... almost like it's glowing". The hex values are our reading of those
// words, not measured from anything.
export const BRANDS: Brand[] = [
  { name: "VOLT", body: "#0b0e0b", accent: "#7dff3a", text: "#7dff3a", drink: 0xc4ea5e },
  { name: "BLAZE", body: "#160f0d", accent: "#ff5a1c", text: "#ff8a2a", drink: 0xff9a3c },
  { name: "ARCTIC", body: "#eef4f8", accent: "#2a7bff", text: "#1d5fd6", drink: 0x8fd6ff },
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

/** Each brand's emblem, drawn in a 100-unit box centred on the origin.
 *  All three are original marks. */
const EMBLEMS: Record<string, (g: CanvasRenderingContext2D) => void> = {
  // A lightning bolt.
  VOLT: (g) => {
    g.beginPath();
    for (const [x, y] of [[12, -50], [-26, 6], [-4, 6], [-14, 50], [28, -10], [4, -10], [22, -50]]) g.lineTo(x, y);
    g.closePath();
    g.fill();
  },
  // A flame.
  BLAZE: (g) => {
    g.beginPath();
    g.moveTo(0, -50);
    g.bezierCurveTo(34, -18, 36, 12, 24, 32);
    g.bezierCurveTo(14, 50, -14, 50, -24, 32);
    g.bezierCurveTo(-36, 10, -16, -4, -12, -24);
    g.bezierCurveTo(-4, -12, 4, -22, 0, -50);
    g.fill();
  },
  // A six-armed ice crystal.
  ARCTIC: (g) => {
    g.lineWidth = 9;
    g.lineCap = "round";
    for (let arm = 0; arm < 6; arm++) {
      g.save();
      g.rotate((arm * Math.PI) / 3);
      g.beginPath();
      g.moveTo(0, 0);
      g.lineTo(0, -46);
      g.moveTo(0, -26);
      g.lineTo(-13, -38);
      g.moveTo(0, -26);
      g.lineTo(13, -38);
      g.stroke();
      g.restore();
    }
  },
};

/** The label wraps the lathe: u runs around the can, v from base to lid.
 *  Laid out like a tall energy-drink can: a big upright emblem, the name
 *  across the can beneath it, small print at the foot. The same design is
 *  printed on the front and the back. */
function labelTexture(brand: Brand) {
  const w = 1024;
  const h = 1024;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  g.fillStyle = "#cfd4d6";
  g.fillRect(0, 0, w, h);
  // Canvas y grows downward while v grows toward the lid.
  const top = h * (1 - WALL_V1);
  const bottom = h * (1 - WALL_V0);
  const tall = bottom - top;
  g.fillStyle = brand.body;
  g.fillRect(0, h * (1 - PRINT_V1), w, h * (PRINT_V1 - PRINT_V0));
  // A thin band of small print round the top of the wall.
  g.fillStyle = brand.accent;
  g.fillRect(0, top + 5, w, 3);
  for (let side = 0; side < 2; side++) {
    const cx = w * (0.25 + 0.5 * side);
    g.save();
    g.translate(cx, top + tall * 0.335);
    // The canvas is stretched around the can, so shapes are drawn narrow
    // to come out with their proper proportions.
    const unit = tall * 0.0054;
    g.scale(unit * LABEL_SQUEEZE, unit);
    g.fillStyle = brand.accent;
    g.strokeStyle = brand.accent;
    EMBLEMS[brand.name]?.(g);
    g.restore();

    g.save();
    g.translate(cx, top + tall * 0.715);
    g.scale(LABEL_SQUEEZE, 1);
    g.fillStyle = brand.text;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.font = `900 ${Math.round(tall * 0.108)}px Impact, 'Arial Black', sans-serif`;
    g.fillText(brand.name, 0, 0);
    g.font = `700 ${Math.round(tall * 0.036)}px Arial, sans-serif`;
    g.fillText("E N E R G Y", 0, tall * 0.085);
    g.globalAlpha = 0.7;
    g.font = `600 ${Math.round(tall * 0.03)}px Arial, sans-serif`;
    g.fillText("500 ml", 0, tall * 0.215);
    g.restore();
  }
  const texture = new THREE.CanvasTexture(c);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.anisotropy = 8;
  return texture;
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
    material = new THREE.MeshStandardMaterial({
      map: labelTexture(brand),
      metalness: 0.85,
      roughness: 0.32,
      envMapIntensity: 1.15,
    });
    materials.set(brand.name, material);
  }
  return material;
}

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
    if (custom) this.material.map = custom;
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.morphTargetInfluences = new Array(2 + CRUSH_STYLES.length).fill(0);
    this.mouth.visible = false;
    this.mesh.add(this.tab, this.mouth);
    this.mesh.rotation.y = this.spin;
    this.group.add(this.mesh);
  }

  private readonly ownMap: THREE.Texture | null;
  /** Print the user's picture, or the can's own brand again (null). */
  relabel(map: THREE.Texture | null) {
    this.material.map = map ?? this.ownMap;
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
