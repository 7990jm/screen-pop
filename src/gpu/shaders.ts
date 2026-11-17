// WGSL for the GPU liquid: an MLS-MPM solver (Hu et al. 2018; the fluid
// formulation follows nialltl's "Incremental MPM" notes) and its drawing.
//
// Particles carry mass and momentum. Each step they hand both to a grid
// (P2G), pressure and gravity act on the grid, and particles read their new
// velocity back (G2P). The grid makes neighbour search unnecessary, which is
// what lets a GPU run tens of times more particles than the CPU solver.
//
// Units inside the solver: lengths in grid cells, and a time unit chosen so
// that the published gravity constant (0.3) applies unchanged. The step is
// half the published 0.2 so liquid may move twice as fast before it would
// cross more than a cell a step; at the old limit falling liquid crawled.

export const MAX_BOXES = 64;
export const MAX_LEDGES = 32;
/** Floats in the uniform block: five vec4 of scalars, then the arrays. */
export const UNIFORM_FLOATS = (5 + MAX_BOXES * 2 + MAX_LEDGES) * 4;

const common = /* wgsl */ `
struct Particle {
  pos: vec2f,
  vel: vec2f,
  // Affine velocity matrix C, column-major: (c00, c10, c01, c11).
  c: vec4f,
  color: vec3f,
  // 1 for live liquid, 0 for an unused or drained slot.
  mass: f32,
}
struct Cell { vx: atomic<i32>, vy: atomic<i32>, mass: atomic<i32>, pad: i32 }
struct Uniforms {
  // grid width, grid height, particle slots in use, floor row
  a: vec4f,
  // gravity x, y; one-off velocity kick x, y (already divided per step)
  g: vec4f,
  // drain x, y (cells), drain open (0/1), share of liquid to remove this step
  d: vec4f,
  // random seed, box count, ledge count, unused
  e: vec4f,
  // used only by the FLIP solver
  h: vec4f,
  // per box: (centre x, centre y, cos, sin), (half width, half height, 0, 0)
  boxes: array<vec4f, ${64 * 2}>,
  // per ledge: (x1, x2, y, 0)
  ledges: array<vec4f, 32>,
}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read_write> P: array<Particle>;
@group(0) @binding(2) var<storage, read_write> G: array<Cell>;
@group(0) @binding(3) var<storage, read_write> GV: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> H: array<f32>;

// Many particles add to the same cell at once, which only integers can do
// atomically; values are stored as fixed point.
const FP: f32 = 65536.0;
const DT: f32 = 0.1;
const REST_DENSITY: f32 = 4.0;
const STIFFNESS: f32 = 10.0;
const VISCOSITY: f32 = 0.025;
const MAX_SPEED: f32 = 9.0;

fn cellIndex(c: vec2i) -> i32 {
  let w = i32(U.a.x);
  let h = i32(U.a.y);
  if (c.x < 0 || c.y < 0 || c.x >= w || c.y >= h) { return -1; }
  return c.y * w + c.x;
}

// Quadratic B-spline weights of the three cells around a particle.
fn weights(pos: vec2f, cell: vec2i) -> array<vec2f, 3> {
  let d = pos - vec2f(cell) - 0.5;
  return array<vec2f, 3>(0.5 * (0.5 - d) * (0.5 - d), 0.75 - d * d, 0.5 * (0.5 + d) * (0.5 + d));
}
`;

export const compute = /* wgsl */ `${common}
@compute @workgroup_size(64)
fn clearGrid(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= u32(U.a.x * U.a.y)) { return; }
  atomicStore(&G[id.x].vx, 0);
  atomicStore(&G[id.x].vy, 0);
  atomicStore(&G[id.x].mass, 0);
}

// Particle to grid, first pass: mass and momentum.
@compute @workgroup_size(64)
fn scatter(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= u32(U.a.z)) { return; }
  let p = P[id.x];
  if (p.mass <= 0.0) { return; }
  let cell = vec2i(floor(p.pos));
  let w = weights(p.pos, cell);
  for (var gx = 0; gx < 3; gx++) {
    for (var gy = 0; gy < 3; gy++) {
      let at = cell + vec2i(gx - 1, gy - 1);
      let i = cellIndex(at);
      if (i < 0) { continue; }
      let weight = w[gx].x * w[gy].y;
      let dist = vec2f(at) - p.pos + 0.5;
      let q = vec2f(p.c.x * dist.x + p.c.z * dist.y, p.c.y * dist.x + p.c.w * dist.y);
      let m = weight * p.mass;
      atomicAdd(&G[i].mass, i32(m * FP));
      atomicAdd(&G[i].vx, i32(m * (p.vel.x + q.x) * FP));
      atomicAdd(&G[i].vy, i32(m * (p.vel.y + q.y) * FP));
    }
  }
}

// Particle to grid, second pass: pressure. Density is read back off the
// grid, turned into pressure by an equation of state, and pushed onto the
// surrounding cells as momentum.
@compute @workgroup_size(64)
fn pressure(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= u32(U.a.z)) { return; }
  let p = P[id.x];
  if (p.mass <= 0.0) { return; }
  let cell = vec2i(floor(p.pos));
  let w = weights(p.pos, cell);
  var density = 0.0;
  for (var gx = 0; gx < 3; gx++) {
    for (var gy = 0; gy < 3; gy++) {
      let i = cellIndex(cell + vec2i(gx - 1, gy - 1));
      if (i < 0) { continue; }
      density += f32(atomicLoad(&G[i].mass)) / FP * w[gx].x * w[gy].y;
    }
  }
  if (density <= 0.0) { return; }
  let volume = p.mass / density;
  // Capped: liquid packed far too tightly (a burst leaving a can) would
  // otherwise be blown apart in every direction. No negative pressure
  // either: that is tension, and it made the liquid cling in ropes like
  // slime instead of breaking into drops.
  let squeeze = min(1.6, density / REST_DENSITY);
  let pr = max(0.0, STIFFNESS * (squeeze * squeeze * squeeze * squeeze - 1.0));
  let shear = VISCOSITY * (p.c.y + p.c.z);
  // stress = -pressure * I + viscosity * strain, scaled as in MLS-MPM eq. 16
  let k = -volume * 4.0 * DT;
  let s00 = k * (-pr + VISCOSITY * p.c.x);
  let s11 = k * (-pr + VISCOSITY * p.c.w);
  let s01 = k * shear;
  for (var gx = 0; gx < 3; gx++) {
    for (var gy = 0; gy < 3; gy++) {
      let at = cell + vec2i(gx - 1, gy - 1);
      let i = cellIndex(at);
      if (i < 0) { continue; }
      let weight = w[gx].x * w[gy].y;
      let dist = vec2f(at) - p.pos + 0.5;
      atomicAdd(&G[i].vx, i32((s00 * dist.x + s01 * dist.y) * weight * FP));
      atomicAdd(&G[i].vy, i32((s01 * dist.x + s11 * dist.y) * weight * FP));
    }
  }
}

// Grid update: momentum to velocity, gravity, and everything solid.
@compute @workgroup_size(64)
fn updateGrid(@builtin(global_invocation_id) id: vec3u) {
  let w = u32(U.a.x);
  let h = u32(U.a.y);
  if (id.x >= w * h) { return; }
  let m = f32(atomicLoad(&G[id.x].mass)) / FP;
  if (m < 1e-4) { GV[id.x] = vec4f(0.0); return; }
  var v = vec2f(f32(atomicLoad(&G[id.x].vx)), f32(atomicLoad(&G[id.x].vy))) / FP / m;
  v += DT * U.g.xy;
  let x = i32(id.x % w);
  let y = i32(id.x / w);
  let at = vec2f(f32(x), f32(y)) + 0.5;

  // An open drain draws liquid toward the hole from all round it.
  if (U.d.z > 0.5) {
    let to = U.d.xy - at;
    let away = length(to);
    if (away < 90.0 && away > 0.5) { v += to / away * 0.9 * (1.0 - away / 90.0) * DT; }
    // The film lying on the floor further off is drawn along it too.
    if (f32(y) >= U.a.w - 5.0) { v.x += sign(to.x) * 0.35 * DT; }
  }

  // Cans: liquid cannot move inside one.
  for (var b = 0u; b < u32(U.e.y); b++) {
    let box = U.boxes[b * 2u];
    let size = U.boxes[b * 2u + 1u];
    let r = at - box.xy;
    let local = vec2f(box.z * r.x + box.w * r.y, -box.w * r.x + box.z * r.y);
    if (abs(local.x) < size.x && abs(local.y) < size.y) { v = vec2f(0.0); }
  }
  // Window ledges hold up liquid falling onto them and nothing else.
  for (var l = 0u; l < u32(U.e.z); l++) {
    let ledge = U.ledges[l];
    if (at.x > ledge.x && at.x < ledge.y && at.y > ledge.z - 1.0 && at.y < ledge.z + 1.0 && v.y > 0.0) {
      v = vec2f(v.x * 0.97, 0.0);
    }
  }
  // Walls, floor, and a ceiling far above the screen.
  // (Light friction only: these apply several hundred times a second, and
  // anything stronger glues the liquid to the floor.)
  if (x < 2 && v.x < 0.0) { v = vec2f(0.0, v.y * 0.985); }
  if (x > i32(w) - 3 && v.x > 0.0) { v = vec2f(0.0, v.y * 0.985); }
  if (f32(y) >= U.a.w - 1.0 && v.y > 0.0) { v = vec2f(v.x * 0.9992, 0.0); }
  if (y < 2 && v.y < 0.0) { v.y = 0.0; }
  GV[id.x] = vec4f(v, m, 0.0);
}

fn hash(n: u32) -> f32 {
  var x = n * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  return f32((x >> 22u) ^ x) / 4294967295.0;
}

// Grid to particle: new velocity and affine matrix, then move.
@compute @workgroup_size(64)
fn gather(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= u32(U.a.z)) { return; }
  var p = P[id.x];
  if (p.mass <= 0.0) { return; }
  let cell = vec2i(floor(p.pos));
  let w = weights(p.pos, cell);
  var v = vec2f(0.0);
  var b = vec4f(0.0);
  for (var gx = 0; gx < 3; gx++) {
    for (var gy = 0; gy < 3; gy++) {
      let at = cell + vec2i(gx - 1, gy - 1);
      let i = cellIndex(at);
      if (i < 0) { continue; }
      let weight = w[gx].x * w[gy].y;
      let dist = vec2f(at) - p.pos + 0.5;
      let cv = GV[i].xy * weight;
      v += cv;
      b += vec4f(cv.x * dist.x, cv.y * dist.x, cv.x * dist.y, cv.y * dist.y);
    }
  }
  v += U.g.zw;
  let speed = length(v);
  if (speed > MAX_SPEED) { v *= MAX_SPEED / speed; }
  p.c = b * 4.0;
  p.vel = v;
  p.pos = clamp(p.pos + v * DT, vec2f(1.5, 1.5), vec2f(U.a.x - 1.5, U.a.w - 0.5));

  // Down the drain, or cleared away.
  if (U.d.z > 0.5 && distance(p.pos, U.d.xy) < 8.0) { p.mass = 0.0; }
  if (U.d.w > 0.0 && hash(id.x * 2654435761u + u32(U.e.x)) < U.d.w) { p.mass = 0.0; }
  P[id.x] = p;
}

// How deep the pool is in each column, for floating the cans. Only liquid
// standing on the floor counts, not a puddle up on a window ledge.
@compute @workgroup_size(64)
fn measure(@builtin(global_invocation_id) id: vec3u) {
  let w = u32(U.a.x);
  if (id.x >= w) { return; }
  var depth = 0.0;
  var gap = 0;
  var y = i32(U.a.w) - 1;
  while (y >= 0 && gap < 2) {
    if (GV[u32(y) * w + id.x].z > 1.2) { depth = U.a.w - f32(y); gap = 0; } else { gap++; }
    y--;
  }
  H[id.x] = depth;
}
`;

export const draw = /* wgsl */ `
struct Particle { pos: vec2f, vel: vec2f, c: vec4f, color: vec3f, mass: f32 }
struct View {
  // screen size in pixels, cell size in pixels, blob radius in pixels
  a: vec4f,
  // grid rows above the top of the screen, time (s), fizz (0 to 1), how
  // much a drop is stretched per unit of its speed
  b: vec4f,
}
@group(0) @binding(0) var<uniform> V: View;
@group(0) @binding(1) var<storage, read> P: array<Particle>;

struct Blob { @builtin(position) at: vec4f, @location(0) uv: vec2f, @location(1) color: vec3f }

@vertex
fn blobVertex(@builtin(vertex_index) corner: u32, @builtin(instance_index) i: u32) -> Blob {
  let quad = array<vec2f, 6>(vec2f(-1, -1), vec2f(1, -1), vec2f(-1, 1), vec2f(-1, 1), vec2f(1, -1), vec2f(1, 1));
  let p = P[i];
  var out: Blob;
  // Dead slots are parked off-screen.
  let centre = select(vec2f(-9999.0), (p.pos - vec2f(0.0, V.b.x)) * V.a.z, p.mass > 0.0);
  // Fast liquid is drawn stretched along its motion, so a falling stream
  // joins up into one ribbon instead of breaking into separate beads.
  let speed = length(p.vel);
  let along = select(vec2f(0.0, 1.0), p.vel / max(speed, 1e-4), speed * V.b.w > 0.03);
  let across = vec2f(-along.y, along.x);
  // Only a little, and narrowed as it lengthens so the drop keeps its
  // size: stretched freely, a flying drop became a leaf many times too big.
  let stretch = 1.0 + min(0.7, speed * V.b.w);
  let px = centre + (across * quad[corner].x / sqrt(stretch) + along * quad[corner].y * stretch) * V.a.w;
  out.at = vec4f(px.x / V.a.x * 2.0 - 1.0, 1.0 - px.y / V.a.y * 2.0, 0.0, 1.0);
  out.uv = quad[corner];
  out.color = p.color;
  return out;
}

// Each particle is a soft blob; they are summed, and the sum is thresholded
// in the second pass to give one continuous surface.
@fragment
fn blobFragment(in: Blob) -> @location(0) vec4f {
  let d = dot(in.uv, in.uv);
  if (d > 1.0) { discard; }
  let w = (1.0 - d) * (1.0 - d) * 0.17;
  return vec4f(in.color * w, w);
}

@group(0) @binding(2) var field: texture_2d<f32>;
@group(0) @binding(3) var smooth_: sampler;

struct Screen { @builtin(position) at: vec4f, @location(0) uv: vec2f }

@vertex
fn screenVertex(@builtin(vertex_index) i: u32) -> Screen {
  let corner = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var out: Screen;
  out.at = vec4f(corner * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(corner.x, 1.0 - corner.y);
  return out;
}

fn hash2(p: vec2f) -> f32 { return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453); }

// One layer of rising bubbles: columns cell.x wide, a bubble every
// cell.y up each column, each column at its own speed.
fn bubbles(p: vec2f, cell: vec2f, speed: f32, radius: f32, time: f32, fizz: f32) -> f32 {
  let column = floor(p.x / cell.x);
  let rise = speed * (0.6 + 0.8 * hash2(vec2f(column, 3.0)));
  let y = p.y + time * rise + hash2(vec2f(column, 7.0)) * cell.y;
  let row = floor(y / cell.y);
  let id = vec2f(column, row);
  if (hash2(id + 11.0) > fizz * 0.75) { return 0.0; }
  let wobble = sin(time * 3.0 + hash2(id) * 6.28) * cell.x * 0.12;
  let centre = vec2f((column + 0.25 + 0.5 * hash2(id + 5.0)) * cell.x + wobble, (row + 0.5) * cell.y);
  let r = radius * (0.6 + 0.8 * hash2(id + 2.0));
  let dist = length(vec2f(p.x, y) - centre);
  return smoothstep(r, r - 0.9, dist) * (0.35 + 0.65 * smoothstep(r - 1.6, r - 0.4, dist));
}

@fragment
fn screenFragment(in: Screen) -> @location(0) vec4f {
  let t = textureSample(field, smooth_, in.uv);
  let texel = 1.0 / vec2f(textureDimensions(field));
  // Sampled well apart, so the slope follows the body of liquid rather than
  // the grain of individual particles.
  let l = textureSample(field, smooth_, in.uv - vec2f(texel.x * 4.0, 0.0)).a;
  let r = textureSample(field, smooth_, in.uv + vec2f(texel.x * 4.0, 0.0)).a;
  let u = textureSample(field, smooth_, in.uv - vec2f(0.0, texel.y * 4.0)).a;
  let d = textureSample(field, smooth_, in.uv + vec2f(0.0, texel.y * 4.0)).a;
  let T = 0.2;
  let inside = smoothstep(T - 0.03, T + 0.03, t.a);
  if (inside <= 0.0) { discard; }
  // Colour is taken from a wide neighbourhood: drinks poured together then
  // read as one blended liquid rather than a confetti of separate specks.
  var mixed = t;
  for (var k = 1; k <= 3; k++) {
    let o = f32(k) * 7.0;
    mixed += textureSample(field, smooth_, in.uv + vec2f(texel.x * o, 0.0));
    mixed += textureSample(field, smooth_, in.uv - vec2f(texel.x * o, 0.0));
    mixed += textureSample(field, smooth_, in.uv + vec2f(0.0, texel.y * o));
    mixed += textureSample(field, smooth_, in.uv - vec2f(0.0, texel.y * o));
  }
  var col = mixed.rgb / max(mixed.a, 1e-3);
  // How much liquid lies behind this pixel: thin sheets and streams are
  // clear and pale like poured drink, only a deep pool takes on full colour.
  // (A flat, opaque colour is what made it look like slime.)
  let body = smoothstep(T, T + 1.4, t.a);
  col = mix(mix(col, vec3f(1.0), 0.38), col, body);
  // The slope of the summed field stands in for a surface normal.
  // Deep liquid saturates the sum; its slope there is noise, not surface.
  let depth = smoothstep(T + 0.9, T + 0.1, t.a);
  let n = normalize(vec3f((l - r) * 1.6 * depth, (d - u) * 1.6 * depth, 1.0));
  let shine = pow(max(dot(n, normalize(vec3f(-0.45, 0.6, 0.65))), 0.0), 40.0);
  // A thin bright rim, as light catches the edge of water.
  let edge = 1.0 - smoothstep(T, T + 0.06, t.a);
  col = mix(col, vec3f(1.0), edge * 0.28) + shine * 0.7;
  let fizz = V.b.z;
  if (fizz > 0.01) {
    let p = in.uv * V.a.xy;
    // Carbonation: two sizes of bubble rising through the liquid…
    let b = bubbles(p, vec2f(15.0, 46.0), 55.0, 2.1, V.b.y, fizz) + bubbles(p + 37.0, vec2f(23.0, 71.0), 80.0, 3.0, V.b.y, fizz);
    col = mix(col, vec3f(1.0), min(1.0, b) * 0.6 * body);
    // …and a frothy head where the surface faces up.
    let top = clamp((d - u) * 6.0, 0.0, 1.0);
    let head = (1.0 - smoothstep(T, T + 0.5, t.a)) * top * fizz;
    let froth = 0.55 + 0.45 * hash2(floor(p / 3.0) + floor(V.b.y * 6.0));
    col = mix(col, vec3f(1.0), head * froth * 0.8);
  }
  let a = inside * (0.5 + 0.32 * body);
  return vec4f(col * a, a);
}
`;
