import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { BRANDS, CanMesh, customLabel, type Look } from "./CanMesh";
import { Liquid } from "./Liquid";

/** Transparent, pixel-for-pixel orthographic view of the flat world. */
export class Renderer {
  private readonly gl: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(0, 1, 1, 0, -1000, 1000);
  private readonly cans = new Map<number, CanMesh>();
  private height = 1;
  readonly liquid: Liquid;

  constructor(canvas: HTMLCanvasElement, maxParticles: number) {
    this.liquid = new Liquid(maxParticles);
    this.gl = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
    this.gl.setClearColor(0x000000, 0);
    this.gl.toneMapping = THREE.ACESFilmicToneMapping;
    const pmrem = new THREE.PMREMGenerator(this.gl);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(-0.4, 0.8, 1);
    this.scene.add(key);
    this.resize();
  }

  resize() {
    const w = innerWidth;
    const h = innerHeight;
    this.height = h;
    this.gl.setPixelRatio(devicePixelRatio);
    this.gl.setSize(w, h, false);
    this.liquid.resize(w, h, devicePixelRatio);
    this.camera.right = w;
    this.camera.top = h;
    this.camera.updateProjectionMatrix();
  }

  /** Create or move the mesh for one can. `brand` and `style` (how it will
   *  look crushed) only matter on creation. */
  place(
    id: number, brand: number, style: number, x: number, y: number, angle: number, vx: number, vy: number, dt: number,
    look: Look,
  ) {
    let can = this.cans.get(id);
    if (!can) {
      can = new CanMesh(BRANDS[brand % BRANDS.length], style);
      this.cans.set(id, can);
      this.scene.add(can.group);
    }
    can.update(x, y, angle, vx, vy, dt, this.height, look);
  }

  /** Put the user's picture on every can (or take it off). */
  relabel() {
    for (const can of this.cans.values()) can.relabel(customLabel());
  }

  /** Drop meshes whose can no longer exists. */
  prune(alive: Set<number>) {
    for (const [id, can] of this.cans) {
      if (alive.has(id)) continue;
      this.scene.remove(can.group);
      this.cans.delete(id);
    }
  }

  /** Draw the scene and return it as a JPEG over a neutral backdrop, at most
   *  `maxWidth` pixels wide. For the self-test's pictures. */
  async capture(maxWidth = 1500, over?: HTMLCanvasElement): Promise<Uint8Array> {
    this.draw();
    // Must be read in the same task as the draw, before the buffer is cleared.
    const source = this.gl.domElement;
    const scale = Math.min(1, maxWidth / source.width);
    const copy = document.createElement("canvas");
    copy.width = Math.round(source.width * scale);
    copy.height = Math.round(source.height * scale);
    const g = copy.getContext("2d")!;
    g.fillStyle = "#3a4048";
    g.fillRect(0, 0, copy.width, copy.height);
    g.drawImage(source, 0, 0, copy.width, copy.height);
    // The GPU liquid lives on a canvas of its own, drawn over the cans.
    if (over) g.drawImage(over, 0, 0, copy.width, copy.height);
    const blob = await new Promise<Blob | null>((done) => copy.toBlob(done, "image/jpeg", 0.85));
    return blob ? new Uint8Array(await blob.arrayBuffer()) : new Uint8Array(0);
  }

  get screenHeight() {
    return this.height;
  }

  /** Cans first, then the liquid over them, so cans sitting in a pool look
   *  submerged. */
  draw() {
    this.liquid.accumulate(this.gl, this.camera);
    this.gl.setClearColor(0x000000, 0);
    this.gl.render(this.scene, this.camera);
    this.liquid.overlay(this.gl);
  }
}
