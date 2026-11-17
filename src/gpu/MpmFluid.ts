// The GPU liquid engine: runs the MLS-MPM solver in ./shaders on WebGPU and
// draws the result on its own transparent canvas above the cans. It is the
// alternative to the CPU solver in physics/Fluid.ts; the user picks one in
// the settings and can compare them.
import { compute, draw, MAX_BOXES, MAX_LEDGES, UNIFORM_FLOATS } from "./shaders";
import { flipCompute, PRESSURE_SWEEPS } from "./flipShaders";

/** Which solver moves the liquid: "flip" treats it as incompressible (water);
 *  "mpm" is the earlier MLS-MPM solver, kept for comparison. */
export type GpuSolver = "flip" | "mpm";
/** FLIP: steps per frame, and the share of FLIP (against PIC) in each. */
const FLIP_STEPS = 3;
const FLIP_RATIO = 0.95;

/** Size of a grid cell in screen pixels. */
const CELL = 5;
/** Liquid one particle stands for, in square pixels: the solver rests at
 *  four particles to a cell. */
export const GPU_PARTICLE_AREA = (CELL * CELL) / 4;
/** Particle slots. When they run out the oldest liquid is overwritten. */
const MAX_PARTICLES = 220_000;
/** Bytes per particle; must match the Particle struct in the shaders. */
const PARTICLE_FLOATS = 12;
/** Solver time units per second, chosen so that the solver's gravity
 *  constant (0.3 cells per unit²) equals the app's default gravity. */
const GRAVITY_PX = 5200;
const UNITS_PER_SECOND = Math.sqrt(GRAVITY_PX / CELL / 0.3);
const STEP_UNITS = 0.1;
const MAX_STEPS_PER_FRAME = 14;
/** Extra rows of grid above the top of the screen. */
const HEADROOM = 60;
/** The blob layer's resolution relative to the screen's pixels. */
const DETAIL = 0.5;
const BLOB_RADIUS = CELL * 1.45;
/** Seconds for undisturbed liquid to lose most of its fizz. */
const FIZZ_FADE = 9;
/** Frames between reading the pool depth back for buoyancy. */
const MEASURE_EVERY = 4;

/** What the rest of the app needs from a liquid engine that runs outside
 *  the physics worker. */
export interface LiquidEngine {
  readonly solver: "flip" | "mpm" | "pool";
  /** Liquid (px²) one emitted particle stands for. */
  readonly particleArea: number;
  readonly canvas: HTMLCanvasElement;
  readonly columnWidth: number;
  depths: Float32Array;
  active: boolean;
  /** Whether it still needs frames; engines without it always do. */
  busy?: boolean;
  readonly count: number;
  emit(data: Float32Array | number[]): void;
  setGravity(x: number, y: number): void;
  impulse(vx: number, vy: number): void;
  setDrain(open: boolean, x: number): void;
  remove(share: number): void;
  clear(): void;
  setObstacles(boxes: GpuBox[], ledges: GpuLedge[]): void;
  frame(dt: number): void;
  render(): void;
  resize(): void;
}

export type GpuBox = { x: number; y: number; cos: number; sin: number; hw: number; hh: number; /** Velocity, px/s (y down). */ vx?: number; vy?: number };
export type GpuLedge = { x1: number; x2: number; y: number };

export class MpmFluid {
  /** Create the engine, or return null if WebGPU is not usable here. */
  static async create(width: number, floor: number, palette: number[], solver: GpuSolver = "flip"): Promise<MpmFluid | null> {
    const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
    const adapter = await gpu?.requestAdapter();
    const device = await adapter?.requestDevice();
    if (!gpu || !device) return null;
    // Shader and pipeline mistakes arrive here rather than as exceptions.
    device.addEventListener("uncapturederror", (e) => console.error(`WebGPU: ${(e as GPUUncapturedErrorEvent).error.message}`));
    return new MpmFluid(device, gpu.getPreferredCanvasFormat(), width, floor, palette, solver);
  }

  readonly particleArea = GPU_PARTICLE_AREA;
  readonly canvas = document.createElement("canvas");
  /** Depth of the pool (px) in each grid column, read back now and then. */
  depths = new Float32Array(0);
  readonly columnWidth = CELL;
  /** Whether any liquid has been emitted since the last clear. */
  active = false;

  private readonly context: GPUCanvasContext;
  private readonly gridW: number;
  private readonly gridH: number;
  private readonly floorRow: number;
  private readonly uniforms = new Float32Array(UNIFORM_FLOATS);
  private readonly uniformBuffer: GPUBuffer;
  private readonly particles: GPUBuffer;
  private readonly depthBuffer: GPUBuffer;
  private readonly depthRead: GPUBuffer;
  private readonly viewBuffer: GPUBuffer;
  private readonly computeGroup: GPUBindGroup;
  private readonly passes: Record<string, GPUComputePipeline>;
  private readonly blobPipeline: GPURenderPipeline;
  private readonly screenPipeline: GPURenderPipeline;
  private readonly drawLayout: GPUBindGroupLayout;
  private field!: GPUTexture;
  private drawGroup!: GPUBindGroup;
  private readonly sampler: GPUSampler;

  /** Next slot to write, and how many slots have ever been used. */
  private head = 0;
  private used = 0;
  private debt = 0;
  private frames = 0;
  private reading = false;
  private gravity = { x: 0, y: GRAVITY_PX };
  private kick = { x: 0, y: 0 };
  private drain: { x: number; open: boolean } = { x: 0, open: false };
  private killShare = 0;
  private fizz = 0;
  private fizzAt = 0;
  private boxes: GpuBox[] = [];
  private ledges: GpuLedge[] = [];

  private constructor(
    private readonly device: GPUDevice,
    format: GPUTextureFormat,
    width: number,
    floor: number,
    private readonly palette: number[],
    readonly solver: GpuSolver,
  ) {
    this.gridW = Math.ceil(width / CELL);
    this.floorRow = Math.round(floor / CELL) + HEADROOM;
    this.gridH = this.floorRow + 2;
    this.depths = new Float32Array(this.gridW);

    Object.assign(this.canvas.style, { position: "fixed", inset: "0", width: "100vw", height: "100vh", pointerEvents: "none" });
    this.context = this.canvas.getContext("webgpu") as GPUCanvasContext;
    this.context.configure({ device, format, alphaMode: "premultiplied" });

    const cells = this.gridW * this.gridH;
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    this.uniformBuffer = device.createBuffer({ size: UNIFORM_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.particles = device.createBuffer({ size: MAX_PARTICLES * PARTICLE_FLOATS * 4, usage: storage });
    const grid = device.createBuffer({ size: cells * 16, usage: storage });
    const gridVelocity = device.createBuffer({ size: cells * 16, usage: storage });
    this.depthBuffer = device.createBuffer({ size: this.gridW * 4, usage: storage | GPUBufferUsage.COPY_SRC });
    this.depthRead = device.createBuffer({ size: this.gridW * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    this.viewBuffer = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    // The FLIP solver keeps three more grids: particle counts, pressure
    // (two values a cell) and each cell's kind and divergence.
    const extra = solver === "flip"
      ? [device.createBuffer({ size: cells * 4, usage: storage }), device.createBuffer({ size: cells * 8, usage: storage }), device.createBuffer({ size: cells * 8, usage: storage })]
      : [];
    const buffers = [this.uniformBuffer, this.particles, grid, gridVelocity, this.depthBuffer, ...extra];
    const computeLayout = device.createBindGroupLayout({
      entries: buffers.map((_, binding) => ({
        binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: binding === 0 ? ("uniform" as const) : ("storage" as const) },
      })),
    });
    this.computeGroup = device.createBindGroup({
      layout: computeLayout,
      entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    const computeModule = device.createShaderModule({ code: solver === "flip" ? flipCompute : compute });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [computeLayout] });
    const pass = (entryPoint: string) =>
      device.createComputePipeline({ layout: pipelineLayout, compute: { module: computeModule, entryPoint } });
    const names = solver === "flip"
      ? ["clearGrid", "scatter", "velocities", "boundary", "divergence", "pressureA", "pressureB", "project", "gather", "measure"]
      : ["clearGrid", "scatter", "pressure", "updateGrid", "gather", "measure"];
    this.passes = Object.fromEntries(names.map((name) => [name, pass(name)]));

    this.drawLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      ],
    });
    const drawModule = device.createShaderModule({ code: draw });
    // The blob pass must not bind the texture it is drawing into, so it gets
    // a layout of its own with only the first two bindings.
    const blobLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
      ],
    });
    this.blobGroup = device.createBindGroup({
      layout: blobLayout,
      entries: [
        { binding: 0, resource: { buffer: this.viewBuffer } },
        { binding: 1, resource: { buffer: this.particles } },
      ],
    });
    const additive: GPUBlendComponent = { srcFactor: "one", dstFactor: "one", operation: "add" };
    this.blobPipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [blobLayout] }),
      vertex: { module: drawModule, entryPoint: "blobVertex" },
      fragment: { module: drawModule, entryPoint: "blobFragment", targets: [{ format: "rgba16float", blend: { color: additive, alpha: additive } }] },
    });
    this.screenPipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.drawLayout] }),
      vertex: { module: drawModule, entryPoint: "screenVertex" },
      fragment: {
        module: drawModule, entryPoint: "screenFragment",
        targets: [{ format, blend: {
          color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
          alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
        } }],
      },
    });
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    this.resize();
  }

  private readonly blobGroup: GPUBindGroup;

  /** Match the canvas and the blob layer to the window. */
  resize() {
    const ratio = devicePixelRatio;
    this.canvas.width = Math.round(innerWidth * ratio);
    this.canvas.height = Math.round(innerHeight * ratio);
    this.field?.destroy();
    this.field = this.device.createTexture({
      size: [Math.max(1, Math.round(this.canvas.width * DETAIL)), Math.max(1, Math.round(this.canvas.height * DETAIL))],
      format: "rgba16float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.drawGroup = this.device.createBindGroup({
      layout: this.drawLayout,
      entries: [
        { binding: 0, resource: { buffer: this.viewBuffer } },
        { binding: 1, resource: { buffer: this.particles } },
        { binding: 2, resource: this.field.createView() },
        { binding: 3, resource: this.sampler },
      ],
    });
    // Positions are in cells from the top of the grid, which starts
    // HEADROOM rows above the screen.
    this.writeView();
  }

  private writeView() {
    const now = performance.now() / 1000;
    this.fizz *= Math.exp(-Math.min(0.1, now - this.fizzAt) / FIZZ_FADE);
    this.fizzAt = now;
    // Speeds are in cells a second for FLIP and cells a solver unit for MPM.
    const stretch = this.solver === "flip" ? 0.1 / UNITS_PER_SECOND : 0.1;
    this.device.queue.writeBuffer(this.viewBuffer, 0, new Float32Array([innerWidth, innerHeight, CELL, BLOB_RADIUS, HEADROOM, now % 1000, this.fizz, stretch]));
  }

  /** Add liquid: x, y, vx, vy (pixels, pixels per second) and a colour
   *  index for each particle. */
  emit(data: Float32Array | number[]) {
    const n = Math.floor(data.length / 5);
    if (n === 0) return;
    const out = new Float32Array(n * PARTICLE_FLOATS);
    const speed = this.speedScale;
    for (let i = 0; i < n; i++) {
      const o = i * PARTICLE_FLOATS;
      const c = data[i * 5 + 4] * 3;
      out[o] = Math.min(this.gridW - 2, Math.max(2, data[i * 5] / CELL));
      out[o + 1] = Math.min(this.floorRow - 1, Math.max(2, data[i * 5 + 1] / CELL + HEADROOM));
      out[o + 2] = data[i * 5 + 2] * speed;
      out[o + 3] = data[i * 5 + 3] * speed;
      out[o + 8] = this.palette[c];
      out[o + 9] = this.palette[c + 1];
      out[o + 10] = this.palette[c + 2];
      out[o + 11] = 1;
    }
    // The slots are a ring: when they run out the oldest liquid is replaced.
    let written = 0;
    while (written < n) {
      const run = Math.min(n - written, MAX_PARTICLES - this.head);
      this.device.queue.writeBuffer(this.particles, this.head * PARTICLE_FLOATS * 4, out, written * PARTICLE_FLOATS, run * PARTICLE_FLOATS);
      this.head = (this.head + run) % MAX_PARTICLES;
      this.used = Math.min(MAX_PARTICLES, this.used + run);
      written += run;
    }
    this.active = true;
    // Freshly poured drink fizzes.
    this.fizz = 1;
  }

  /** Pixels a second to the solver's own unit of speed. */
  private get speedScale() {
    return this.solver === "flip" ? 1 / CELL : 1 / (CELL * UNITS_PER_SECOND);
  }

  setGravity(x: number, y: number) {
    // Tipping or shaking it stirs the fizz back up.
    if (Math.hypot(x - this.gravity.x, y - this.gravity.y) > 300) this.fizz = Math.max(this.fizz, 0.7);
    this.gravity = { x, y };
  }
  /** Add this velocity (px/s) to all the liquid once. */
  impulse(vx: number, vy: number) {
    this.kick.x += vx;
    this.kick.y += vy;
    this.fizz = Math.max(this.fizz, 0.8);
  }
  setDrain(open: boolean, x: number) {
    this.drain = { open, x };
  }
  /** Remove this share of the liquid. */
  remove(share: number) {
    this.killShare = Math.min(1, this.killShare + share);
  }
  clear() {
    this.head = 0;
    this.used = 0;
    this.active = false;
    this.depths.fill(0);
    this.render();
  }
  setObstacles(boxes: GpuBox[], ledges: GpuLedge[]) {
    this.boxes = boxes;
    this.ledges = ledges;
  }
  /** How many particle slots are in use (an upper bound on live liquid). */
  get count() {
    return this.used;
  }

  private writeUniforms(steps: number, dt = 0) {
    const u = this.uniforms;
    const flip = this.solver === "flip";
    const accel = flip ? 1 / CELL : 0.3 / GRAVITY_PX;
    const speed = this.speedScale;
    u.set([this.gridW, this.gridH, this.used, this.floorRow], 0);
    u.set([this.gravity.x * accel, this.gravity.y * accel, (this.kick.x * speed) / steps, (this.kick.y * speed) / steps], 4);
    // Removing a share over several steps: each step takes its part.
    const perStep = 1 - Math.pow(1 - this.killShare, 1 / steps);
    u.set([this.drain.x / CELL, this.floorRow - 0.5, this.drain.open ? 1 : 0, perStep], 8);
    const boxes = this.boxes.slice(0, MAX_BOXES);
    const ledges = this.ledges.slice(0, MAX_LEDGES);
    u.set([Math.random() * 1e6, boxes.length, ledges.length, dt], 12);
    // Tipped far over, the top of the screen itself holds the liquid in;
    // otherwise the lid is the top of the grid, well above the screen.
    const tipped = this.gravity.y / (Math.hypot(this.gravity.x, this.gravity.y) || 1) < 0.5;
    u.set([tipped ? HEADROOM : 1, FLIP_RATIO, 0, 0], 16);
    boxes.forEach((b, i) => {
      u.set([b.x / CELL, b.y / CELL + HEADROOM, b.cos, b.sin, b.hw / CELL, b.hh / CELL, 0, 0], 20 + i * 8);
    });
    ledges.forEach((l, i) => u.set([l.x1 / CELL, l.x2 / CELL, l.y / CELL + HEADROOM, 0], 20 + MAX_BOXES * 8 + i * 4));
    this.device.queue.writeBuffer(this.uniformBuffer, 0, u);
    this.kick = { x: 0, y: 0 };
    this.killShare = 0;
  }

  /** Advance the liquid by `dt` seconds of real time and draw it. */
  frame(dt: number) {
    if (!this.active) return;
    let steps: number;
    if (this.solver === "flip") {
      // A fixed few steps a frame; a slow frame is not caught up on.
      steps = FLIP_STEPS;
      this.writeUniforms(steps, Math.min(dt, 1 / 30) / steps);
    } else {
      this.debt += dt * UNITS_PER_SECOND;
      steps = Math.min(MAX_STEPS_PER_FRAME, Math.floor(this.debt / STEP_UNITS));
      if (steps > 0) {
        this.debt -= steps * STEP_UNITS;
        if (this.debt > STEP_UNITS * MAX_STEPS_PER_FRAME) this.debt = 0;
        this.writeUniforms(steps);
      }
    }
    if (steps > 0) {
      const encoder = this.device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setBindGroup(0, this.computeGroup);
      const perParticle = Math.ceil(this.used / 64);
      const perCell = Math.ceil((this.gridW * this.gridH) / 64);
      const run = (name: string, groups: number) => {
        pass.setPipeline(this.passes[name]);
        pass.dispatchWorkgroups(groups);
      };
      for (let s = 0; s < steps; s++) {
        run("clearGrid", perCell);
        run("scatter", perParticle);
        if (this.solver === "flip") {
          run("velocities", perCell);
          run("boundary", perCell);
          run("divergence", perCell);
          for (let k = 0; k < PRESSURE_SWEEPS; k++) {
            run("pressureA", perCell);
            run("pressureB", perCell);
          }
          run("project", perCell);
        } else {
          run("pressure", perParticle);
          run("updateGrid", perCell);
        }
        run("gather", perParticle);
      }
      const measuring = !this.reading && ++this.frames % MEASURE_EVERY === 0;
      if (measuring) run("measure", Math.ceil(this.gridW / 64));
      pass.end();
      if (measuring) encoder.copyBufferToBuffer(this.depthBuffer, 0, this.depthRead, 0, this.gridW * 4);
      this.device.queue.submit([encoder.finish()]);
      if (measuring) this.readDepths();
    }
    this.render();
  }

  private readDepths() {
    this.reading = true;
    void this.depthRead.mapAsync(GPUMapMode.READ).then(() => {
      const cells = new Float32Array(this.depthRead.getMappedRange());
      for (let i = 0; i < cells.length; i++) this.depths[i] = cells[i] * CELL;
      this.depthRead.unmap();
      this.reading = false;
    }, () => {
      this.reading = false;
    });
  }

  /** Draw the liquid as it currently is. */
  render() {
    this.writeView();
    const encoder = this.device.createCommandEncoder();
    const blobs = encoder.beginRenderPass({
      colorAttachments: [{ view: this.field.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
    });
    if (this.used > 0) {
      blobs.setPipeline(this.blobPipeline);
      blobs.setBindGroup(0, this.blobGroup);
      blobs.draw(6, this.used);
    }
    blobs.end();
    const screen = encoder.beginRenderPass({
      colorAttachments: [{ view: this.context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
    });
    screen.setPipeline(this.screenPipeline);
    screen.setBindGroup(0, this.drawGroup);
    screen.draw(3);
    screen.end();
    this.device.queue.submit([encoder.finish()]);
  }
}
