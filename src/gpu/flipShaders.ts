// WGSL for the water solver: FLIP (Brackbill & Ruppel 1986; Zhu & Bridson
// 2005, "Animating Sand as a Fluid") on a staggered grid, with the density
// correction used in Matthias Müller's "Ten Minute Physics" FLIP notes.
//
// Unlike the MLS-MPM solver in ./shaders, which lets liquid squash a little
// and springs it back (and so moves like jelly), this one treats liquid as
// something that cannot be squashed at all: each step it solves for the
// pressure that makes as much flow out of every cell as flows in. That is
// what gives water its quick, sloshing motion. It also needs only a few
// steps a frame instead of about ten.
//
// Layout: horizontal velocity u lives on the left face of each cell, vertical
// velocity v on its top face, pressure in the middle. Lengths are in cells,
// time in seconds.

/** Pressure sweeps per step, each a red half and a black half. */
export const PRESSURE_SWEEPS = 30;

export const flipCompute = /* wgsl */ `
struct Particle {
  pos: vec2f,
  vel: vec2f,
  c: vec4f,
  color: vec3f,
  // 1 for live liquid, 0 for an unused or drained slot.
  mass: f32,
}
// Sums gathered from the particles: momentum and weight for u and for v.
struct Cell { um: atomic<i32>, vm: atomic<i32>, uw: atomic<i32>, vw: atomic<i32> }
struct Uniforms {
  // grid width, grid height, particle slots in use, floor row
  a: vec4f,
  // gravity x, y (cells/s²); one-off velocity kick x, y (already per step)
  g: vec4f,
  // drain x, y (cells), drain open (0/1), share of liquid to remove this step
  d: vec4f,
  // random seed, box count, ledge count, time step (s)
  e: vec4f,
  // first open row under the lid, share of FLIP in the velocity update
  h: vec4f,
  // per box: (centre x, centre y, cos, sin), (half width, half height, 0, 0)
  boxes: array<vec4f, ${64 * 2}>,
  // per ledge: (x1, x2, y, 0)
  ledges: array<vec4f, 32>,
}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read_write> P: array<Particle>;
@group(0) @binding(2) var<storage, read_write> G: array<Cell>;
// u, v after forces and pressure; u, v as gathered from the particles
@group(0) @binding(3) var<storage, read_write> GV: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> H: array<f32>;
// particles in each cell
@group(0) @binding(5) var<storage, read_write> N: array<atomic<u32>>;
// pressure (the first of each pair of values; the second is unused)
@group(0) @binding(6) var<storage, read_write> PP: array<f32>;
// per cell: kind (0 air, 1 liquid, 2 solid), divergence
@group(0) @binding(7) var<storage, read_write> S: array<f32>;

// Sums are atomic integers; values are stored as fixed point.
const FP: f32 = 4096.0;
/** Particles in a cell of liquid at rest. */
const REST: f32 = 4.0;
/** How hard a cell holding more than that pushes its liquid back out
 *  (cells/s of outflow per extra particle). Without it, liquid that has
 *  been squeezed together never spreads again and the pool slowly shrinks. */
const SPREAD: f32 = 2.0;
/** How many times the resting count a neighbourhood must hold before it
 *  counts as crowded. */
const CROWDED: f32 = 1.3;
/** Over-relaxation factor for the pressure sweeps (1 would be none). */
const OVERSHOOT: f32 = 1.8;
const AIR: f32 = 0.0;
const LIQUID: f32 = 1.0;
const SOLID: f32 = 2.0;

fn cellIndex(c: vec2i) -> i32 {
  let w = i32(U.a.x);
  let h = i32(U.a.y);
  if (c.x < 0 || c.y < 0 || c.x >= w || c.y >= h) { return -1; }
  return c.y * w + c.x;
}

fn solidAt(x: i32, y: i32) -> bool {
  if (x < 1 || x >= i32(U.a.x) - 1 || y >= i32(U.a.w) || y < i32(U.h.x)) { return true; }
  let at = vec2f(f32(x), f32(y)) + 0.5;
  for (var b = 0u; b < u32(U.e.y); b++) {
    let box = U.boxes[b * 2u];
    let size = U.boxes[b * 2u + 1u];
    let r = at - box.xy;
    let local = vec2f(box.z * r.x + box.w * r.y, -box.w * r.x + box.z * r.y);
    if (abs(local.x) < size.x && abs(local.y) < size.y) { return true; }
  }
  // The row under a window ledge, so liquid landing on it is held up.
  for (var l = 0u; l < u32(U.e.z); l++) {
    let ledge = U.ledges[l];
    if (y == i32(ceil(ledge.z)) && at.x > ledge.x && at.x < ledge.y) { return true; }
  }
  return false;
}

fn kind(c: vec2i) -> f32 {
  let i = cellIndex(c);
  if (i < 0) { return SOLID; }
  return S[i * 2];
}

@compute @workgroup_size(64)
fn clearGrid(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= u32(U.a.x * U.a.y)) { return; }
  atomicStore(&G[id.x].um, 0);
  atomicStore(&G[id.x].vm, 0);
  atomicStore(&G[id.x].uw, 0);
  atomicStore(&G[id.x].vw, 0);
  atomicStore(&N[id.x], 0u);
}

// Particles hand their velocity to the four faces around them.
@compute @workgroup_size(64)
fn scatter(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= u32(U.a.z)) { return; }
  let p = P[id.x];
  if (p.mass <= 0.0) { return; }
  let home = cellIndex(vec2i(floor(p.pos)));
  if (home >= 0) { atomicAdd(&N[home], 1u); }
  let qu = p.pos - vec2f(0.0, 0.5);
  let bu = vec2i(floor(qu));
  let fu = qu - vec2f(bu);
  let qv = p.pos - vec2f(0.5, 0.0);
  let bv = vec2i(floor(qv));
  let fv = qv - vec2f(bv);
  for (var dx = 0; dx < 2; dx++) {
    for (var dy = 0; dy < 2; dy++) {
      let wu = select(1.0 - fu.x, fu.x, dx == 1) * select(1.0 - fu.y, fu.y, dy == 1);
      let iu = cellIndex(bu + vec2i(dx, dy));
      if (iu >= 0) {
        atomicAdd(&G[iu].uw, i32(wu * FP));
        atomicAdd(&G[iu].um, i32(wu * p.vel.x * FP));
      }
      let wv = select(1.0 - fv.x, fv.x, dx == 1) * select(1.0 - fv.y, fv.y, dy == 1);
      let iv = cellIndex(bv + vec2i(dx, dy));
      if (iv >= 0) {
        atomicAdd(&G[iv].vw, i32(wv * FP));
        atomicAdd(&G[iv].vm, i32(wv * p.vel.y * FP));
      }
    }
  }
}

// Sums to velocities, gravity, and what each cell is.
@compute @workgroup_size(64)
fn velocities(@builtin(global_invocation_id) id: vec3u) {
  let w = u32(U.a.x);
  if (id.x >= w * u32(U.a.y)) { return; }
  let uw = f32(atomicLoad(&G[id.x].uw)) / FP;
  let vw = f32(atomicLoad(&G[id.x].vw)) / FP;
  var u = 0.0;
  var v = 0.0;
  if (uw > 1e-4) { u = f32(atomicLoad(&G[id.x].um)) / FP / uw; }
  if (vw > 1e-4) { v = f32(atomicLoad(&G[id.x].vm)) / FP / vw; }
  var now = vec2f(u, v);
  if (uw > 1e-4) { now.x += U.e.w * U.g.x; }
  if (vw > 1e-4) { now.y += U.e.w * U.g.y; }
  GV[id.x] = vec4f(now, u, v);
  let x = i32(id.x % w);
  let y = i32(id.x / w);
  var k = AIR;
  if (solidAt(x, y)) { k = SOLID; } else if (atomicLoad(&N[id.x]) > 0u) { k = LIQUID; }
  S[id.x * 2u] = k;
}

// Nothing flows through a solid face.
@compute @workgroup_size(64)
fn boundary(@builtin(global_invocation_id) id: vec3u) {
  let w = u32(U.a.x);
  if (id.x >= w * u32(U.a.y)) { return; }
  let c = vec2i(i32(id.x % w), i32(id.x / w));
  let here = S[id.x * 2u];
  var g = GV[id.x];
  if (here == SOLID || kind(c - vec2i(1, 0)) == SOLID) { g.x = 0.0; }
  if (here == SOLID || kind(c - vec2i(0, 1)) == SOLID) { g.y = 0.0; }
  GV[id.x] = g;
}

// How much more flows out of each liquid cell than in.
@compute @workgroup_size(64)
fn divergence(@builtin(global_invocation_id) id: vec3u) {
  let w = u32(U.a.x);
  if (id.x >= w * u32(U.a.y)) { return; }
  var div = 0.0;
  if (S[id.x * 2u] == LIQUID) {
    let c = vec2i(i32(id.x % w), i32(id.x / w));
    let right = cellIndex(c + vec2i(1, 0));
    let below = cellIndex(c + vec2i(0, 1));
    let here = GV[id.x];
    var ur = 0.0;
    var vb = 0.0;
    if (right >= 0) { ur = GV[right].x; }
    if (below >= 0) { vb = GV[below].y; }
    div = ur - here.x + vb - here.y;
    // Crowding is judged over the cell and its eight neighbours, and only
    // well above the resting count. Judged cell by cell against the resting
    // count itself, the ordinary unevenness of particles at rest kept
    // setting off little outflows, and a still pool never stopped stirring.
    var count = 0.0;
    for (var dx = -1; dx <= 1; dx++) {
      for (var dy = -1; dy <= 1; dy++) {
        let n = cellIndex(c + vec2i(dx, dy));
        if (n >= 0) { count += f32(atomicLoad(&N[n])); }
      }
    }
    let crowd = count / 9.0 - REST * CROWDED;
    if (crowd > 0.0) { div -= SPREAD * crowd; }
  }
  S[id.x * 2u + 1u] = div;
  // Pressure outside the liquid is zero; inside, it starts from last step's.
  if (S[id.x * 2u] != LIQUID) { PP[id.x * 2u] = 0.0; }
}

// One half of a pressure sweep. Cells are coloured like a chessboard and
// each half updates one colour from the other, in place (red-black
// Gauss-Seidel), overshooting a little each time (successive
// over-relaxation). This settles many times faster than updating every cell
// from the previous sweep: with too few of those the pressure never quite
// held the liquid up, so a pool sagged and was forever being pushed back.
fn relax(i: u32, colour: u32) {
  let w = u32(U.a.x);
  if (i >= w * u32(U.a.y)) { return; }
  let x = i % w;
  let y = i / w;
  if ((x + y) % 2u != colour || S[i * 2u] != LIQUID) { return; }
  let c = vec2i(i32(x), i32(y));
  var sum = 0.0;
  var exits = 0.0;
  var around = array<vec2i, 4>(vec2i(1, 0), vec2i(-1, 0), vec2i(0, 1), vec2i(0, -1));
  for (var k = 0; k < 4; k++) {
    let n = cellIndex(c + around[k]);
    if (n < 0) { continue; }
    let what = S[n * 2];
    if (what == SOLID) { continue; }
    exits += 1.0;
    // Air is at zero pressure.
    if (what == LIQUID) { sum += PP[u32(n) * 2u]; }
  }
  let goal = (sum - S[i * 2u + 1u]) / max(exits, 1.0);
  let now = PP[i * 2u];
  PP[i * 2u] = now + OVERSHOOT * (goal - now);
}

@compute @workgroup_size(64)
fn pressureA(@builtin(global_invocation_id) id: vec3u) { relax(id.x, 0u); }
@compute @workgroup_size(64)
fn pressureB(@builtin(global_invocation_id) id: vec3u) { relax(id.x, 1u); }

// Let the pressure push: the flow is now balanced in every liquid cell.
@compute @workgroup_size(64)
fn project(@builtin(global_invocation_id) id: vec3u) {
  let w = u32(U.a.x);
  if (id.x >= w * u32(U.a.y)) { return; }
  let c = vec2i(i32(id.x % w), i32(id.x / w));
  let here = S[id.x * 2u];
  let p = PP[id.x * 2u];
  var g = GV[id.x];
  let left = cellIndex(c - vec2i(1, 0));
  if (left >= 0) {
    let other = S[left * 2];
    if (here == SOLID || other == SOLID) { g.x = 0.0; }
    else if (here == LIQUID || other == LIQUID) { g.x -= p - PP[u32(left) * 2u]; }
  }
  let above = cellIndex(c - vec2i(0, 1));
  if (above >= 0) {
    let other = S[above * 2];
    if (here == SOLID || other == SOLID) { g.y = 0.0; }
    else if (here == LIQUID || other == LIQUID) { g.y -= p - PP[u32(above) * 2u]; }
  }
  GV[id.x] = g;
}

fn hash(n: u32) -> f32 {
  var x = n * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  return f32((x >> 22u) ^ x) / 4294967295.0;
}

// Particles take their new velocity from the grid, then move.
@compute @workgroup_size(64)
fn gather(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= u32(U.a.z)) { return; }
  var p = P[id.x];
  if (p.mass <= 0.0) { return; }
  let dt = U.e.w;
  let qu = p.pos - vec2f(0.0, 0.5);
  let bu = vec2i(floor(qu));
  let fu = qu - vec2f(bu);
  let qv = p.pos - vec2f(0.5, 0.0);
  let bv = vec2i(floor(qv));
  let fv = qv - vec2f(bv);
  // (grid velocity, change since the particles were gathered, weight)
  var su = vec3f(0.0);
  var sv = vec3f(0.0);
  for (var dx = 0; dx < 2; dx++) {
    for (var dy = 0; dy < 2; dy++) {
      let iu = cellIndex(bu + vec2i(dx, dy));
      if (iu >= 0 && atomicLoad(&G[iu].uw) > 0) {
        let wu = select(1.0 - fu.x, fu.x, dx == 1) * select(1.0 - fu.y, fu.y, dy == 1);
        let g = GV[iu];
        su += vec3f(g.x, g.x - g.z, 1.0) * wu;
      }
      let iv = cellIndex(bv + vec2i(dx, dy));
      if (iv >= 0 && atomicLoad(&G[iv].vw) > 0) {
        let wv = select(1.0 - fv.x, fv.x, dx == 1) * select(1.0 - fv.y, fv.y, dy == 1);
        let g = GV[iv];
        sv += vec3f(g.y, g.y - g.w, 1.0) * wv;
      }
    }
  }
  // FLIP adds the grid's change to the particle's own velocity, which keeps
  // the liquid lively; a little of the grid's velocity itself (PIC) is
  // blended in to keep it from getting noisy.
  // Where the liquid as a whole is nearly still, lean on the grid's own
  // velocity instead: that damps each particle's leftover drift, so a pool
  // comes to rest rather than shimmering on for ever.
  var calm = vec2f(0.0);
  if (su.z > 1e-4) { calm.x = su.x / su.z; }
  if (sv.z > 1e-4) { calm.y = sv.x / sv.z; }
  let flip = mix(0.3, U.h.y, smoothstep(3.0, 25.0, length(calm)));
  var v = p.vel;
  if (su.z > 1e-4) { v.x = flip * (v.x + su.y / su.z) + (1.0 - flip) * su.x / su.z; }
  if (sv.z > 1e-4) { v.y = flip * (v.y + sv.y / sv.z) + (1.0 - flip) * sv.x / sv.z; }
  v += U.g.zw;

  // An open drain draws liquid toward the hole from all round it, and the
  // film lying on the floor further off along it.
  if (U.d.z > 0.5) {
    let to = U.d.xy - p.pos;
    let away = length(to);
    if (away < 90.0 && away > 0.5) { v += to / away * 3000.0 * (1.0 - away / 90.0) * dt; }
    if (p.pos.y >= U.a.w - 5.0) { v.x += sign(to.x) * 1200.0 * dt; }
  }

  // No further than a few cells a step, or liquid would skip through cans.
  let limit = 2.8 / dt;
  let speed = length(v);
  if (speed > limit) { v *= limit / speed; }
  let before = p.pos;
  var at = before + v * dt;

  // Window ledges hold up liquid arriving from above and nothing else.
  for (var l = 0u; l < u32(U.e.z); l++) {
    let ledge = U.ledges[l];
    if (at.x > ledge.x && at.x < ledge.y && before.y <= ledge.z && at.y > ledge.z - 0.1) {
      at.y = ledge.z - 0.1;
      v = vec2f(v.x * 0.99, min(v.y, 0.0));
    }
  }
  // Cans: liquid that ends up inside one leaves through the nearer face.
  for (var b = 0u; b < u32(U.e.y); b++) {
    let box = U.boxes[b * 2u];
    let size = U.boxes[b * 2u + 1u];
    let r = at - box.xy;
    let local = vec2f(box.z * r.x + box.w * r.y, -box.w * r.x + box.z * r.y);
    let inside = size.xy - abs(local);
    if (inside.x <= 0.0 || inside.y <= 0.0) { continue; }
    var push = vec2f(0.0);
    if (inside.x < inside.y) { push.x = sign(local.x + 1e-6) * inside.x; } else { push.y = sign(local.y + 1e-6) * inside.y; }
    let out = vec2f(box.z * push.x - box.w * push.y, box.w * push.x + box.z * push.y);
    at += out;
    let n = normalize(out + vec2f(1e-6, 0.0));
    v -= min(0.0, dot(v, n)) * n;
  }
  // Walls, floor and lid.
  let lo = vec2f(1.05, U.h.x + 0.05);
  let hi = vec2f(U.a.x - 1.05, U.a.w - 0.05);
  if (at.x < lo.x) { at.x = lo.x; v.x = max(v.x, 0.0); }
  if (at.x > hi.x) { at.x = hi.x; v.x = min(v.x, 0.0); }
  if (at.y < lo.y) { at.y = lo.y; v.y = max(v.y, 0.0); }
  // (The floor drags a little on the liquid lying against it.)
  if (at.y > hi.y) { at.y = hi.y; v = vec2f(v.x * (1.0 - min(1.0, 4.0 * dt)), min(v.y, 0.0)); }
  p.pos = at;
  p.vel = v;

  // Down the drain, or cleared away.
  if (U.d.z > 0.5 && distance(p.pos, U.d.xy) < 7.0) { p.mass = 0.0; }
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
  while (y >= 0 && gap < 3) {
    if (atomicLoad(&N[u32(y) * w + id.x]) > 0u) { depth = U.a.w - f32(y); gap = 0; } else { gap++; }
    y--;
  }
  H[id.x] = depth;
}
`;
