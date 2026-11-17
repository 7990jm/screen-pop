// Most sounds are synthesised from filtered noise. Crushing a can plays
// recorded samples from public/sounds; the rest can be replaced the same way.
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
  src.connect(filter).connect(amp).connect(ac.destination);
  src.start();
}

/** Recorded can crushes, cleaned of hum and cut into single sounds:
 *  `sounds/crush-short-N.mp3` and `sounds/crush-long-N.mp3`. */
const CRUSH_CLIPS = { short: 6, long: 5 };
const crushes: Record<"short" | "long", AudioBuffer[]> = { short: [], long: [] };
const lastCrush: Record<"short" | "long", AudioBuffer | null> = { short: null, long: null };
let crushesLoading = false;

async function loadCrushes() {
  const ac = audio();
  if (!ac || crushesLoading) return;
  crushesLoading = true;
  for (const kind of ["short", "long"] as const)
    for (let n = 1; n <= CRUSH_CLIPS[kind]; n++) {
      try {
        const response = await fetch(`/sounds/crush-${kind}-${n}.mp3`);
        if (!response.ok || !(response.headers.get("content-type") ?? "").startsWith("audio")) continue;
        crushes[kind].push(await ac.decodeAudioData(await response.arrayBuffer()));
      } catch {
        // A clip that will not load is simply left out.
      }
    }
}
addEventListener("mousedown", () => void loadCrushes(), { capture: true, once: true });

function playCrush(step: number, flat: boolean) {
  const ac = audio();
  if (!ac || ac.state !== "running" || settings.volume <= 0) return true;
  const kind = flat && crushes.long.length ? "long" : "short";
  const pool = crushes[kind];
  if (!pool.length) return false;
  // Never the same recording twice running.
  const choices = pool.length > 1 ? pool.filter((b) => b !== lastCrush[kind]) : pool;
  const buffer = choices[Math.floor(Math.random() * choices.length)];
  lastCrush[kind] = buffer;
  const source = ac.createBufferSource();
  source.buffer = buffer;
  source.playbackRate.value = 0.94 + step * 0.03 + Math.random() * 0.1;
  const amp = ac.createGain();
  amp.gain.value = settings.volume * 0.9;
  source.connect(amp).connect(ac.destination);
  source.start();
  return true;
}

export const sfx = {
  /** Tab cracking open. */
  hiss: (strength = 0.4) => noise(0.35 + strength * 0.5, 7000, 3500, 0.12 + strength * 0.2, "highpass"),
  /** Can bursting. */
  pop: () => {
    noise(0.22, 900, 80, 0.9, "lowpass");
    noise(0.9, 6000, 1500, 0.3, "highpass");
  },
  /** Aluminium giving way. Plays one of the recorded crushes: a short
   *  crackle for each notch, a full crumple when the can is flattened
   *  (`flat`). Later steps play slightly higher. Falls back to filtered
   *  noise until the recordings have loaded. */
  crunch: (step = 0, flat = false) => {
    if (playCrush(step, flat)) return;
    noise(0.09, 2600 + step * 700, 900, 0.5, "bandpass");
    noise(0.05, 5200 + step * 900, 2500, 0.25, "highpass");
  },
  /** Can dropping into the bin. */
  clank: () => {
    noise(0.12, 1800, 500, 0.4, "bandpass");
    noise(0.25, 400, 90, 0.35, "lowpass");
  },
  /** Can landing after a slap. */
  thud: () => noise(0.08, 500, 120, 0.25, "lowpass"),
};

/** The sound of liquid running down the drain. There is no synthesised
 *  version: it plays `sounds/drain.mp3` on a loop if that file has been
 *  supplied, and is silent otherwise. */
export const drainSound = (() => {
  let sample: AudioBuffer | null = null;
  let playing: { source: AudioBufferSourceNode; amp: GainNode } | null = null;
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
      amp.gain.exponentialRampToValueAtTime(settings.volume, ac.currentTime + 0.3);
      source.connect(amp).connect(ac.destination);
      source.start();
      playing = { source, amp };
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
