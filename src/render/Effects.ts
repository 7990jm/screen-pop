// Flip effects (docs, #flip): a glowing spin ring with a tail around a can
// being whirled (the faster, the brighter and longer), sparkles thrown off
// it, and a starburst when a flipped can lands standing.
type Spark = { x: number; y: number; vx: number; vy: number; life: number; max: number; size: number; hue: number; star: boolean };

export class Effects {
  private c = document.createElement("canvas");
  private g = this.c.getContext("2d")!;
  private sparks: Spark[] = [];
  private rings: { x: number; y: number; age: number }[] = [];
  private spin: { x: number; y: number; angle: number; w: number; r: number } | null = null;
  private last = performance.now();

  constructor() {
    Object.assign(this.c.style, { position: "fixed", inset: "0", pointerEvents: "none", zIndex: "5" });
    document.body.appendChild(this.c);
    const size = () => {
      const d = devicePixelRatio || 1;
      this.c.width = innerWidth * d;
      this.c.height = innerHeight * d;
      this.c.style.width = innerWidth + "px";
      this.c.style.height = innerHeight + "px";
      this.g.setTransform(d, 0, 0, d, 0, 0);
    };
    size();
    addEventListener("resize", size);
    const loop = () => { requestAnimationFrame(loop); this.draw(); };
    requestAnimationFrame(loop);
  }

  /** The can in hand this frame (null when none): where, its turn and spin. */
  whirl(at: { x: number; y: number; angle: number; w: number; r: number } | null) {
    this.spin = at;
  }

  /** Speed lines behind a can thrown up (strength 0..1). */
  streak(x: number, y: number, vx: number, vy: number, strength: number) {
    const s = Math.hypot(vx, vy) || 1;
    for (let i = 0; i < 3; i++) {
      const off = (Math.random() - 0.5) * 50;
      this.sparks.push({ x: x + (-vy / s) * off, y: y + (vx / s) * off, vx: -vx * 0.15, vy: -vy * 0.15, life: 0, max: 0.25, size: 3 + strength * 4, hue: 195, star: false });
    }
  }

  /** The ring a rally can may be clicked inside, this frame (green when it
   *  can be hit now). */
  reach(x: number, y: number, r: number, live: boolean) {
    this.reaches.push({ x, y, r, live });
  }
  private reaches: { x: number; y: number; r: number; live: boolean }[] = [];
  private drawnReaches: { x: number; y: number; r: number; live: boolean }[] = [];
  /** The world finished a frame: show the rings it gave (none clears them). */
  commitReach() {
    this.drawnReaches = this.reaches;
    this.reaches = [];
  }

  /** The rally scoreboard (null hides it). */
  score(s: { now: number; best: number; hot: boolean } | null) {
    this.board = s;
  }
  private board: { now: number; best: number; hot: boolean } | null = null;

  /** Big text that floats up and fades (a score). */
  say(text: string, x: number, y: number) {
    this.words.push({ text, x, y, age: 0 });
  }
  private words: { text: string; x: number; y: number; age: number }[] = [];

  /** A rally can striking the far wall: a cyan shockwave and white rays,
   *  sized to how far away it is (`size` 1 at the glass). Unlike a flip's
   *  gold starburst. */
  clang(x: number, y: number, size: number) {
    this.shocks.push({ x, y, age: 0, size: Math.max(0.15, size) });
  }
  private shocks: { x: number; y: number; age: number; size: number }[] = [];

  /** A flipped can stood up here. */
  stood(x: number, y: number) {
    this.rings.push({ x, y, age: 0 });
    for (let i = 0; i < 26; i++) {
      const a = -Math.PI * (0.1 + 0.8 * Math.random());
      const s = 250 + Math.random() * 450;
      this.sparks.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: 0, max: 0.6 + Math.random() * 0.4, size: 5 + Math.random() * 7, hue: 40 + Math.random() * 20, star: true });
    }
  }

  private draw() {
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const g = this.g;
    g.clearRect(0, 0, innerWidth, innerHeight);
    // Reach rings (kept from the last frame the world drew, as it may not
    // draw every frame).
    for (const q of this.drawnReaches) {
      const pulse = q.live ? 0.75 + 0.25 * Math.sin(now / 90) : 1;
      g.lineWidth = q.live ? 3 : 1.5;
      g.setLineDash(q.live ? [] : [8, 8]);
      g.strokeStyle = q.live ? `rgba(120,255,140,${0.4 * pulse})` : "rgba(220,225,230,0.18)";
      g.beginPath();
      g.arc(q.x, q.y, q.r, 0, Math.PI * 2);
      g.stroke();
      if (q.live) {
        g.fillStyle = "rgba(120,255,140,0.03)";
        g.fill();
      }
    }
    g.setLineDash([]);
    g.globalCompositeOperation = "lighter";
    const s = this.spin;
    if (s) {
      const speed = Math.min(1, Math.max(0, (Math.abs(s.w) - 4) / 16));
      if (speed > 0) {
        // The ring the can sweeps, and a tail behind its turning end.
        const dir = Math.sign(s.w);
        const tail = 0.6 + speed * 2.6;
        for (let k = 0; k < 3; k++) {
          const r = s.r * (0.85 + k * 0.12);
          const steps = 24;
          for (let i = 0; i < steps; i++) {
            const a0 = s.angle - Math.PI / 2 - dir * (tail * i) / steps;
            const a1 = s.angle - Math.PI / 2 - dir * (tail * (i + 1)) / steps;
            const fade = (1 - i / steps) * speed * (1 - k * 0.3);
            g.strokeStyle = `hsla(${200 + k * 15},100%,${65 + 20 * (1 - i / steps)}%,${fade})`;
            g.lineWidth = (10 - k * 3) * (1 - i / steps) + 1;
            g.lineCap = "round";
            g.beginPath();
            g.arc(s.x, s.y, r, a0, a1, dir > 0);
            g.stroke();
            // The other end of the can sweeps the same circle opposite.
            g.beginPath();
            g.arc(s.x, s.y, r, a0 + Math.PI, a1 + Math.PI, dir > 0);
            g.stroke();
          }
        }
        // A soft glow in the middle.
        const glow = g.createRadialGradient(s.x, s.y, 0, s.x, s.y, s.r * 1.1);
        glow.addColorStop(0, `hsla(205,100%,70%,${0.25 * speed})`);
        glow.addColorStop(1, "hsla(205,100%,60%,0)");
        g.fillStyle = glow;
        g.beginPath();
        g.arc(s.x, s.y, s.r * 1.1, 0, Math.PI * 2);
        g.fill();
        // Sparkles flung off the ends.
        if (Math.random() < speed * 1.5) for (const end of [0, Math.PI]) {
          const a = s.angle - Math.PI / 2 + end;
          const x = s.x + Math.cos(a) * s.r, y = s.y + Math.sin(a) * s.r;
          const tv = s.w * s.r * 0.5;
          this.sparks.push({ x, y, vx: -Math.sin(a) * tv + (Math.random() - 0.5) * 80, vy: Math.cos(a) * tv + (Math.random() - 0.5) * 80, life: 0, max: 0.35 + Math.random() * 0.25, size: 2 + Math.random() * 4, hue: 190 + Math.random() * 40, star: false });
        }
      }
    }
    for (const r of this.rings) {
      r.age += dt;
      const t = r.age / 0.5;
      g.strokeStyle = `hsla(45,100%,70%,${Math.max(0, 1 - t)})`;
      g.lineWidth = 6 * (1 - t) + 1;
      g.beginPath();
      g.ellipse(r.x, r.y, 30 + 160 * t, 8 + 30 * t, 0, 0, Math.PI * 2);
      g.stroke();
    }
    this.rings = this.rings.filter((r) => r.age < 0.5);
    for (const k of this.shocks) {
      k.age += dt;
      const t = k.age / 0.45;
      const a = Math.max(0, 1 - t);
      const R = (40 + 260 * t) * k.size * 2.2;
      for (let i = 0; i < 2; i++) {
        g.strokeStyle = `hsla(${185 + i * 20},100%,${70 - i * 10}%,${a * (1 - i * 0.4)})`;
        g.lineWidth = (5 - i * 2) * a + 1;
        g.beginPath();
        g.arc(k.x, k.y, R * (1 - i * 0.35), 0, Math.PI * 2);
        g.stroke();
      }
      g.strokeStyle = `rgba(255,255,255,${a})`;
      g.lineWidth = 2;
      for (let i = 0; i < 12; i++) {
        const ang = (i / 12) * Math.PI * 2 + k.size;
        const r0 = R * 0.35, r1 = R * (0.55 + 0.25 * (i % 2));
        g.beginPath();
        g.moveTo(k.x + Math.cos(ang) * r0, k.y + Math.sin(ang) * r0);
        g.lineTo(k.x + Math.cos(ang) * r1, k.y + Math.sin(ang) * r1);
        g.stroke();
      }
    }
    this.shocks = this.shocks.filter((k) => k.age < 0.45);
    for (const p of this.sparks) {
      p.life += dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += (p.star ? 900 : 0) * dt;
      p.vx *= 0.97;
      const a = Math.max(0, 1 - p.life / p.max);
      g.fillStyle = `hsla(${p.hue},100%,75%,${a})`;
      if (p.star) {
        g.save();
        g.translate(p.x, p.y);
        g.rotate(p.life * 8);
        g.beginPath();
        for (let i = 0; i < 10; i++) {
          const rr = i % 2 ? p.size * 0.4 : p.size;
          g.lineTo(Math.cos((i * Math.PI) / 5) * rr, Math.sin((i * Math.PI) / 5) * rr);
        }
        g.fill();
        g.restore();
      } else {
        g.beginPath();
        g.arc(p.x, p.y, p.size * a, 0, Math.PI * 2);
        g.fill();
      }
    }
    this.sparks = this.sparks.filter((p) => p.life < p.max);
    g.globalCompositeOperation = "source-over";
    for (const w of this.words) {
      w.age += dt;
      const a = Math.max(0, 1 - w.age / 1.2);
      g.font = "900 54px -apple-system, Helvetica, sans-serif";
      g.textAlign = "center";
      g.lineWidth = 6;
      g.strokeStyle = `rgba(20,30,60,${a})`;
      g.fillStyle = `rgba(255,230,90,${a})`;
      g.strokeText(w.text, w.x, w.y - w.age * 60);
      g.fillText(w.text, w.x, w.y - w.age * 60);
    }
    this.words = this.words.filter((w) => w.age < 1.2);
    if (this.board) {
      const b = this.board, cx = innerWidth / 2;
      g.textAlign = "center";
      g.fillStyle = "rgba(15,20,35,0.55)";
      g.beginPath();
      g.roundRect(cx - 150, 36, 300, 74, 18);
      g.fill();
      g.font = "900 40px -apple-system, Helvetica, sans-serif";
      g.fillStyle = b.hot ? "#ffd84a" : "#ffffff";
      g.fillText(String(b.now), cx, 84);
      g.font = "700 15px -apple-system, Helvetica, sans-serif";
      g.fillStyle = "rgba(255,255,255,0.75)";
      g.fillText("연속", cx - 95, 80);
      g.fillStyle = b.hot ? "#ffd84a" : "rgba(255,255,255,0.75)";
      g.fillText(`최고 ${b.best}`, cx + 95, 80);
    }
    g.globalCompositeOperation = "source-over";
  }
}
