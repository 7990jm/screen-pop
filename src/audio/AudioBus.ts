// Sounds are synthesised from filtered noise, so the app ships no audio
// files. Recorded samples can replace these one by one later.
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

export const sfx = {
  /** Tab cracking open. */
  hiss: (strength = 0.4) => noise(0.35 + strength * 0.5, 7000, 3500, 0.12 + strength * 0.2, "highpass"),
  /** Can bursting. */
  pop: () => {
    noise(0.22, 900, 80, 0.9, "lowpass");
    noise(0.9, 6000, 1500, 0.3, "highpass");
  },
  /** Aluminium giving way; later steps sound tighter and higher. */
  crunch: (step = 0) => {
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

/** The sound of liquid running down the drain: one continuous rush of
 *  filtered noise that swells in, wavers slowly like water circling a
 *  plughole, and ends in a short slurp. (Repeated short bursts sounded like
 *  gunfire.) */
export const drainSound = (() => {
  let running: { source: AudioBufferSourceNode; wobble: OscillatorNode; amp: GainNode; filter: BiquadFilterNode } | null = null;
  return {
    start() {
      const ac = audio();
      if (running || !ac || ac.state !== "running" || settings.volume <= 0) return;
      const buffer = ac.createBuffer(1, ac.sampleRate * 2, ac.sampleRate);
      const data = buffer.getChannelData(0);
      // Brown-ish noise: each sample drifts from the last, for a low rush
      // rather than a hiss.
      let last = 0;
      for (let i = 0; i < data.length; i++) {
        last = (last + (Math.random() * 2 - 1) * 0.06) * 0.985;
        data[i] = last * 6;
      }
      const source = ac.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      const filter = ac.createBiquadFilter();
      filter.type = "bandpass";
      filter.frequency.value = 420;
      filter.Q.value = 0.9;
      // A slow wobble of the filter is the swirl.
      const wobble = ac.createOscillator();
      wobble.frequency.value = 2.3;
      const depth = ac.createGain();
      depth.gain.value = 150;
      wobble.connect(depth).connect(filter.frequency);
      const amp = ac.createGain();
      amp.gain.setValueAtTime(0.0001, ac.currentTime);
      amp.gain.exponentialRampToValueAtTime(0.5 * settings.volume, ac.currentTime + 0.5);
      source.connect(filter).connect(amp).connect(ac.destination);
      source.start();
      wobble.start();
      running = { source, wobble, amp, filter };
    },
    /** Fade out; with `slurp`, finish on the last gulp going down. */
    stop(slurp = false) {
      const ac = audio();
      if (!running || !ac) return;
      const { source, wobble, amp, filter } = running;
      running = null;
      const end = ac.currentTime + (slurp ? 0.7 : 0.3);
      if (slurp) {
        filter.frequency.cancelScheduledValues(ac.currentTime);
        filter.frequency.setValueAtTime(filter.frequency.value, ac.currentTime);
        filter.frequency.exponentialRampToValueAtTime(1100, ac.currentTime + 0.45);
        filter.Q.setValueAtTime(4, ac.currentTime);
      }
      amp.gain.cancelScheduledValues(ac.currentTime);
      amp.gain.setValueAtTime(Math.max(0.0001, amp.gain.value), ac.currentTime);
      amp.gain.exponentialRampToValueAtTime(0.0001, end);
      source.stop(end + 0.05);
      wobble.stop(end + 0.05);
    },
  };
})();
