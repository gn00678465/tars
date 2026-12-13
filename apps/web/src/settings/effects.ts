import { useSyncExternalStore } from "react";

export const PALETTES = ["aurora", "halo", "frost", "spark"] as const;
export type HaloPalette = (typeof PALETTES)[number];

export const ORIGINS = ["bottom-arc", "mic-radial"] as const;
export type HaloOrigin = (typeof ORIGINS)[number];

export const TRANSCRIPTIONS = ["SMART", "VERBATIM"] as const;
export type Transcription = (typeof TRANSCRIPTIONS)[number];

export interface EffectSettings {
  readonly palette: HaloPalette;
  readonly origin: HaloOrigin;
  readonly transcription: Transcription;
}

export const DEFAULT_EFFECTS: EffectSettings = {
  palette: "aurora",
  origin: "bottom-arc",
  transcription: "SMART",
};

/** Bump the version when a field changes meaning: an old value then reads as the default. */
export const EFFECTS_KEY = "tars.effects.v1";

const oneOf = <T extends string>(list: readonly T[], v: unknown, fallback: T): T =>
  list.find((x) => x === v) ?? fallback;

/** Each field on its own: a bad or missing one falls back to its default, the rest are kept. */
export function parseEffects(raw: string | null): EffectSettings {
  let data: unknown;
  try {
    data = raw === null ? undefined : JSON.parse(raw);
  } catch {
    data = undefined;
  }
  const o: Partial<Record<keyof EffectSettings, unknown>> =
    typeof data === "object" && data !== null ? data : {};
  return {
    palette: oneOf(PALETTES, o.palette, DEFAULT_EFFECTS.palette),
    origin: oneOf(ORIGINS, o.origin, DEFAULT_EFFECTS.origin),
    transcription: oneOf(TRANSCRIPTIONS, o.transcription, DEFAULT_EFFECTS.transcription),
  };
}

/** A private window or a blocked site may throw on any access to localStorage. */
function rawEffects(): string | null {
  try {
    return localStorage.getItem(EFFECTS_KEY);
  } catch {
    return null;
  }
}

let cached: { readonly raw: string | null; readonly value: EffectSettings } | undefined;

/** This device's choice; the same object while the stored text is unchanged. */
export function readEffects(): EffectSettings {
  const raw = rawEffects();
  if (cached?.raw !== raw) cached = { raw, value: parseEffects(raw) };
  return cached.value;
}

const listeners = new Set<() => void>();

/** Another tab's write or clear; this tab's own writes fire no storage event. */
const onStorage = (e: StorageEvent) => {
  if (e.key !== EFFECTS_KEY && e.key !== null) return;
  for (const l of listeners) l();
};

const subscribe = (listener: () => void) => {
  if (listeners.size === 0) window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
};

/** When the browser refuses to store it, the choice still holds until the page reloads. */
export function saveEffects(patch: Partial<EffectSettings>): void {
  const next = { ...readEffects(), ...patch };
  const raw = JSON.stringify(next);
  let stored = true;
  try {
    localStorage.setItem(EFFECTS_KEY, raw);
  } catch {
    stored = false;
  }
  cached = { raw: stored ? raw : rawEffects(), value: next };
  for (const l of listeners) l();
}

export function useEffectSettings(): readonly [
  EffectSettings,
  (patch: Partial<EffectSettings>) => void,
] {
  const value = useSyncExternalStore(subscribe, readEffects);
  return [value, saveEffects];
}
