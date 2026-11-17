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
  /** Liquid running out through the floor. */
  gurgle: () => {
    for (let i = 0; i < 5; i++) setTimeout(() => noise(0.16, 300 + Math.random() * 300, 90, 0.3, "bandpass"), i * 150);
  },
  /** Can landing after a slap. */
  thud: () => noise(0.08, 500, 120, 0.25, "lowpass"),
};
