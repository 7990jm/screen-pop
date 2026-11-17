// A test bench for LiquidFun (Google's particle liquid built into Box2D),
// run through its WebAssembly build. Nothing here is our own liquid code:
// the world, the particles, the cans and their two-way push on each other
// are all the engine's. This page only feeds it input and draws what it
// reports, so the engine can be judged by hand before anything is ported.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import Box2DFactory from "box2d-wasm/dist/es/Box2D.simd.js";
import wasmUrl from "box2d-wasm/dist/es/Box2D.simd.wasm?url";

// Anything that goes wrong is reported to the app's log, since this window
// has no console anyone is looking at.
const report = (what: unknown) => void invoke("diag", { msg: `LAB error: ${what instanceof Error ? `${what.message} ${what.stack ?? ""}` : String(what)}` }).catch(() => {});
addEventListener("error", (e) => report(e.error ?? e.message));
addEventListener("unhandledrejection", (e) => report(e.reason));
void invoke("diag", { msg: "LAB page loaded" }).catch(() => {});

/** Pixels per metre: the engine is tuned for objects a metre or so across. */
const SCALE = 100;
const GRAVITY = 52; // 5200 px/s², the app's gravity
const DRINKS = [[140, 245, 32], [255, 116, 16], [56, 180, 255]];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>("view");
const ctx = canvas.getContext("2d")!;

// The typings shipped with the package are enormous; `any` keeps this bench short.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const b: any = await (Box2DFactory as any)({ locateFile: () => wasmUrl });
const { b2World, b2Vec2, b2PolygonShape, b2CircleShape, b2BodyDef, b2FixtureDef, b2ParticleSystemDef, b2ParticleGroupDef, b2ParticleColor, b2MouseJointDef, b2_dynamicBody, getPointer, HEAPF32, HEAPU8, castObject, b2MouseJoint } = b;

let world: any, ground: any, liquid: any;
let cans: any[] = [];
let width = 0, height = 0;
let drink = 0;

function build() {
  width = innerWidth;
  height = innerHeight;
  const ratio = devicePixelRatio;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  world = new b2World(new b2Vec2(0, GRAVITY));
  ground = world.CreateBody(new b2BodyDef());
  const W = width / SCALE, H = height / SCALE;
  const wall = (hx: number, hy: number, x: number, y: number) => {
    const shape = new b2PolygonShape();
    shape.SetAsBox(hx, hy, new b2Vec2(x, y), 0);
    ground.CreateFixture(shape, 0);
  };
  wall(W / 2, 0.5, W / 2, H + 0.5);
  wall(0.5, H, -0.5, H / 2);
  wall(0.5, H, W + 0.5, H / 2);
  wall(W / 2, 0.5, W / 2, -0.5);
  const def = new b2ParticleSystemDef();
  def.radius = Number($<HTMLSelectElement>("size").value) / SCALE;
  // Liquid as dense as water against cans that are mostly air.
  def.density = 1;
  liquid = world.CreateParticleSystem(def);
  cans = [];
}

function flags() {
  let f = b.b2_waterParticle | b.b2_colorMixingParticle;
  if ($<HTMLInputElement>("tension").checked) f |= b.b2_tensileParticle;
  if ($<HTMLInputElement>("viscous").checked) f |= b.b2_viscousParticle;
  return f;
}

/** A block of liquid `w` by `h` pixels centred on (x, y), moving at (vx, vy). */
function pour(x: number, y: number, w: number, h: number, vx = 0, vy = 0) {
  const shape = new b2PolygonShape();
  shape.SetAsBox(w / 2 / SCALE, h / 2 / SCALE, new b2Vec2(x / SCALE, y / SCALE), 0);
  const def = new b2ParticleGroupDef();
  def.shape = shape;
  def.flags = flags();
  def.linearVelocity = new b2Vec2(vx / SCALE, vy / SCALE);
  const [r, g, bl] = DRINKS[drink % DRINKS.length];
  def.color = new b2ParticleColor(r, g, bl, 255);
  liquid.CreateParticleGroup(def);
}

function addCan(x: number, y: number) {
  const def = new b2BodyDef();
  def.type = b2_dynamicBody;
  def.position = new b2Vec2(x / SCALE, y / SCALE);
  def.angle = Math.random() * 6.28;
  const body = world.CreateBody(def);
  // 40 x 100 px, the size of a can in the app.
  const shape = new b2PolygonShape();
  shape.SetAsBox(0.2, 0.5);
  const fixture = new b2FixtureDef();
  fixture.shape = shape;
  fixture.density = 0.25; // an empty can: floats high
  fixture.friction = 0.5;
  fixture.restitution = 0.1;
  body.CreateFixture(fixture);
  cans.push({ body, brand: cans.length % 3 });
}

// --- input ---------------------------------------------------------------
let pointer: { x: number; y: number } | null = null;
let grab: any = null;
canvas.addEventListener("pointerdown", (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointer = { x: e.clientX, y: e.clientY };
  const at = new b2Vec2(e.clientX / SCALE, e.clientY / SCALE);
  for (const can of cans) {
    for (let f = can.body.GetFixtureList(); getPointer(f) !== 0; f = f.GetNext()) {
      if (!f.TestPoint(at)) continue;
      const def = new b2MouseJointDef();
      def.bodyA = ground;
      def.bodyB = can.body;
      def.target = at;
      def.maxForce = 3000 * can.body.GetMass();
      def.stiffness = 600 * can.body.GetMass();
      def.damping = 30 * can.body.GetMass();
      grab = castObject(world.CreateJoint(def), b2MouseJoint);
      can.body.SetAwake(true);
      return;
    }
  }
});
canvas.addEventListener("pointermove", (e) => {
  if (!pointer) return;
  pointer = { x: e.clientX, y: e.clientY };
  if (grab) grab.SetTarget(new b2Vec2(e.clientX / SCALE, e.clientY / SCALE));
});
const lift = () => {
  pointer = null;
  if (grab) world.DestroyJoint(grab);
  grab = null;
  drink++;
};
canvas.addEventListener("pointerup", lift);
canvas.addEventListener("pointercancel", lift);
$("can").addEventListener("click", () => addCan(width * (0.2 + Math.random() * 0.6), 120));
$("reset").addEventListener("click", build);
$("size").addEventListener("change", build);
let burst = 0;
$("pourCan").addEventListener("click", () => {
  burst = 70;
  drink++;
});
addEventListener("resize", build);

// Gravity: the laptop's own tilt, or the slider.
let sensed: { x: number; z: number } | null = null;
void listen<{ x: number; y: number; z: number }>("gravity", ({ payload }) => {
  sensed = { x: payload.x, z: payload.z };
}).catch(() => {});
function gravity() {
  const useSensor = $<HTMLInputElement>("sensor").checked && sensed && Math.hypot(sensed.x, sensed.z) > 0.3;
  const angle = useSensor ? Math.atan2(sensed!.x, -sensed!.z) : (Number($<HTMLInputElement>("tilt").value) * Math.PI) / 180;
  return new b2Vec2(Math.sin(angle) * GRAVITY, Math.cos(angle) * GRAVITY);
}

// --- loop ----------------------------------------------------------------
let last = performance.now();
let cost = 0;
let fps = 60;
function frame(now: number) {
  const dt = Math.min(1 / 30, (now - last) / 1000);
  fps += (1 / Math.max(dt, 1e-3) - fps) * 0.05;
  last = now;
  if (pointer && !grab) pour(pointer.x, pointer.y, 26, 26, 0, 300);
  if (burst > 0) {
    burst--;
    pour(width * 0.3, 80, 30, 30, 0, 400);
  }
  world.SetGravity(gravity());
  const t0 = performance.now();
  // Two half steps: the liquid is stiffer and calmer than with one long one.
  world.Step(dt / 2, 8, 3, 2);
  world.Step(dt / 2, 8, 3, 2);
  cost += (performance.now() - t0 - cost) * 0.1;

  ctx.clearRect(0, 0, width, height);
  // Cans first, the liquid over them.
  for (const can of cans) {
    const p = can.body.GetPosition();
    ctx.save();
    ctx.translate(p.x * SCALE, p.y * SCALE);
    ctx.rotate(can.body.GetAngle());
    ctx.fillStyle = "#11161a";
    ctx.strokeStyle = "#8d9aa3";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(-20, -50, 40, 100, 6);
    ctx.fill();
    ctx.stroke();
    const [r, g, bl] = DRINKS[can.brand];
    ctx.fillStyle = `rgb(${r},${g},${bl})`;
    ctx.fillRect(-6, -30, 12, 60);
    ctx.restore();
  }
  const count = liquid.GetParticleCount();
  if (count > 0) {
    const xy = new Float32Array(HEAPF32.buffer, getPointer(liquid.GetPositionBuffer()), count * 2);
    const rgba = new Uint8Array(HEAPU8.buffer, getPointer(liquid.GetColorBuffer()), count * 4);
    const radius = liquid.GetRadius() * SCALE * 1.25;
    ctx.globalAlpha = 0.8;
    for (let i = 0; i < count; i++) {
      ctx.fillStyle = `rgb(${rgba[i * 4]},${rgba[i * 4 + 1]},${rgba[i * 4 + 2]})`;
      ctx.beginPath();
      ctx.arc(xy[i * 2] * SCALE, xy[i * 2 + 1] * SCALE, radius, 0, 6.3);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
  $("read").textContent = `입자 ${count}개 · 캔 ${cans.length}개 · 계산 ${cost.toFixed(1)}ms/프레임 · ${fps.toFixed(0)}fps`;
  requestAnimationFrame(frame);
}

// Scripted run (SCREENPOP_ENGINE=lab): play a few scenes with nobody at
// the trackpad, save pictures of them and report what the engine cost.
async function script() {
  if ((await invoke<string | null>("engine_override").catch(() => null)) !== "lab") return;
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const say = (msg: string) => void invoke("diag", { msg: `LAB ${msg}` });
  const shot = async (name: string) => {
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.85));
    if (blob) await invoke("save_shot", { name, bytes: Array.from(new Uint8Array(await blob.arrayBuffer())) });
    say(`${name}: ${$("read").textContent}`);
  };
  const tilt = $<HTMLInputElement>("tilt");
  $<HTMLInputElement>("sensor").checked = false;
  await wait(4000);
  await shot("lab-1-at-rest");
  burst = 70;
  await wait(900);
  await shot("lab-2-pouring");
  await wait(3000);
  for (let deg = 0; deg <= 90; deg += 3) { tilt.value = String(deg); await wait(16); }
  await wait(250);
  await shot("lab-3-turned-90-moving");
  await wait(2500);
  await shot("lab-4-turned-90-settled");
  tilt.value = "-180";
  await wait(300);
  await shot("lab-5-flipped-at-once");
  await wait(3000);
  tilt.value = "0";
  await wait(4000);
  await shot("lab-6-back-at-rest");
  say("done");
}

build();
void script();
pour(width / 2, height - 80, width - 40, 140);
for (let i = 0; i < 4; i++) addCan(width * (0.25 + i * 0.17), height - 400);
requestAnimationFrame(frame);
