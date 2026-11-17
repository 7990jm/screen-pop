/// <reference types="vitest/config" />
import { defineConfig } from "vite";

// SharedArrayBuffer needs cross-origin isolation; the same headers are set
// for the bundled app in src-tauri/tauri.conf.json.
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  clearScreen: false,
  // The liquid tests simulate many seconds and are slow on a busy machine.
  test: { testTimeout: 120_000 },
  server: { port: 1420, strictPort: true, headers: isolation },
  preview: { headers: isolation },
  build: {
    target: "safari16",
    // Two pages: the overlay and the settings window.
    rolldownOptions: { input: { main: "index.html", settings: "settings.html", lab: "lab.html" } },
  },
});
