// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { Point } from "../../halo/Halo.tsx";
import { place } from "../../halo/fake.ts";
import { button, render } from "../../render.ts";
import { EFFECTS_KEY, readEffects } from "../../settings/effects.ts";
import { press } from "../../testing.ts";
import EffectsPage from "./EffectsPage.tsx";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

async function page(phone = false) {
  const previews: (Point | null)[] = [];
  const backs: number[] = [];
  const r = await render(
    <EffectsPage phone={phone} onBack={() => backs.push(1)} onPreview={(p) => previews.push(p)} />,
  );
  const group = (name: string) => {
    const g = [...r.root.querySelectorAll('[role="radiogroup"]')].find(
      (x) => document.getElementById(x.getAttribute("aria-labelledby") ?? "")?.textContent === name,
    );
    if (g === undefined) throw new Error(`no group ${name}`);
    return [...g.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
  };
  const labelOf = (i: HTMLInputElement) =>
    i.closest("label")?.querySelector(".fx-name")?.textContent;
  const checked = (name: string) => labelOf(group(name).find((i) => i.checked) as HTMLInputElement);
  return { ...r, previews, backs, group, labelOf, checked };
}

test("three settings, each a radio group with this browser's choice checked", async () => {
  const p = await page();
  expect(p.root.querySelector("h1")?.textContent).toBe("特效設定");
  expect(p.group("配色").map(p.labelOf)).toEqual(["極光", "日暈", "霜影", "星芒"]);
  expect(p.group("光環起點").map(p.labelOf)).toEqual(["底部弧形", "麥克風擴散"]);
  expect(p.group("轉寫模式").map(p.labelOf)).toEqual(["SMART 順稿", "逐字 VERBATIM"]);
  expect([p.checked("配色"), p.checked("光環起點"), p.checked("轉寫模式")]).toEqual([
    "極光",
    "底部弧形",
    "SMART 順稿",
  ]);
  // A swatch for each colour, named by data-palette for the stylesheet: no inline colour.
  expect(
    [...p.root.querySelectorAll<HTMLElement>(".fx-swatch")].map((s) => s.dataset.palette),
  ).toEqual(["aurora", "halo", "frost", "spark"]);
  expect(p.root.querySelector("[style]")).toBeNull();
});

test("picking an option stores it under the versioned key and shows it checked", async () => {
  const p = await page();
  await act(async () => (p.group("配色")[2] as HTMLInputElement).click());
  await act(async () => (p.group("光環起點")[1] as HTMLInputElement).click());
  await act(async () => (p.group("轉寫模式")[1] as HTMLInputElement).click());
  expect(readEffects()).toEqual({
    palette: "frost",
    origin: "mic-radial",
    transcription: "VERBATIM",
  });
  expect(JSON.parse(localStorage.getItem(EFFECTS_KEY) ?? "")).toEqual(readEffects());
  expect([p.checked("配色"), p.checked("光環起點"), p.checked("轉寫模式")]).toEqual([
    "霜影",
    "麥克風擴散",
    "逐字 VERBATIM",
  ]);
  // A page opened later reads the same.
  const again = await page();
  expect(again.checked("配色")).toBe("霜影");
});

test("預覽 plays from the bottom, or from the button itself under mic-radial", async () => {
  const p = await page();
  const preview = button(p.root, "預覽");
  place(preview, { x: 700, y: 80, width: 60, height: 34 });
  await press(preview);
  await act(async () => (p.group("光環起點")[1] as HTMLInputElement).click());
  await press(preview);
  expect(p.previews).toEqual([null, { x: 730, y: 97 }]);
});

test("on a phone, a back button; on a desktop, none", async () => {
  const desk = await page(false);
  expect(desk.root.querySelector('[aria-label="返回"]')).toBeNull();
  desk.unmount();
  const phone = await page(true);
  await press(phone.root.querySelector('[aria-label="返回"]') as HTMLButtonElement);
  expect(phone.backs).toEqual([1]);
});
