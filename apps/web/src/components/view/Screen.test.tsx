// @vitest-environment jsdom
import type { WireItem } from "@tars/protocol";
import { readViewInput, resolveView } from "@tars/protocol/ui-view";
import { act } from "react";
import { afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import { render } from "../../render.ts";
import { press } from "../../testing.ts";
import playbook from "../../../../../tars-skills/tars-mode/playbooks/stock-dashboard.md?raw";
import legacyChart from "../institutional-chart.sample.json";
import legacyDashboard from "../stock-dashboard.sample.json";
import { Screen } from "./Screen.tsx";
import {
  institutionalResult,
  institutionalScreen,
  playbookBql,
  stockResult,
  stockScreen,
} from "./screens.sample.ts";

beforeAll(async () => {
  await import("./ScreenSurface.tsx");
}, 60_000);

const mounted: (() => void)[] = [];
afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount();
  document.body.innerHTML = "";
});

type ToolCall = Extract<WireItem, { kind: "tool_call" }>;
const call = (name: string, input: unknown): ToolCall => ({
  seq: 1,
  turn: "turn-00000001",
  kind: "tool_call",
  callId: "call-view-0001",
  name,
  input: JSON.stringify(input),
  truncated: name === "ui_show",
});

/** What the local end sends back through tool.input: the screen with its data filled in. */
function filled(input: unknown, json: unknown): string {
  const read = readViewInput(input, { kind: "accepted" });
  if (!read.ok) throw new Error(read.problem);
  const done = resolveView(read.view, () => ({ ok: true, json }));
  if (!done.ok) throw new Error(done.problem);
  return JSON.stringify(done.view);
}

async function show(name: string, input: unknown, text: string) {
  const r = await render(
    <Screen
      call={call(name, input)}
      input={{ kind: "text", text }}
      step={<p className="tool-step" />}
    />,
  );
  mounted.push(r.unmount);
  return r.root;
}

const until = (f: () => void) => vi.waitFor(f, { timeout: 10_000 });

test("the stock screen: filters, sort, palette and a card's detail all stay in the page", async () => {
  const data = stockResult({ stocks: 24, points: 60, news: 2 }, playbookBql(playbook));
  const screen = stockScreen({ price: "p", quotes: "q", ledger: "l" }, data.picks);
  const root = await show(
    "ui_show",
    screen,
    filled(screen, { ...data.price, ...data.quotes, ...data.ledger }),
  );
  await until(() => expect(root.querySelectorAll(".dash-card").length).toBe(24));
  expect(root.querySelector(".dash-by")?.textContent).toBe("儀表板（由 TARS 產生）");
  expect(root.querySelector(".dash-asof")?.textContent).toBe("資料截至 2026-12-08");
  const cards = () => [...root.querySelectorAll(".dash-card .dash-sym")].map((e) => e.textContent);
  expect(cards()[0]).toBe("2300");

  const us = [...root.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(
    (i) => i.value === "us",
  );
  expect(us?.parentElement?.textContent).toBe("美股（6）");
  await act(async () => us?.click());
  await until(() => expect(root.querySelectorAll(".dash-card").length).toBe(6));
  expect(root.querySelector(".sr-only[aria-live]")?.textContent).toBe("顯示 6 檔，共 24 檔");

  const sort = root.querySelector<HTMLSelectElement>(".dash-sort select");
  if (sort === null) throw new Error("no sort");
  await act(async () => {
    sort.value = "p/id:asc";
    sort.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await until(() => expect(cards()).toEqual(["US11", "US15", "US19", "US23", "US3", "US7"]));

  const palette = root.querySelector<HTMLButtonElement>(".dash-palette");
  expect(palette?.textContent).toBe("配色：台股（紅漲綠跌）");
  await press(palette as Element);
  await until(() => expect(root.querySelector(".dash.palette-intl")).not.toBeNull());

  const head = root.querySelector<HTMLButtonElement>(".dash-card-head");
  expect(head?.getAttribute("aria-expanded")).toBe("false");
  await press(head as Element);
  await until(() => expect(root.querySelector(".dash-detail .dash-facts")).not.toBeNull());
  expect(head?.getAttribute("aria-expanded")).toBe("true");
  expect(root.querySelector(".dash-detail .sr-only > table caption")?.textContent).toBe(
    "US11 Vanguard S&P 500 收盤價（USD）",
  );
  const facts = () =>
    [...root.querySelectorAll(".dash-detail .dash-facts dd")].map((d) => d.textContent);
  expect(facts()[1]).toBe("帳本沒有持股（關注）");
  await press(head as Element);
  await act(async () => {
    sort.value = "default";
    sort.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const all = [...root.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(
    (i) => i.value === "all",
  );
  await act(async () => all?.click());
  await until(() => expect(root.querySelectorAll(".dash-card").length).toBe(24));
  const heads = root.querySelectorAll<HTMLButtonElement>(".dash-card-head");
  await press(heads[0] as Element);
  await press(heads[2] as Element);
  await until(() => expect(facts().length).toBe(4));
  expect(facts()[1]).toBe("10 股，平均成本 NT$ 100（帳本 Assets:Broker:TW）");
  expect(facts()[3]).toBe("30 股，平均成本 NT$ 114.5（帳本 Assets:Broker:TW）");
  const link = root.querySelector<HTMLAnchorElement>(".dash-news a");
  expect(link?.rel).toBe("noopener noreferrer");
  expect(link?.target).toBe("_blank");
  expect(root.querySelector(".dash-news .dash-source")?.textContent).toContain("news.example.com");
  const change = root.querySelector(".dash-card .dash-change");
  expect(change?.textContent).toMatch(/^單日 [+−]\d+\.\d{2}%$|^單日 0\.00%$/);
});

test("a screen that is no stock board: sums, a bar chart and a table, framed as TARS's", async () => {
  const data = institutionalResult();
  const root = await show(
    "ui_show",
    institutionalScreen("f"),
    filled(institutionalScreen("f"), data),
  );
  await until(() => expect(root.querySelector("figure.chart-card")).not.toBeNull());
  expect(root.querySelector(".ui-view-head")?.textContent).toContain("畫面（由 TARS 產生）");
  expect(root.querySelectorAll(".ui-table tbody tr").length).toBe(20);
  expect(root.querySelectorAll(".ui-metric").length).toBe(3);
  expect(root.querySelector("figure.chart-card figcaption")?.textContent).toBe(
    "三大法人買賣超（近 20 個交易日）",
  );
  expect(root.querySelector("figure.chart-card .sr-only > table caption")?.textContent).toBe(
    "三大法人買賣超（近 20 個交易日）（單位：億元）",
  );
  expect(root.querySelector("table.sr-only")).toBeNull();
});

test("a screen the page cannot read is a line, not a blank", async () => {
  const root = await show("ui_show", {}, JSON.stringify({ components: [], dataModel: {} }));
  await until(() => expect(root.querySelector(".ui-form-fallback")).not.toBeNull());
  expect(root.querySelector(".tool-step")).not.toBeNull();
});

test("calls from before: chart_show and dashboard_show show their data as tables", async () => {
  const chart = await show("chart_show", legacyChart, JSON.stringify(legacyChart));
  await until(() => expect(chart.querySelector("section.ui-legacy table")).not.toBeNull());
  expect(chart.textContent).toContain("三大法人買賣超");
  expect(chart.querySelectorAll("tbody tr").length).toBe(legacyChart.labels.length);
  const dash = await show("dashboard_show", legacyDashboard, JSON.stringify(legacyDashboard));
  await until(() => expect(dash.querySelector("section.ui-legacy table")).not.toBeNull());
  expect(dash.querySelectorAll("tbody tr").length).toBe(legacyDashboard.stocks.length);
  expect(dash.textContent).toContain("台積電");
});
