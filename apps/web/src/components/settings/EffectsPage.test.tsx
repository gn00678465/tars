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

async function page(phone = false, back = phone) {
  const previews: (Point | null)[] = [];
  const backs: number[] = [];
  const r = await render(
    <EffectsPage
      phone={phone}
      {...(back ? { onBack: () => backs.push(1) } : {})}
      onPreview={(p) => previews.push(p)}
    />,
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
  expect(p.group("配色").map(p.labelOf)).toEqual(["極光", "日暈", "霜影", "星芒"]);
  expect(p.group("光環起點").map(p.labelOf)).toEqual(["底部弧形", "麥克風擴散"]);
  expect(p.group("轉寫模式").map(p.labelOf)).toEqual(["SMART 順稿", "逐字 VERBATIM"]);
  expect([p.checked("配色"), p.checked("光環起點"), p.checked("轉寫模式")]).toEqual([
    "極光",
    "底部弧形",
    "SMART 順稿",
  ]);
  expect(
    [...p.root.querySelectorAll<HTMLElement>(".fx-swatch")].map((s) => s.dataset.palette),
  ).toEqual(["aurora", "halo", "frost", "spark"]);
  expect(p.root.querySelector("[style]")).toBeNull();
});

const texts = (els: Iterable<Element>) => [...els].map((e) => e.textContent);

test("設定 splits into 光環特效 then 語音輸入, each a section named by its h2 over its h3 groups", async () => {
  const p = await page();
  expect(texts(p.root.querySelectorAll("h1"))).toEqual(["設定"]);
  expect(texts(p.root.querySelectorAll("h2"))).toEqual(["光環特效", "語音輸入"]);
  expect(texts(p.root.querySelectorAll("h3"))).toEqual(["配色", "光環起點", "轉寫模式"]);
  const domains = [...p.root.querySelectorAll("section")].map((s) => ({
    name: document.getElementById(s.getAttribute("aria-labelledby") ?? "")?.textContent,
    h2: s.querySelector(":scope > h2")?.textContent,
    groups: texts(s.querySelectorAll("h3")),
    radios: s.querySelectorAll('[role="radiogroup"]').length,
  }));
  expect(domains).toEqual([
    { name: "光環特效", h2: "光環特效", groups: ["配色", "光環起點"], radios: 2 },
    { name: "語音輸入", h2: "語音輸入", groups: ["轉寫模式"], radios: 1 },
  ]);
  const preview = button(p.root, "預覽");
  expect(preview.closest("section")?.querySelector("h2")?.textContent).toBe("光環特效");
  expect(p.root.querySelector("header")?.contains(preview)).toBe(false);
});

test("Tab passes 光環特效 before 語音輸入, and each group's radios share one name for the arrow keys", async () => {
  const p = await page();
  const stops = [...p.root.querySelectorAll<HTMLElement>("button, input")]
    .filter((el) => !(el instanceof HTMLInputElement) || el.checked)
    .map((el) => el.closest("section")?.querySelector("h2")?.textContent ?? "header");
  expect(stops).toEqual(["光環特效", "光環特效", "光環特效", "語音輸入"]);
  const names = ["配色", "光環起點", "轉寫模式"].map((g) => new Set(p.group(g).map((i) => i.name)));
  expect(names.map((n) => n.size)).toEqual([1, 1, 1]);
  expect(new Set(names.flatMap((n) => [...n])).size).toBe(3);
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

test("a back button when there is somewhere to go back to, on a phone or a tablet", async () => {
  const desk = await page(false);
  expect(desk.root.querySelector('[aria-label="返回"]')).toBeNull();
  desk.unmount();
  for (const phone of [true, false]) {
    const p = await page(phone, true);
    await press(p.root.querySelector('[aria-label="返回"]') as HTMLButtonElement);
    expect(p.backs).toEqual([1]);
    p.unmount();
  }
});

test("a choice made in another tab shows here, and so does that tab clearing storage", async () => {
  const p = await page();
  const fromElsewhere = async (key: string | null, newValue: string | null) =>
    act(async () => {
      if (key === null) localStorage.clear();
      else localStorage.setItem(key, newValue ?? "");
      window.dispatchEvent(
        new StorageEvent("storage", { key, newValue, storageArea: localStorage }),
      );
    });
  await fromElsewhere(EFFECTS_KEY, JSON.stringify({ palette: "spark" }));
  expect(p.checked("配色")).toBe("星芒");
  await fromElsewhere(null, null);
  expect(p.checked("配色")).toBe("極光");
});
