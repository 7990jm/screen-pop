// Sounds are recorded samples from public/sounds. Each falls back to
// filtered noise until its recordings have loaded (or if they are missing).
import { settings } from "../settings/schema";
let ctx: AudioContext | undefined;

/** Browsers only start audio after a user gesture; the first click on a can
 *  is that gesture. */
addEventListener("mousedown", () => void audio()?.resume(), { capture: true });

function audio() {
  try {
    return (ctx ??= new AudioContext());
  } catch {
    return undefined;
  }
}

/** Everything plays into this, and through a limiter: many sounds at once
 *  (a pile of cans coming down into a pool) are held back, not distorted. */
let bus: GainNode | undefined;
function out(ac: AudioContext) {
  if (bus) return bus;
  const limiter = ac.createDynamicsCompressor();
  limiter.threshold.value = -8;
  limiter.knee.value = 6;
  limiter.ratio.value = 12;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.15;
  bus = ac.createGain();
  bus.connect(limiter).connect(ac.destination);
  return bus;
}

/** How loud each sound is, in decibels below the loudest. Every recording
 *  is first brought to the same loudness (see `levelOf`), whatever level it
 *  was recorded at, so these alone decide the balance. They go by how much
 *  the sound matters: what answers the hand comes first, then cans knocking
 *  about, then things the liquid does, and last what only fills the room. */
const MIX = {
  // Answers to something the user just did.
  burst: 0, open: -2, "crush-short": -2, "crush-long": -2,
  // Cans being thrown about.
  bin: -5, clink: -7, knock: -8, shake: -8,
  // The liquid doing something.
  "splash-big": -5, "splash-mid": -9, "splash-small": -13, gurgle: -9,
  // Liquid running, under everything else.
  drain: -11, pour: -12, patter: -13, slosh: -13,
  // Barely there.
  fizz: -26,
};
/** The loudness recordings are brought to before `MIX`: the level (0 to 1,
 *  root mean square) of the loudest tenth of a second of a sound that
 *  happens once, or of the whole of one that plays round and round. */
const LEVEL = 0.16;
const mix = (kind: keyof typeof MIX) => 10 ** (MIX[kind] / 20);

/** The gain that brings a recording to `LEVEL`. */
const levels = new WeakMap<AudioBuffer, number>();
function levelOf(buffer: AudioBuffer, looped: boolean) {
  let gain = levels.get(buffer);
  if (gain !== undefined) return gain;
  const data = buffer.getChannelData(0);
  const span = looped ? data.length : Math.min(data.length, Math.round(buffer.sampleRate * 0.1));
  let loudest = 0;
  // Windows half overlapping, so a blow is not split between two.
  for (let from = 0; from + span <= data.length; from += Math.max(1, span >> 1)) {
    let sum = 0;
    for (let i = from; i < from + span; i++) sum += data[i] * data[i];
    loudest = Math.max(loudest, Math.sqrt(sum / span));
  }
  // (Within reason: a near-silent file is not turned up into hiss.)
  gain = loudest > 0 ? Math.max(0.2, Math.min(8, LEVEL / loudest)) : 1;
  levels.set(buffer, gain);
  return gain;
}

/** Filtered noise with an exponential fade. */
function noise(seconds: number, from: number, to: number, gain: number, type: BiquadFilterType) {
  const ac = audio();
  if (!ac || ac.state !== "running" || settings.volume <= 0) return;
  gain *= settings.volume;
  const buffer = ac.createBuffer(1, Math.ceil(ac.sampleRate * seconds), ac.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  const src = ac.createBufferSource();
  src.buffer = buffer;
  src.playbackRate.value = 0.9 + Math.random() * 0.2;
  const filter = ac.createBiquadFilter();
  filter.type = type;
  filter.frequency.setValueAtTime(from, ac.currentTime);
  filter.frequency.exponentialRampToValueAtTime(to, ac.currentTime + seconds);
  const amp = ac.createGain();
  amp.gain.setValueAtTime(gain, ac.currentTime);
  amp.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + seconds);
  src.connect(filter).connect(amp).connect(out(ac));
  src.start();
}

/** Recorded sounds in `public/sounds`, several takes of each so that no
 *  two in a row are the same: `sounds/<name>-N.mp3`. The crushes are our own
 *  recording, cleaned of hum and cut into single sounds; where the rest
 *  came from is listed in `public/sounds/README.md`. */
const CLIPS = {
  "crush-short": 6, "crush-long": 5, open: 2, burst: 1, bin: 3, clink: 6, knock: 2, shake: 5,
  "splash-small": 3, "splash-mid": 3, "splash-big": 2, gurgle: 2,
};
type Clip = keyof typeof CLIPS;
const clips = Object.fromEntries(Object.keys(CLIPS).map((k) => [k, []])) as unknown as Record<Clip, AudioBuffer[]>;
const lastClip: Partial<Record<Clip, AudioBuffer>> = {};
let clipsLoading = false;

async function loadClips() {
  const ac = audio();
  if (!ac || clipsLoading) return;
  clipsLoading = true;
  await Promise.all(
    (Object.keys(CLIPS) as Clip[]).flatMap((kind) =>
      Array.from({ length: CLIPS[kind] }, async (_, n) => {
        try {
          const response = await fetch(`/sounds/${kind}-${n + 1}.mp3`);
          // A missing file comes back as the app's own page, not as audio.
          if (!response.ok || !(response.headers.get("content-type") ?? "").startsWith("audio")) return;
          clips[kind].push(await ac.decodeAudioData(await response.arrayBuffer()));
        } catch {
          // A clip that will not load is simply left out.
        }
      }),
    ),
  );
}
addEventListener("mousedown", () => void loadClips(), { capture: true, once: true });

/** Play one take of a recorded sound at `gain` (0 to 1) and `rate` (1 is
 *  as recorded), each take a little different in pitch. False if there is
 *  no recording to play, true if it played or sound is off. */
function play(kind: Clip, gain = 1, rate = 1) {
  const ac = audio();
  if (!ac || ac.state !== "running" || settings.volume <= 0) return true;
  const pool = clips[kind];
  if (!pool.length) return false;
  // Never the same recording twice running.
  const choices = pool.length > 1 ? pool.filter((b) => b !== lastClip[kind]) : pool;
  const buffer = choices[Math.floor(Math.random() * choices.length)];
  lastClip[kind] = buffer;
  const source = ac.createBufferSource();
  source.buffer = buffer;
  source.playbackRate.value = rate * (0.95 + Math.random() * 0.1);
  const amp = ac.createGain();
  amp.gain.value = settings.volume * gain * mix(kind) * levelOf(buffer, false);
  source.connect(amp).connect(out(ac));
  source.start();
  return true;
}

/** Knocks are kept apart so that a pile settling is a few taps, not a roar. */
let lastKnock = 0;

export const sfx = {
  /** Tab cracking open. */
  hiss: (strength = 0.4) => {
    if (play("open", 0.6 + strength * 0.4)) return;
    noise(0.35 + strength * 0.5, 7000, 3500, 0.12 + strength * 0.2, "highpass");
  },
  /** Can bursting. */
  pop: () => {
    if (play("burst")) return;
    noise(0.22, 900, 80, 0.9, "lowpass");
    noise(0.9, 6000, 1500, 0.3, "highpass");
  },
  /** Aluminium giving way. Plays one of the recorded crushes: a short
   *  crackle for each notch, a full crumple when the can is flattened
   *  (`flat`). Later steps play slightly higher. Falls back to filtered
   *  noise until the recordings have loaded. */
  crunch: (step = 0, flat = false) => {
    const kind = flat && clips["crush-long"].length ? "crush-long" : "crush-short";
    if (play(kind, 1, 0.99 + step * 0.03)) return;
    noise(0.09, 2600 + step * 700, 900, 0.5, "bandpass");
    noise(0.05, 5200 + step * 900, 2500, 0.25, "highpass");
  },
  /** Can dropping into the bin. */
  clank: () => {
    if (play("bin")) return;
    noise(0.12, 1800, 500, 0.4, "bandpass");
    noise(0.25, 400, 90, 0.35, "lowpass");
  },
  /** A can struck: against another can (`onCan`) or against the floor, a
   *  wall or a window. `force` is 0 for a tap, 1 for a hard blow. */
  knock: (force: number, onCan: boolean) => {
    const now = performance.now();
    if (now - lastKnock < 45) return;
    lastKnock = now;
    play(onCan ? "clink" : "knock", 0.15 + 0.65 * force, 0.92 + 0.2 * force);
  },
  /** Drink slopping about inside a can that is being shaken: `force` 0 to 1
   *  is how hard, `fill` 0 to 1 how much is left in it. A nearly empty can
   *  sounds thinner and higher. */
  shake: (force: number, fill: number) => void play("shake", (0.3 + 0.6 * force) * (0.4 + 0.6 * fill), 1.15 - 0.2 * fill),
  /** Liquid landing: on the floor, on the pool, a can going in. */
  splash: (size: "small" | "mid" | "big", gain: number) => void play(`splash-${size}`, gain),
  /** The last of the liquid going down the drain. */
  gurgle: () => void play("gurgle"),
  /** Can landing after a slap. */
  thud: () => noise(0.08, 500, 120, 0.25, "lowpass"),
};

/** A recording played round and round, `sounds/<name>.mp3`, whose loudness
 *  (and how much of its treble is let through) is set from moment to moment.
 *  It only runs while it can be heard. */
class Loop {
  private sample: AudioBuffer | null = null;
  private wanted = false;
  private playing: { source: AudioBufferSourceNode; filter: BiquadFilterNode; amp: GainNode } | null = null;
  private silentSince = 0;

  constructor(private readonly name: "pour" | "patter" | "slosh" | "fizz") {}

  private async load() {
    this.wanted = true;
    const ac = audio();
    if (!ac) return;
    try {
      const response = await fetch(`/sounds/${this.name}.mp3`);
      // A missing file comes back as the app's own page, not as audio.
      if (!response.ok || !(response.headers.get("content-type") ?? "").startsWith("audio")) return;
      this.sample = await ac.decodeAudioData(await response.arrayBuffer());
    } catch {
      // No usable file: stay silent.
    }
  }

  /** `gain` 0 to 1; `bright` 0 (muffled) to 1 (as recorded); `rate` 1 is
   *  as recorded. Changes are eased in over about a tenth of a second. */
  set(gain: number, bright = 1, rate = 1) {
    const ac = audio();
    if (!ac || ac.state !== "running") return;
    if (!this.wanted) void this.load();
    const level = this.sample ? settings.volume * gain * mix(this.name) * levelOf(this.sample, true) : 0;
    const now = ac.currentTime;
    if (!this.playing) {
      if (level < 0.002 || !this.sample) return;
      const source = ac.createBufferSource();
      source.buffer = this.sample;
      source.loop = true;
      const filter = ac.createBiquadFilter();
      filter.type = "lowpass";
      const amp = ac.createGain();
      amp.gain.value = 0;
      source.connect(filter).connect(amp).connect(out(ac));
      // Not always from the same place, or every pour would open alike.
      source.start(0, Math.random() * this.sample.duration);
      this.playing = { source, filter, amp };
    }
    const { source, filter, amp } = this.playing;
    amp.gain.setTargetAtTime(level, now, 0.08);
    filter.frequency.setTargetAtTime(700 * 2 ** (bright * 4.5), now, 0.1);
    source.playbackRate.setTargetAtTime(rate, now, 0.1);
    if (level >= 0.002) this.silentSince = 0;
    else if (!this.silentSince) this.silentSince = now;
    else if (now - this.silentSince > 1.5) {
      source.stop();
      this.playing = null;
      this.silentSince = 0;
    }
  }
}

/** The continuous sounds of the liquid. `set` is called every frame the
 *  scene is alive; if the frames stop (nothing is moving), they fade out. */
export const waterSound = (() => {
  const pour = new Loop("pour");
  const patter = new Loop("patter");
  const slosh = new Loop("slosh");
  const fizz = new Loop("fizz");
  let last = 0;
  const apply = (w: { pour: number; patter: number; slosh: number; bright: number; fizz: number }) => {
    pour.set(w.pour, 1, 0.9 + 0.2 * w.pour);
    patter.set(w.patter, 0.5 + 0.5 * w.patter);
    slosh.set(w.slosh, 0.35 + 0.65 * w.bright, 0.9 + 0.25 * w.bright);
    fizz.set(w.fizz);
  };
  setInterval(() => {
    if (last && performance.now() - last > 250) {
      apply({ pour: 0, patter: 0, slosh: 0, bright: 0, fizz: 0 });
      // (Keep coming back until the loops have been stopped.)
      if (performance.now() - last > 2500) last = 0;
    }
  }, 200);
  return {
    set(w: Parameters<typeof apply>[0]) {
      last = performance.now();
      apply(w);
    },
  };
})();

/** The sound of liquid running down the drain. There is no synthesised
 *  version: it plays `sounds/drain.mp3` on a loop if that file has been
 *  supplied, and is silent otherwise. */
export const drainSound = (() => {
  let sample: AudioBuffer | null = null;
  let playing: { source: AudioBufferSourceNode; amp: GainNode } | null = null;
  let loudest = 0;
  const load = async () => {
    const ac = audio();
    if (!ac) return;
    try {
      const response = await fetch("/sounds/drain.mp3");
      // A missing file comes back as the app's own page, not as audio.
      if (!response.ok || !(response.headers.get("content-type") ?? "").startsWith("audio")) return;
      sample = await ac.decodeAudioData(await response.arrayBuffer());
    } catch {
      // No usable file: stay silent.
    }
  };
  void load();
  return {
    start() {
      const ac = audio();
      if (playing || !sample || !ac || ac.state !== "running" || settings.volume <= 0) return;
      const source = ac.createBufferSource();
      source.buffer = sample;
      source.loop = true;
      const amp = ac.createGain();
      amp.gain.setValueAtTime(0.0001, ac.currentTime);
      loudest = settings.volume * mix("drain") * levelOf(sample, true);
      amp.gain.exponentialRampToValueAtTime(loudest, ac.currentTime + 0.3);
      source.connect(amp).connect(out(ac));
      source.start();
      playing = { source, amp };
    },
    /** How much is going down, 0 (a trickle) to 1 (in full flow). */
    level(flow: number) {
      const ac = audio();
      if (!playing || !ac) return;
      playing.amp.gain.cancelScheduledValues(ac.currentTime);
      playing.amp.gain.setTargetAtTime(loudest * (0.25 + 0.75 * Math.max(0, Math.min(1, flow))), ac.currentTime, 0.15);
    },
    stop() {
      const ac = audio();
      if (!playing || !ac) return;
      const { source, amp } = playing;
      playing = null;
      amp.gain.cancelScheduledValues(ac.currentTime);
      amp.gain.setValueAtTime(Math.max(0.0001, amp.gain.value), ac.currentTime);
      amp.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + 0.4);
      source.stop(ac.currentTime + 0.45);
    },
  };
})();
