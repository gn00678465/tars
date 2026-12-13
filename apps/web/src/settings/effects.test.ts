// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vite-plus/test";
import { DEFAULT_EFFECTS, EFFECTS_KEY, parseEffects, readEffects, saveEffects } from "./effects.ts";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

test("the defaults are aurora, bottom-arc and SMART, under a versioned key", () => {
  expect(DEFAULT_EFFECTS).toEqual({
    palette: "aurora",
    origin: "bottom-arc",
    transcription: "SMART",
  });
  expect(EFFECTS_KEY).toMatch(/\.v\d+$/);
  expect(readEffects()).toEqual(DEFAULT_EFFECTS);
});

test("a stored choice reads back", () => {
  saveEffects({ palette: "frost", origin: "mic-radial", transcription: "VERBATIM" });
  expect(JSON.parse(localStorage.getItem(EFFECTS_KEY) ?? "")).toEqual({
    palette: "frost",
    origin: "mic-radial",
    transcription: "VERBATIM",
  });
  expect(readEffects()).toEqual({
    palette: "frost",
    origin: "mic-radial",
    transcription: "VERBATIM",
  });
});

test("saving one field keeps the others", () => {
  saveEffects({ palette: "spark" });
  saveEffects({ transcription: "VERBATIM" });
  expect(readEffects()).toEqual({
    ...DEFAULT_EFFECTS,
    palette: "spark",
    transcription: "VERBATIM",
  });
});

test("a bad or missing field falls back to its default, the rest are kept", () => {
  expect(parseEffects(null)).toEqual(DEFAULT_EFFECTS);
  expect(parseEffects("not json")).toEqual(DEFAULT_EFFECTS);
  expect(parseEffects("null")).toEqual(DEFAULT_EFFECTS);
  expect(parseEffects('"aurora"')).toEqual(DEFAULT_EFFECTS);
  expect(parseEffects("[]")).toEqual(DEFAULT_EFFECTS);
  expect(
    parseEffects(JSON.stringify({ palette: "neon", origin: "mic-radial", transcription: 1 })),
  ).toEqual({ ...DEFAULT_EFFECTS, origin: "mic-radial" });
  expect(parseEffects(JSON.stringify({ palette: "halo" }))).toEqual({
    ...DEFAULT_EFFECTS,
    palette: "halo",
  });
  expect(parseEffects(JSON.stringify({ palette: "AURORA", transcription: "smart" }))).toEqual(
    DEFAULT_EFFECTS,
  );
});

test("an older version's key is not read", () => {
  localStorage.setItem("tars.effects.v0", JSON.stringify({ palette: "frost" }));
  expect(readEffects()).toEqual(DEFAULT_EFFECTS);
});

test("a value written elsewhere is read on the next call", () => {
  expect(readEffects().palette).toBe("aurora");
  localStorage.setItem(EFFECTS_KEY, JSON.stringify({ palette: "halo" }));
  expect(readEffects().palette).toBe("halo");
  expect(readEffects()).toBe(readEffects());
});

test("a browser that refuses storage still gives the defaults, and the choice lasts the page", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new DOMException("denied", "SecurityError");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  expect(readEffects()).toEqual(DEFAULT_EFFECTS);
  saveEffects({ palette: "spark" });
  expect(readEffects().palette).toBe("spark");
});
