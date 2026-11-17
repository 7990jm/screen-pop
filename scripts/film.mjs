// Runs the packaged app's self-test with a given liquid engine and joins the
// frames it films into videos under docs/devlog/video.
//
//   npm run film -- pool          (or flip, gpu, cpu)
//   npm run film -- pool label    (adds "-label" to the file names)
//
// The self-test takes over the screen for about a minute and a half.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const engine = process.argv[2] ?? "pool";
const label = process.argv[3] ? `-${process.argv[3]}` : "";
const app = "src-tauri/target/release/bundle/macos/Screen Pop.app/Contents/MacOS/screen-pop";
const shots = join(tmpdir(), "screenpop-shots");
const out = "docs/devlog/video";
if (!existsSync(app)) throw new Error("Build the app first: npm run dist");
rmSync(shots, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await new Promise((done, fail) => {
  const run = spawn(app, [], { env: { ...process.env, SCREENPOP_SELFTEST: "1", SCREENPOP_ENGINE: engine } });
  const stop = setTimeout(() => { run.kill(); fail(new Error("self-test did not finish")); }, 6 * 60_000);
  run.stdout.on("data", (chunk) => {
    const text = String(chunk);
    for (const line of text.split("\n")) if (/SELFTEST (pool|turned|frame|after|film)/.test(line)) console.log(line.replace("[diag] SELFTEST ", ""));
    if (text.includes("SELFTEST done")) { clearTimeout(stop); run.kill(); done(); }
  });
});

const scenes = new Set(readdirSync(shots).map((f) => /^film-(.+)-\d{4}\.jpg$/.exec(f)?.[1]).filter(Boolean));
for (const scene of scenes) {
  const file = join(out, `${engine}-${scene}${label}.mp4`);
  // Frames were taken about 12 a second.
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-framerate", "12", "-i", join(shots, `film-${scene}-%04d.jpg`),
    "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-pix_fmt", "yuv420p", file]);
  console.log("wrote", file);
}
