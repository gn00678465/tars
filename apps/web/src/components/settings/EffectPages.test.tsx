// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { Point } from "../../halo/Halo.tsx";
import { place } from "../../halo/fake.ts";
import { button, render } from "../../render.ts";
import { EFFECTS_KEY, readEffects } from "../../settings/effects.ts";
import { press } from "../../testing.ts";
import { ThemePage, VoicePage } from "./EffectPages.tsx";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

async function page(phone = false) {
  const previews: (Point | null)[] = [];
  const backs: string[] = [];
  const r = await render(
    <>
      <ThemePage
        shell={{ phone }}
        onBack={() => backs.push("theme")}
        onPreview={(p) => previews.push(p)}
      />
      <VoicePage shell={{ phone }} onBack={() => backs.push("voice")} />
    </>,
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

test("主題設定 holds only the halo, 語音輸入 only the transcription mode", async () => {
  const p = await page();
  const [theme, voice] = [...p.root.querySelectorAll("main")] as [HTMLElement, HTMLElement];
  expect([theme, voice].map((m) => m.querySelector("h1")?.textContent)).toEqual([
    "主題設定",
    "語音輸入",
  ]);
  expect(texts(theme.querySelectorAll("h2, h3"))).toEqual(["光環特效", "配色", "光環起點"]);
  expect(texts(voice.querySelectorAll("h2, h3"))).toEqual(["轉寫模式"]);
  expect(theme.querySelector("header")?.contains(button(theme, "預覽"))).toBe(false);
  expect(theme.textContent).toContain("光環特效只存在這個瀏覽器，換裝置要重新設定");
  expect(voice.textContent).toContain("只存在這個瀏覽器，換裝置要重新設定");
});

test("each group's radios share one name for the arrow keys", async () => {
  const p = await page();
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

test("the line under the choices says the combination, and how often it was played", async () => {
  const p = await page();
  const line = () => p.root.querySelector(".fx-now")?.textContent;
  expect(line()).toBe("待命 · 目前組合：極光 Aurora · 底部弧形尚未觸發預覽");
  await act(async () => (p.group("配色")[3] as HTMLInputElement).click());
  await press(button(p.root, "預覽"));
  expect(line()).toBe("已預覽 · 目前組合：星芒 Spark · 底部弧形已觸發 1 次");
});

test("← 設定 goes back, on a phone and on a desktop", async () => {
  for (const phone of [true, false]) {
    const p = await page(phone);
    for (const b of p.root.querySelectorAll('[aria-label="回到設定"]')) await press(b);
    expect(p.backs).toEqual(["theme", "voice"]);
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
