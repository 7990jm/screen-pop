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
