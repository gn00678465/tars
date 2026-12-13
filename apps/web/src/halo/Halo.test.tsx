// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createRef } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { render } from "../render.ts";
import { saveEffects } from "../settings/effects.ts";
import { fake2d, fakeFrames, place } from "./fake.ts";
import { type HaloHandle, ShockwaveHalo } from "./Halo.tsx";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const settleLazyEngine = async () => {
  await act(async () => {
    await import("./engine.ts");
  });
  await act(async () => new Promise((r) => setTimeout(r, 0)));
};

async function mounted() {
  const ref = createRef<HaloHandle>();
  const r = await render(
    <div className="host">
      <div className="card" data-halo-border="" />
      <ShockwaveHalo ref={ref} />
    </div>,
  );
  const host = r.root.querySelector<HTMLElement>(".host") as HTMLElement;
  const card = r.root.querySelector<HTMLElement>(".card") as HTMLElement;
  place(host, { x: 0, y: 0, width: 390, height: 844 });
  place(card, { x: 20, y: 760, width: 350, height: 60 });
  const canvases = [...r.root.querySelectorAll("canvas")];
  return { ...r, ref, host, card, canvases };
}

test("the canvases are hidden from sight, from a reader and from the pointer until a sweep", async () => {
  const { canvases } = await mounted();
  expect(canvases).toHaveLength(2);
  for (const c of canvases) {
    expect(c.hidden).toBe(true);
    expect(c.getAttribute("aria-hidden")).toBe("true");
    expect(c.className).toBe("halo-canvas");
  }
  const css = readFileSync(join(import.meta.dirname, "halo.css"), "utf8");
  expect(css).toMatch(/\.halo-canvas \{[^}]*pointer-events: none;/);
});

test("idle, the halo asks for no frame and makes no canvas context", async () => {
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
  const frames = fakeFrames();
  await mounted();
  await settleLazyEngine();
  expect(frames.pending()).toBe(0);
  expect(getContext).not.toHaveBeenCalled();
});

test("a trigger plays with this browser's palette, then nothing is left", async () => {
  saveEffects({ palette: "spark" });
  fake2d();
  const frames = fakeFrames();
  const { ref, host, card, canvases } = await mounted();
  await act(async () => ref.current?.trigger());
  await settleLazyEngine();
  expect(host.dataset.haloPalette).toBe("spark");
  expect(canvases.filter((c) => !c.hidden)).toHaveLength(1);
  expect(host.classList.contains("halo-active")).toBe(true);
  frames.run(0, 1008);
  expect(canvases.every((c) => c.hidden)).toBe(true);
  expect(host.classList.contains("halo-active")).toBe(false);
  expect(card.getAttribute("style") ?? "").toBe("");
  expect(frames.pending()).toBe(0);
});

test("unmounting mid-sweep cancels its frame and clears the glints", async () => {
  fake2d();
  const frames = fakeFrames();
  const { ref, host, card, unmount } = await mounted();
  await act(async () => ref.current?.trigger());
  await settleLazyEngine();
  frames.run(0, 64);
  expect(card.style.getPropertyValue("--halo-glint")).not.toBe("");
  unmount();
  await settleLazyEngine();
  expect(frames.pending()).toBe(0);
  expect(host.classList.contains("halo-active")).toBe(false);
  expect(card.style.getPropertyValue("--halo-glint")).toBe("");
});

test("two triggers before the drawing loads play once", async () => {
  fake2d();
  const frames = fakeFrames();
  const { ref } = await mounted();
  ref.current?.trigger();
  ref.current?.trigger({ x: 195, y: 800 });
  await settleLazyEngine();
  expect(frames.pending()).toBe(1);
});
