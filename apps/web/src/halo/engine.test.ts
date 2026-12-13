// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { createHaloEngine, frameAt, type Play, waveOf } from "./engine.ts";
import { fake2d, fakeFrames, place } from "./fake.ts";

const BOX = { left: 0, top: 0, width: 800, height: 600 };

let container: HTMLElement;
let glCanvas: HTMLCanvasElement;
let flatCanvas: HTMLCanvasElement;
let card: HTMLElement;

beforeEach(() => {
  container = document.createElement("div");
  glCanvas = document.createElement("canvas");
  flatCanvas = document.createElement("canvas");
  glCanvas.hidden = flatCanvas.hidden = true;
  card = document.createElement("div");
  card.dataset.haloBorder = "";
  container.append(card, glCanvas, flatCanvas);
  document.body.append(container);
  place(container, { x: 0, y: 0, width: 800, height: 600 });
  place(card, { x: 350, y: 500, width: 100, height: 40 });
  vi.stubGlobal("devicePixelRatio", 3);
});

afterEach(() => {
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const PLAY: Play = {
  palette: "aurora",
  origin: "bottom-arc",
  point: null,
  dark: true,
  reduced: false,
};

test("bottom-arc rises from below the middle; mic-radial grows from the point", () => {
  const arc = waveOf("bottom-arc", null, BOX, false);
  expect(arc.centerX).toBe(400);
  expect(arc.centerY).toBe(600 + 650);
  expect(arc.startRadius).toBe(650);
  expect(arc.duration).toBe(1000);
  const radial = waveOf("mic-radial", { x: 700, y: 560 }, { ...BOX, left: 100, top: 20 }, false);
  expect([radial.centerX, radial.centerY, radial.startRadius]).toEqual([600, 540, 24]);
  expect(radial.startRadius + radial.growth).toBeGreaterThan(Math.hypot(600, 540));
  expect(waveOf("mic-radial", null, BOX, false)).toEqual(arc);
});

test("the ring grows and fades out; under reduced motion it is shorter and does not move", () => {
  const wave = waveOf("bottom-arc", null, BOX, false);
  const at = (t: number) => frameAt(wave, t);
  expect(at(0)).toEqual({ radius: wave.startRadius, strength: 0 });
  expect(at(0.5).radius).toBeGreaterThan(at(0.1).radius);
  expect(at(0.03).strength).toBeCloseTo(1, 2);
  expect(at(1).strength).toBeCloseTo(0, 5);

  const still = waveOf("bottom-arc", null, BOX, true);
  expect(still.duration).toBeLessThan(wave.duration);
  const radii = [0, 0.25, 0.5, 0.75, 1].map((t) => frameAt(still, t).radius);
  expect(new Set(radii).size).toBe(1);
  expect(frameAt(still, 0.5).strength).toBeCloseTo(1, 5);
});

test("without WebGL2 the 2D canvas plays, then hides with no frame left", () => {
  const drawn = fake2d();
  const frames = fakeFrames();
  const engine = createHaloEngine(container, glCanvas, flatCanvas);
  expect(frames.pending()).toBe(0);
  engine.play(PLAY);
  expect(flatCanvas.hidden).toBe(false);
  expect(glCanvas.hidden).toBe(true);
  expect([flatCanvas.width, flatCanvas.height]).toEqual([1600, 1200]);
  expect(container.dataset.haloPalette).toBe("aurora");
  frames.run(1000, 1300);
  expect(drawn.gradients.length).toBeGreaterThan(10);
  expect(drawn.gradients.at(-1)?.[2]).toMatch(/^rgba\(160, 110, 255, /);
  frames.run(1316, 2008);
  expect(flatCanvas.hidden).toBe(true);
  expect(frames.pending()).toBe(0);
});

test("light rings on a light page", () => {
  const drawn = fake2d();
  const frames = fakeFrames();
  createHaloEngine(container, glCanvas, flatCanvas).play({ ...PLAY, dark: false });
  frames.run(0, 300);
  expect(drawn.gradients.at(-1)?.[2]).toMatch(/^rgba\(180, 130, 255, /);
});

test("a bordered element glints as the ring passes, and is cleared after", () => {
  fake2d();
  const frames = fakeFrames();
  createHaloEngine(container, glCanvas, flatCanvas).play(PLAY);
  expect(container.classList.contains("halo-active")).toBe(true);
  const glint = () => card.style.getPropertyValue("--halo-glint");
  const seen: number[] = [];
  for (let now = 0; now < 1000; now += 16) {
    frames.step(now);
    seen.push(Number(glint()));
  }
  expect(Math.max(...seen)).toBeGreaterThan(0.5);
  expect(seen.at(-1)).toBeLessThan(0.05);
  frames.step(1008);
  expect(glint()).toBe("");
  expect(card.getAttribute("style") ?? "").toBe("");
  expect(container.classList.contains("halo-active")).toBe(false);
});

test("under reduced motion the strength is halved and no border glints", () => {
  const drawn = fake2d();
  const frames = fakeFrames();
  const engine = createHaloEngine(container, glCanvas, flatCanvas);
  const peak = (reduced: boolean, t: number) => {
    engine.play({ ...PLAY, reduced });
    frames.step(0);
    frames.step(t);
    if (t > 200) throw new Error("a gap past 220 ms counts as a stall");
    const stops = drawn.gradients.at(-1) ?? [];
    return Number(/, ([\d.]+)\)$/.exec(stops[2] ?? "")?.[1]);
  };
  const full = peak(false, 30);
  engine.play({ ...PLAY, reduced: true });
  frames.run(0, 300);
  const reduced = Number(/, ([\d.]+)\)$/.exec(drawn.gradients.at(-1)?.[2] ?? "")?.[1]);
  expect(reduced).toBeCloseTo(full / 2, 2);
  expect(container.classList.contains("halo-active")).toBe(false);
  expect(card.style.getPropertyValue("--halo-glint")).toBe("");
});

test("playing again cuts the last sweep short: one frame waits, not two", () => {
  fake2d();
  const frames = fakeFrames();
  const engine = createHaloEngine(container, glCanvas, flatCanvas);
  engine.play(PLAY);
  frames.run(0, 100);
  engine.play({ ...PLAY, palette: "frost" });
  expect(frames.pending()).toBe(1);
  expect(container.dataset.haloPalette).toBe("frost");
  frames.run(5000, 5990);
  expect(flatCanvas.hidden).toBe(false);
  frames.step(6000);
  expect(flatCanvas.hidden).toBe(true);
});

test("a stalled frame (a permission sheet) does not eat the sweep", () => {
  fake2d();
  const frames = fakeFrames();
  createHaloEngine(container, glCanvas, flatCanvas).play(PLAY);
  frames.run(0, 400);
  frames.step(3000);
  expect(flatCanvas.hidden).toBe(false);
  expect(frames.pending()).toBe(1);
  frames.run(3016, 3560);
  expect(flatCanvas.hidden).toBe(false);
  frames.run(3576, 3640);
  expect(flatCanvas.hidden).toBe(true);
});

test("dispose and stop leave no frame, no canvas and no glint", () => {
  fake2d();
  const frames = fakeFrames();
  const engine = createHaloEngine(container, glCanvas, flatCanvas);
  engine.play(PLAY);
  frames.run(0, 200);
  engine.dispose();
  expect(frames.pending()).toBe(0);
  expect(flatCanvas.hidden).toBe(true);
  expect(card.style.getPropertyValue("--halo-glint")).toBe("");
  expect(container.classList.contains("halo-active")).toBe(false);
});

test("with no canvas context at all the sweep still runs its course and ends", () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const frames = fakeFrames();
  createHaloEngine(container, glCanvas, flatCanvas).play(PLAY);
  expect(flatCanvas.hidden && glCanvas.hidden).toBe(true);
  frames.run(0, 48);
  expect(Number(card.style.getPropertyValue("--halo-glint"))).toBeGreaterThan(0.3);
  frames.run(64, 1008);
  expect(frames.pending()).toBe(0);
  expect(container.classList.contains("halo-active")).toBe(false);
});

test("a WebGL2 context lost between sweeps: the next one plays on the 2D canvas", () => {
  const drawn = fake2d();
  const frames = fakeFrames();
  const flat2d = flatCanvas.getContext("2d");
  let lost = false;
  const gl = new Proxy(
    { isContextLost: () => lost },
    { get: (o, k) => (k in o ? o[k as keyof typeof o] : () => true) },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((kind: string) =>
    kind === "webgl2" ? gl : kind === "2d" ? flat2d : null) as never);
  const engine = createHaloEngine(container, glCanvas, flatCanvas);
  engine.play(PLAY);
  expect([glCanvas.hidden, flatCanvas.hidden]).toEqual([false, true]);
  engine.stop();
  lost = true;
  engine.play(PLAY);
  expect([glCanvas.hidden, flatCanvas.hidden]).toEqual([true, false]);
  frames.run(0, 300);
  expect(drawn.gradients.length).toBeGreaterThan(5);
});
