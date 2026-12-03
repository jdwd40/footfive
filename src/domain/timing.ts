/**
 * #235: the engine pauses the live pitch plays through (breaks, penalty award and setup, shootout intro and setup), taken from the
 * fixture's saved timing snapshot in the match response, so a scene or a break summary ends exactly when the engine's next event is
 * due, at any pace. An older response without it (or a missing / invalid key) gets the explicit fallback: balance.js at normal speed.
 */
import type { MatchTiming } from "../lib/pocketbase";

export type { MatchTiming };

/** balance.js `match` pauses at normal speed (FOOTFIVE_TIME_SCALE 1): only for responses that do not publish their own. */
export const FALLBACK_TIMING: Readonly<MatchTiming> = Object.freeze({
  halfTimeMs: 30000,
  etBreakMs: 20000,
  etHalfTimeMs: 10000,
  penAwardMs: 5000,
  penSetupMs: 5000,
  shootoutIntroMs: 10000,
  shootoutRevealMs: 6500,
});

const KEYS = Object.keys(FALLBACK_TIMING) as Array<keyof MatchTiming>;

/** The published timing, each key checked on its own and filled from the fallback when absent or not a positive finite duration. */
export function matchTiming(raw: Partial<MatchTiming> | null | undefined): MatchTiming {
  const out = { ...FALLBACK_TIMING };
  if (!raw || typeof raw !== "object") return out;
  for (const k of KEYS) {
    const v = raw[k];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v;
  }
  return out;
}
