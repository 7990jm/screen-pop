import { invoke } from "@tauri-apps/api/core";
import { settings } from "../settings/schema";

export const HAPTIC_GENERIC = 0;
export const HAPTIC_ALIGNMENT = 1;
export const HAPTIC_LEVEL_CHANGE = 2;

/** Tick the trackpad, if the user has haptics on. */
export function buzz(pattern: number) {
  if (settings.haptics) void invoke("haptic", { pattern });
}

/** One trackpad click of a given strength (3 weak, 4 medium, 6 strong),
 *  for texture while pressing; if the user has haptics on. */
export function tick(strength: number) {
  if (settings.haptics) void invoke("haptic_tick", { strength });
}
