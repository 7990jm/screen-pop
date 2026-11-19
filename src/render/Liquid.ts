import * as THREE from "three";
import { FLUID_STRIDE, F_BASE, F_COUNT, F_RGB, SPACING } from "../physics/Fluid";

/** The blob layer is drawn at this share of the screen's pixel density. */
const DETAIL = 0.75;
/** Radius of one particle's soft blob. Larger than the spacing so that
 *  neighbours overlap and merge into a single body of liquid. */
const BLOB_RADIUS = SPACING * 1.7;
/** Each particle is drawn this many times, smeared back along its motion,
 *  so fast liquid reads as a streak or a stream rather than separate dots. */
const SMEAR = 7;
/** How far back in time the smear reaches (seconds), and its longest length. */
const SMEAR_TIME = 0.045;
const SMEAR_MAX = 54;
/** Weight of each copy of a fully stretched particle. A still particle's
 *  copies coincide and share its weight; a stretched one's are spread out,
 *  so each must carry more or the streak would be too faint to show. */
const SMEAR_WEIGHT = 0.5;
/** Weights are scaled down so a deep pool still fits in an 8-bit target. */
const WEIGHT = 0.2;
/** How far apart the blur's samples are, in texels of the blob layer. */
const BLUR_SPREAD = 1.6;
/** Share of the previous frame kept when averaging frames. */
const TEMPORAL_KEEP = 0.45;
/** A pixel is liquid where the summed weight exceeds this. */
const THRESHOLD = 0.11;
const OPACITY = 0.88;

/** Draws the liquid as "metaballs": every particle is a soft blob, the blobs
 *  are added up off-screen, and wherever the sum is high enough is liquid.
 *  That turns a cloud of points into a continuous surface with a shaded,
 *  foamy edge. */
/** Particles faster than this (px/s) count as the liquid being stirred. */
const FIZZ_STIR_SPEED = 140;
/** Seconds for undisturbed liquid to lose most of its fizz. */
const FIZZ_FADE = 9;

export class Liquid {
  private readonly blobs = new THREE.Scene();
  private readonly screen = new THREE.Scene();
  private readonly screenCamera = new THREE.Camera();
  /** Where the blobs are summed; then blurred via `scratch`; then blended
   *  with the previous frame's result (`history` holds the last two). */
  private readonly target = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
  private readonly scratch = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
  private readonly history = [
    new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false }),
    new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false }),
  ];
  private latest = 0;
  private readonly quad: THREE.Mesh;
  private readonly blur: THREE.ShaderMaterial;
  private readonly blend: THREE.ShaderMaterial;
  private readonly geometry = new THREE.BufferGeometry();
  private readonly positions: Float32Array;
  private readonly tints: Float32Array;
  private readonly weights: Float32Array;
  private readonly points: THREE.Points;
  private readonly base: THREE.Mesh;
  private readonly baseMaterial: THREE.ShaderMaterial;
  private readonly pointMaterial: THREE.ShaderMaterial;
  private readonly composite: THREE.ShaderMaterial;
  private fizz = 0;
  private fizzAt = 0;
  private fizzCount = 0;
  /** How fizzy the liquid is, 0 (flat) to 1 (just poured). */
  get fizzLevel() {
    return this.fizz;
  }
  /** Whether bubbles are still rising, so frames must keep coming. */
  get fizzing() {
    return this.fizz > 0.02;
  }
  /** True when there is anything to draw. */
  visible = false;

  constructor(max: number) {
    this.positions = new Float32Array(max * SMEAR * 3);
    this.tints = new Float32Array(max * SMEAR * 3);
    this.weights = new Float32Array(max * SMEAR);
    this.geometry.setAttribute("position", new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage));
    this.geometry.setAttribute("tint", new THREE.BufferAttribute(this.tints, 3).setUsage(THREE.DynamicDrawUsage));
    this.geometry.setAttribute("weight", new THREE.BufferAttribute(this.weights, 1).setUsage(THREE.DynamicDrawUsage));
    this.geometry.setDrawRange(0, 0);

    const additive = {
      transparent: true, depthTest: false, depthWrite: false,
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
      blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor,
    } as const;
    this.pointMaterial = new THREE.ShaderMaterial({
      ...additive,
      uniforms: { size: { value: 1 } },
      vertexShader: `
        attribute vec3 tint;
        attribute float weight;
        uniform float size;
        varying vec3 vTint;
        varying float vWeight;
        void main() {
          vTint = tint;
          vWeight = weight;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = size;
        }`,
      fragmentShader: `
        varying vec3 vTint;
        varying float vWeight;
        void main() {
          vec2 p = gl_PointCoord * 2.0 - 1.0;
          float d = dot(p, p);
          if (d > 1.0) discard;
          float w = (1.0 - d) * (1.0 - d) * ${WEIGHT.toFixed(3)} * vWeight;
          gl_FragColor = vec4(vTint * w, w);
        }`,
    });
    this.points = new THREE.Points(this.geometry, this.pointMaterial);
    this.points.frustumCulled = false;
    this.blobs.add(this.points);

    // The settled base level is a solid slab added into the same sum.
    this.baseMaterial = new THREE.ShaderMaterial({
      ...additive,
      uniforms: { tint: { value: new THREE.Color(1, 1, 1) } },
      vertexShader: `void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform vec3 tint; void main() { gl_FragColor = vec4(tint * 0.5, 0.5); }`,
    });
    this.base = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.baseMaterial);
    this.base.frustumCulled = false;
    this.blobs.add(this.base);

    this.composite = new THREE.ShaderMaterial({
      transparent: true, depthTest: false, depthWrite: false, premultipliedAlpha: true,
      uniforms: {
        map: { value: this.target.texture }, texel: { value: new THREE.Vector2(1, 1) },
        time: { value: 0 }, fizz: { value: 0 }, look: { value: 0 }, px: { value: 1 },
      },
      vertexShader: `
        varying vec2 vUv;
        void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: `
        uniform sampler2D map;
        uniform vec2 texel;
        uniform float time;
        uniform float fizz;
        uniform float look;
        /** Target pixels per screen pixel. */
        uniform float px;
        float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        /** One layer of rising bubbles: columns \`cell.x\` wide, a bubble
         *  every \`cell.y\` up each column, each column at its own speed. */
        float bubbles(vec2 p, vec2 cell, float speed, float radius) {
          float column = floor(p.x / cell.x);
          float rise = speed * (0.6 + 0.8 * hash(vec2(column, 3.0)));
          float y = p.y - time * rise + hash(vec2(column, 7.0)) * cell.y;
          float row = floor(y / cell.y);
          vec2 id = vec2(column, row);
          // Only some cells hold a bubble, more of them the fizzier it is.
          if (hash(id + 11.0) > fizz * 0.75) return 0.0;
          float wobble = sin(time * 3.0 + hash(id) * 6.28) * cell.x * 0.12;
          vec2 centre = vec2((column + 0.25 + 0.5 * hash(id + 5.0)) * cell.x + wobble, (row + 0.5) * cell.y);
          float r = radius * (0.6 + 0.8 * hash(id + 2.0));
          float d = length(vec2(p.x, y) - centre);
          // A bright rim with a faint fill reads as a bubble, not a dot.
          return smoothstep(r, r - 0.9, d) * (0.35 + 0.65 * smoothstep(r - 1.6, r - 0.4, d));
        }
        varying vec2 vUv;
        const float T = ${THRESHOLD.toFixed(3)};
        // Two drinks met: their colours averaged come out greyer and darker
        // than either (lime and orange go to mud). Keep the averaged hue but
        // give back the saturation and brightness the drinks have.
        const vec3 ONE_DRINK = vec3(0.77, 0.92, 0.37);
        vec3 vivid(vec3 c) {
          float mx = max(c.r, max(c.g, c.b));
          float mn = min(c.r, min(c.g, c.b));
          float sat = mx > 1e-3 ? (mx - mn) / mx : 0.0;
          if (sat > 0.02) c = max(vec3(0.0), vec3(mx) + (c - vec3(mx)) * (max(sat, 0.62) / sat));
          return c * (max(mx, 0.86) / max(mx, 1e-3));
        }
        void main() {
          vec4 t = texture2D(map, vUv);
          float w = t.a;
          float inside = smoothstep(T - 0.02, T + 0.015, w);
          if (inside <= 0.0) discard;
          // All the liquid in one colour: drinks mixed together looked muddy
          // however they were blended (the user's call, 2026-11-19).
          vec3 col = ONE_DRINK;
          // The slope of the summed field stands in for a surface normal.
          float l = texture2D(map, vUv - vec2(texel.x, 0.0)).a;
          float r = texture2D(map, vUv + vec2(texel.x, 0.0)).a;
          float d = texture2D(map, vUv - vec2(0.0, texel.y)).a;
          float u = texture2D(map, vUv + vec2(0.0, texel.y)).a;
          vec3 n = normalize(vec3((l - r) * 7.0, (d - u) * 7.0, 1.0));
          float shine = pow(max(dot(n, normalize(vec3(-0.45, 0.6, 0.65))), 0.0), 26.0);
          // Thin liquid near the edge reads paler, like foam.
          // (A narrow band: the blurred field rises slowly, and a wide band
          // washed whole pools out to grey.)
          float edge = 1.0 - smoothstep(T, T + 0.035, w);
          // How much liquid lies behind this pixel. A thin sheet or stream
          // is clear and pale, like a poured drink; only a deep pool takes
          // on its full colour. Drawn in one flat, opaque colour it looked
          // like pudding.
          float body = smoothstep(T, T + 0.55, w);
          col = mix(mix(col, vec3(1.0), 0.4), col * 0.96, body);
          col = mix(col, vec3(1.0), edge * 0.35) + shine * 0.65;
          // Clear looks: the liquid is nearly see-through, and what shows it
          // is light: a bright rim where it thins out and glints on its
          // surface, as on glass. (1: plain water. 2: with a little of the
          // drink's colour in it.)
          float rim = 1.0 - smoothstep(T, T + 0.05, w);
          // Which way the surface faces: 1 where it faces up the screen.
          float facingUp = clamp((d - u) * 30.0, 0.0, 1.0);
          // A band just inside the rim, darker than the rest: light bending
          // through the thick edge of a piece of glass. It is what makes the
          // liquid read as having thickness, and shows it on a pale desktop,
          // where a white rim alone disappears.
          float bevel = smoothstep(T + 0.03, T + 0.10, w) * (1.0 - smoothstep(T + 0.10, T + 0.32, w));
          if (look > 2.5) {
            // Cloudy: how poured energy drinks are described, milky and
            // bright rather than clear or flat. The mixed colour is pushed
            // back out from grey so that two drinks meeting stay lively.
            vec3 pure = ONE_DRINK;
            float grey = dot(pure, vec3(0.3, 0.59, 0.11));
            pure = clamp(mix(vec3(grey), pure, 1.15), 0.0, 1.0);
            // Paler where it is thin, fuller in a deep pool.
            col = mix(pure, vec3(1.0), 0.5 - 0.28 * body);
            col = mix(col, col * 0.6, bevel * 0.35);
            col = mix(col, vec3(1.0), rim * (0.5 + 0.5 * facingUp)) + shine * 0.7;
          } else if (look > 0.5) {
            vec3 tint = look > 1.5 ? mix(vec3(0.86, 0.94, 1.0), ONE_DRINK, 0.45) : vec3(0.84, 0.93, 1.0);
            col = mix(tint, tint * 0.35, bevel * 0.6);
            // The rim is brightest along the top: the line of the surface.
            col = mix(col, vec3(1.0), rim * (0.55 + 0.45 * facingUp)) + shine * 0.9;
          }
          if (fizz > 0.01) {
            vec2 p = vUv / texel / px;
            // Carbonation: two sizes of bubble rising through the liquid…
            float b = bubbles(p, vec2(15.0, 46.0), 55.0, 2.1) + bubbles(p + 37.0, vec2(23.0, 71.0), 80.0, 3.0);
            col = mix(col, vec3(1.0), min(1.0, b) * 0.55 * inside);
            // …and a frothy head where the surface faces up.
            float top = clamp((d - u) * 30.0, 0.0, 1.0);
            float head = (1.0 - smoothstep(T, T + 0.11, w)) * top * fizz;
            float froth = 0.55 + 0.45 * hash(floor(p / 3.0) + floor(time * 6.0));
            col = mix(col, vec3(1.0), head * froth * 0.75);
          }
          float a = inside * (${(OPACITY * 0.5).toFixed(2)} + ${(OPACITY * 0.42).toFixed(2)} * body);
          if (look > 2.5) a = inside * clamp(0.5 + 0.28 * body + rim * 0.4 * facingUp + shine * 0.5, 0.0, 1.0);
          else if (look > 0.5) a = inside * clamp((look > 1.5 ? 0.18 + 0.2 * body : 0.08 + 0.12 * body) + rim * (0.3 + 0.55 * facingUp) + bevel * 0.2 + shine * 0.6, 0.0, 1.0);
          gl_FragColor = vec4(col * a, a);
        }`,
    });
    // Particles jostle a little even at rest, which made the liquid's edge
    // crawl. Two things calm it: the summed field is blurred before the
    // threshold is applied, so the outline follows the mass of liquid rather
    // than individual particles, and each frame is averaged with the last.
    const pass = `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
    const opaque = { depthTest: false, depthWrite: false, blending: THREE.NoBlending } as const;
    this.blur = new THREE.ShaderMaterial({
      ...opaque,
      uniforms: { map: { value: null }, step: { value: new THREE.Vector2() } },
      vertexShader: pass,
      fragmentShader: `
        uniform sampler2D map;
        uniform vec2 step;
        varying vec2 vUv;
        void main() {
          // Nine-tap Gaussian.
          vec4 sum = texture2D(map, vUv) * 0.2270270270;
          sum += (texture2D(map, vUv + step * 1.3846153846) + texture2D(map, vUv - step * 1.3846153846)) * 0.3162162162;
          sum += (texture2D(map, vUv + step * 3.2307692308) + texture2D(map, vUv - step * 3.2307692308)) * 0.0702702703;
          gl_FragColor = sum;
        }`,
    });
    this.blend = new THREE.ShaderMaterial({
      ...opaque,
      uniforms: { now: { value: null }, before: { value: null }, keep: { value: TEMPORAL_KEEP } },
      vertexShader: pass,
      fragmentShader: `
        uniform sampler2D now;
        uniform sampler2D before;
        uniform float keep;
        varying vec2 vUv;
        void main() { gl_FragColor = mix(texture2D(now, vUv), texture2D(before, vUv), keep); }`,
    });
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.composite);
    this.quad.frustumCulled = false;
    this.screen.add(this.quad);
  }

  /** How much each particle counts for, against the particles this was
   *  tuned on. An engine with finer particles packs more of them into the
   *  same pool; at full weight their sum ran off the top of what the
   *  off-screen layer can hold, and every colour came out white. */
  share = 1;
  /** Blob size against the default, for engines whose particles sit wider
   *  apart (set before the first resize). */
  blobScale = 1;
  /** 0: the drinks' own colours. 1: clear water. 2: clear, tinted by the drink. 3: cloudy and bright, as poured energy drinks look. */
  look = 0;

  resize(width: number, height: number, pixelRatio: number) {
    const scale = pixelRatio * DETAIL;
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    for (const t of [this.target, this.scratch, ...this.history]) t.setSize(w, h);
    this.pointMaterial.uniforms.size.value = BLOB_RADIUS * this.blobScale * 2 * scale;
    this.composite.uniforms.texel.value.set(1 / this.target.width, 1 / this.target.height);
    this.composite.uniforms.px.value = scale;
  }

  /** Copy the simulation's readout. Positions arrive in y-down pixels. */
  sync(fluid: Float32Array, info: Float32Array, width: number, floor: number, screenH: number) {
    const count = info[F_COUNT];
    const { positions, tints, weights } = this;
    let moving = 0;
    for (let i = 0; i < count; i++) {
      const o = i * FLUID_STRIDE;
      let bx = fluid[o + 2] * SMEAR_TIME;
      let by = fluid[o + 3] * SMEAR_TIME;
      const length = Math.sqrt(bx * bx + by * by);
      if (length > SMEAR_TIME * FIZZ_STIR_SPEED) moving++;
      if (length > SMEAR_MAX) {
        bx *= SMEAR_MAX / length;
        by *= SMEAR_MAX / length;
      }
      const stretch = Math.min(1, length / SMEAR_MAX);
      const weight = (1 / SMEAR + (SMEAR_WEIGHT - 1 / SMEAR) * stretch) * this.share;
      for (let k = 0; k < SMEAR; k++) {
        const at = (i * SMEAR + k) * 3;
        const back = k / (SMEAR - 1);
        positions[at] = fluid[o] - bx * back;
        positions[at + 1] = screenH - (fluid[o + 1] - by * back);
        tints[at] = fluid[o + 4];
        tints[at + 1] = fluid[o + 5];
        tints[at + 2] = fluid[o + 6];
        weights[i * SMEAR + k] = weight;
      }
    }
    this.geometry.getAttribute("position").needsUpdate = true;
    this.geometry.getAttribute("tint").needsUpdate = true;
    this.geometry.getAttribute("weight").needsUpdate = true;
    this.geometry.setDrawRange(0, count * SMEAR);

    const level = info[F_BASE];
    this.base.visible = level > 0.5;
    // Overlap the particles resting on the slab so no seam shows.
    const top = level + SPACING;
    this.base.scale.set(width, top, 1);
    this.base.position.set(width / 2, screenH - floor + top / 2, 0);
    (this.baseMaterial.uniforms.tint.value as THREE.Color).setRGB(info[F_RGB], info[F_RGB + 1], info[F_RGB + 2]);
    // Carbonation: liquid that has just been poured or is being stirred
    // fizzes; left alone it goes flat over a few seconds and the bubbles
    // (and the redraws they need) stop.
    const now = performance.now() / 1000;
    const dt = Math.min(0.1, now - this.fizzAt);
    this.fizzAt = now;
    const stirred = count > 0 ? Math.min(1, (moving / count) * 4) : 0;
    const poured = count > this.fizzCount ? 1 : 0;
    this.fizzCount = count;
    this.fizz = Math.max(this.fizz * Math.exp(-dt / FIZZ_FADE), stirred, poured);
    if (count === 0 && !this.base.visible) this.fizz = 0;
    this.composite.uniforms.fizz.value = this.fizz;
    this.composite.uniforms.look.value = this.look;
    this.composite.uniforms.time.value = now % 1000;
    this.visible = count > 0 || this.base.visible;
  }

  private run(gl: THREE.WebGLRenderer, material: THREE.ShaderMaterial, into: THREE.WebGLRenderTarget) {
    this.quad.material = material;
    gl.setRenderTarget(into);
    gl.render(this.screen, this.screenCamera);
  }

  /** Sum the blobs off-screen and smooth the result. Call before drawing
   *  the main scene. */
  accumulate(gl: THREE.WebGLRenderer, camera: THREE.Camera) {
    if (!this.visible) return;
    gl.setRenderTarget(this.target);
    gl.setClearColor(0x000000, 0);
    gl.clear();
    gl.render(this.blobs, camera);

    const texel = this.composite.uniforms.texel.value as THREE.Vector2;
    this.blur.uniforms.map.value = this.target.texture;
    this.blur.uniforms.step.value.set(texel.x * BLUR_SPREAD, 0);
    this.run(gl, this.blur, this.scratch);
    this.blur.uniforms.map.value = this.scratch.texture;
    this.blur.uniforms.step.value.set(0, texel.y * BLUR_SPREAD);
    this.run(gl, this.blur, this.target);

    const before = this.history[this.latest];
    this.latest = 1 - this.latest;
    this.blend.uniforms.now.value = this.target.texture;
    this.blend.uniforms.before.value = before.texture;
    this.run(gl, this.blend, this.history[this.latest]);
    this.composite.uniforms.map.value = this.history[this.latest].texture;
    this.quad.material = this.composite;
    gl.setRenderTarget(null);
  }

  /** Lay the liquid over whatever has been drawn so far. */
  overlay(gl: THREE.WebGLRenderer) {
    if (!this.visible) return;
    const auto = gl.autoClear;
    gl.autoClear = false;
    gl.render(this.screen, this.screenCamera);
    gl.autoClear = auto;
  }
}
