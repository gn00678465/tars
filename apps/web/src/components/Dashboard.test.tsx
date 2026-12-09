// @vitest-environment jsdom
import { splitParts, type ServerMessage, type WireItem } from "@tars/protocol";
import { DASHBOARD_TOOL } from "@tars/protocol/dashboard";
import { act } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { App } from "../App.tsx";
import { render } from "../render.ts";
import { initial, type State } from "../state.ts";
import { inScroller, press, server, socketHarness } from "../testing.ts";
import { DASHBOARD_SHOW } from "./Dashboard.tsx";
import { readCall, viewOf } from "./DashboardCard.tsx";
import { buildDashboard, dataModelOf } from "./dashboard/DashboardSurface.tsx";
import { bigDashboard } from "./stock-dashboard.big.ts";
import sample from "./stock-dashboard.sample.json";
import { Thread as Rows } from "./Thread.tsx";

const Thread = (props: Parameters<typeof Rows>[0]) => inScroller(<Rows {...props} />);

const vega = vi.hoisted(() => ({ draws: 0 }));
vi.mock("./dashboard/vega.ts", async (load) => {
  const real = await load<typeof import("./dashboard/vega.ts")>();
  return {
    ...real,
    draw: (...args: Parameters<typeof real.draw>) => {
      vega.draws++;
      return real.draw(...args);
    },
  };
});

const NOW = new Date("2026-12-09T12:00:00+08:00");
const TODAY = "2026-12-09";

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: NOW }));
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

const T = "turn-00000001";
const CALL = "call-dash-0001";

function items(over: { input?: string; truncated?: boolean; status?: string | null }): WireItem[] {
  const list: WireItem[] = [
    {
      seq: 1,
      turn: T,
      kind: "tool_call",
      callId: CALL,
      name: DASHBOARD_SHOW,
      input: over.input ?? JSON.stringify(sample),
      truncated: over.truncated ?? false,
    },
  ];
  if (over.status !== null)
    list.push({
      seq: 2,
      turn: T,
      kind: "tool_result",
      callId: CALL,
      status: over.status ?? "done",
      text: "已在網頁顯示儀表板。",
      truncated: false,
    });
  return list;
}

const state = (list: WireItem[]) =>
  ({ ...initial, connection: "open", conv: "conv-1", items: list }) satisfies State;

async function until<T>(get: () => T | null | undefined, ms = 5_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v !== null && v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out");
    await act(async () => new Promise((r) => setTimeout(r, 10)));
  }
}

async function draw(list: WireItem[] = items({})) {
  const { root } = await render(<Thread state={state(list)} />);
  await until(() => root.querySelector(".dash-grid"));
  return root;
}

const cards = (root: HTMLElement) =>
  [...root.querySelectorAll(".dash-card .dash-sym")].map((e) => e.textContent);
const radio = (root: HTMLElement, text: string) =>
  [...root.querySelectorAll<HTMLLabelElement>(".dash-controls label")]
    .find((l) => l.textContent?.startsWith(text))
    ?.querySelector("input") ?? null;

test("the page names the tool as the protocol does", () => {
  expect(DASHBOARD_SHOW).toBe(DASHBOARD_TOOL);
});

test("eleven cards in the input's order, under a frame the model cannot draw", async () => {
  const root = await draw();
  expect(root.querySelector(".dash-by")?.textContent).toBe("儀表板（由 TARS 產生）");
  expect(root.querySelector(".dash-title")?.textContent).toBe(sample.title);
  expect(cards(root)).toEqual(sample.stocks.map((s) => s.symbol));
  expect(root.querySelector(".dash-asof")?.textContent).toBe("資料截至 2026-12-08");
});

test("the summary: biggest movers of the month with signs, then events from today on", async () => {
  const root = await draw();
  const view = viewOf(readCall(JSON.stringify(sample)) ?? (undefined as never), TODAY);
  const month = view.stocks.filter((s) => s.change1m !== null);
  const best = month.toSorted((a, b) => (b.change1m ?? 0) - (a.change1m ?? 0))[0];
  const movers = root.querySelectorAll(".dash-movers ol")[0]?.querySelectorAll("li") ?? [];
  expect(movers[0]?.textContent).toContain(best?.symbol);
  expect(movers[0]?.querySelector(".dash-change")?.textContent).toMatch(/^\+\d+\.\d\d%$/);
  expect(movers[0]?.querySelector(".dash-change")?.className).toContain("up");
  const events = [...root.querySelectorAll(".dash-summary .dash-events li")].map(
    (li) => li.querySelector("time")?.textContent,
  );
  expect(events).toEqual([
    "2026-12-10",
    "2026-12-11",
    "2026-12-17",
    "2026-12-22",
    "2026-12-22",
    "2027-01-29",
  ]);
  const day = [...root.querySelectorAll<HTMLButtonElement>(".dash-summary button")].find(
    (b) => b.textContent === "單日",
  );
  await press(day as HTMLButtonElement);
  expect(day?.getAttribute("aria-pressed")).toBe("true");
});

test("filters by market and kind with counts, keyboard radios; sorts by change or symbol", async () => {
  const root = await draw();
  expect(radio(root, "美股")?.parentElement?.textContent).toBe("美股（4）");
  expect(radio(root, "台股")?.parentElement?.textContent).toBe("台股（7）");
  await press(radio(root, "美股") as HTMLInputElement);
  expect(cards(root)).toEqual(["NVDA", "AAPL", "QQQ", "LLY"]);
  expect(root.querySelector("[aria-live]")?.textContent).toBe("顯示 4 檔，共 11 檔");
  await press(radio(root, "ETF") as HTMLInputElement);
  expect(cards(root)).toEqual(["QQQ"]);
  await press(radio(root, "全部") as HTMLInputElement);
  await press(
    [...root.querySelectorAll<HTMLInputElement>(".dash-controls input")].find(
      (i) => i.value === "all" && i.checked === false,
    ) as HTMLInputElement,
  );
  expect(cards(root).length).toBe(11);
  const select = root.querySelector<HTMLSelectElement>(".dash-sort select") as HTMLSelectElement;
  await act(async () => {
    select.value = "symbol";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(cards(root)).toEqual(sample.stocks.map((s) => s.symbol).toSorted());
  await act(async () => {
    select.value = "1m-desc";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const order = cards(root);
  expect(order.slice(-2).toSorted()).toEqual(["6669", "LLY"]);
  const view = viewOf(readCall(JSON.stringify(sample)) ?? (undefined as never), TODAY);
  const m = (sym: string | null) => view.stocks.find((s) => s.symbol === sym)?.change1m ?? 0;
  for (let i = 1; i < 9; i++)
    expect(m(order[i - 1] ?? null)).toBeGreaterThanOrEqual(m(order[i] ?? null));
});

test("changes carry + or −; a short history says so instead of a number", async () => {
  const root = await draw();
  const card = (sym: string) =>
    [...root.querySelectorAll(".dash-card")].find(
      (c) => c.querySelector(".dash-sym")?.textContent === sym,
    );
  for (const sym of ["6669", "LLY"])
    expect(card(sym)?.querySelectorAll(".dash-change")[1]?.textContent).toBe("近 1 月 資料不足");
  for (const c of root.querySelectorAll(".dash-card .dash-change:not(.flat, .none)"))
    expect(c.textContent).toMatch(/ [+−]\d+\.\d\d%$/);
  expect(card("6669")?.querySelector(".dash-meta")?.textContent).toBe(
    "收盤 2026-12-08，4 個交易日",
  );
});

test("the palette switch swaps rise and fall colours, Taiwan's first", async () => {
  const root = await draw();
  const dash = root.querySelector(".dash") as HTMLElement;
  const button = root.querySelector<HTMLButtonElement>(".dash-palette") as HTMLButtonElement;
  expect(dash.classList.contains("palette-tw")).toBe(true);
  expect(button.textContent).toBe("配色：台股（紅漲綠跌）");
  await press(button);
  expect(dash.classList.contains("palette-intl")).toBe(true);
  expect(button.getAttribute("aria-pressed")).toBe("true");
  expect(button.textContent).toBe("配色：國際（綠漲紅跌）");
});

test("a card opens to its detail: 52 weeks, the holding, every close as a table", async () => {
  const root = await draw();
  const head = root.querySelector<HTMLButtonElement>(".dash-card-head") as HTMLButtonElement;
  expect(head.getAttribute("aria-expanded")).toBe("false");
  await press(head);
  expect(head.getAttribute("aria-expanded")).toBe("true");
  const detail = root.querySelector(".dash-detail") as HTMLElement;
  expect(detail.textContent).toContain("52 週區間1415 – 2705");
  expect(detail.textContent).toContain("40 股，平均成本 NT$ 663.75（帳本 Assets:Broker:TW）");
  const rows = detail.querySelectorAll("table tbody tr");
  expect(rows.length).toBe(sample.stocks[0]?.closes.length);
  const range = detail.querySelector(".dash-range") as SVGElement;
  expect(range.getAttribute("role")).toBe("img");
  expect(range.getAttribute("aria-label")).toMatch(/^現價 \d+ 位於 52 週區間的 \d+%$/);
  expect(detail.querySelector("meter")).toBeNull();
  await press(head);
  expect(root.querySelector(".dash-detail")).toBeNull();
});

test("a dashboard opened on a later day lists only events from that day on", async () => {
  vi.setSystemTime(new Date("2026-12-15T04:00:00Z"));
  const root = await draw();
  const times = (el: Element | null | undefined) =>
    [...(el?.querySelectorAll(".dash-events li time") ?? [])].map((t) => t.textContent);
  expect(times(root.querySelector(".dash-summary"))).toEqual([
    "2026-12-17",
    "2026-12-22",
    "2026-12-22",
    "2027-01-29",
    "2027-02-25",
  ]);
  const card = [...root.querySelectorAll(".dash-card")].find(
    (c) => c.querySelector(".dash-sym")?.textContent === "2330",
  ) as HTMLElement;
  expect(card.textContent).not.toContain("近期");
  await press(card.querySelector(".dash-card-head") as HTMLButtonElement);
  expect(
    [...card.querySelectorAll(".dash-detail .dash-events li")].map((li) => li.textContent),
  ).toEqual(["2026-12-10財報公布 11 月營收已過", "2026-12-11除息除息 7.0 元已過"]);
});

test("today is Taipei's date, not the browser zone's", async () => {
  vi.setSystemTime(new Date("2026-12-11T01:00:00+08:00"));
  const root = await draw();
  const first = root.querySelector(".dash-summary .dash-events li time");
  expect(first?.textContent).toBe("2026-12-11");
});

test("a card's next event is the first one from today, not the first one given", async () => {
  const root = await draw();
  const meta = (sym: string) =>
    [
      ...([...root.querySelectorAll(".dash-card")]
        .find((c) => c.querySelector(".dash-sym")?.textContent === sym)
        ?.querySelectorAll(".dash-meta") ?? []),
    ].map((p) => p.textContent);
  expect(meta("2317").some((t) => t?.startsWith("近期"))).toBe(false);
  expect(meta("2330")).toContain("近期：2026-12-10 財報 公布 11 月營收");
});

async function aNewDayKeepsTheOwnersView(start: string, nextDay: () => Promise<void>) {
  vi.setSystemTime(new Date(start));
  vega.draws = 0;
  const root = await draw();
  const summary = () =>
    [...root.querySelectorAll(".dash-summary .dash-events li time")].map((t) => t.textContent);
  const card = () =>
    [...root.querySelectorAll(".dash-card")].find(
      (c) => c.querySelector(".dash-sym")?.textContent === "2330",
    ) as HTMLElement;
  const head = () => card().querySelector(".dash-card-head") as HTMLButtonElement;
  const taiwan = sample.stocks.filter((s) => s.market === "TW").map((s) => s.symbol);
  await press(radio(root, "台股") as HTMLInputElement);
  await press(root.querySelector(".dash-palette") as HTMLButtonElement);
  await press(head());
  expect(summary()[0]).toBe("2026-12-10");
  await until(() => vega.draws >= root.querySelectorAll(".dash-vega").length || null, 50_000);
  const drawn = vega.draws;

  await nextDay();
  await act(async () => new Promise((r) => setTimeout(r, 100)));
  expect(vega.draws).toBe(drawn);
  expect(summary()[0]).toBe("2026-12-11");
  expect(
    [...card().querySelectorAll(".dash-detail .dash-events li")].map((li) => li.textContent),
  ).toEqual(["2026-12-10財報公布 11 月營收已過", "2026-12-11除息除息 7.0 元"]);
  expect(cards(root)).toEqual(taiwan);
  expect(radio(root, "台股")?.checked).toBe(true);
  expect(root.querySelector(".dash")?.classList.contains("palette-intl")).toBe(true);
  expect(head().getAttribute("aria-expanded")).toBe("true");
}

test(
  "past Taipei midnight on an open page, yesterday's events leave the upcoming list",
  { timeout: 60_000 },
  async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    await aNewDayKeepsTheOwnersView("2026-12-10T23:59:30+08:00", async () => {
      await act(async () => void vi.advanceTimersByTime(60_000));
    });
  },
);

test(
  "a tab shown again on a later day lists events from that day on",
  { timeout: 60_000 },
  async () => {
    await aNewDayKeepsTheOwnersView("2026-12-10T12:00:00+08:00", async () => {
      vi.setSystemTime(new Date("2026-12-11T08:00:00+08:00"));
      await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    });
  },
);

test("held without a share count says so; a flat change is in neither rank", async () => {
  const input = structuredClone(sample);
  const [first, second] = input.stocks as unknown as [
    Record<string, unknown>,
    Record<string, unknown>,
  ];
  delete first.holding;
  const closes = second.closes as number[];
  closes[closes.length - 1] = (closes.at(-2) as number) * 1.00004;
  const root = await draw(items({ input: JSON.stringify(input) }));
  await press(root.querySelector<HTMLButtonElement>(".dash-card-head") as HTMLButtonElement);
  expect(root.querySelector(".dash-detail")?.textContent).toContain("持股紀錄持有，股數資料不足");
  const day = [...root.querySelectorAll<HTMLButtonElement>(".dash-summary button")].find(
    (b) => b.textContent === "單日",
  );
  await press(day as HTMLButtonElement);
  const ranked = [...root.querySelectorAll(".dash-movers li .dash-sym")].map((e) => e.textContent);
  expect(ranked).not.toContain(second.symbol);
  const flat = [...root.querySelectorAll(".dash-card")]
    .find((c) => c.querySelector(".dash-sym")?.textContent === second.symbol)
    ?.querySelector(".dash-change") as HTMLElement;
  expect(flat.className).toBe("dash-change flat");
  expect(flat.textContent).toBe("單日 0.00%");
});

test("a long name in the ranks is cut by the page, its whole name kept for hover and readers", async () => {
  const root = await draw();
  const name = root.querySelector(".dash-movers .dash-mover-name") as HTMLElement;
  expect(name.title).toBe(name.textContent);
  expect(name.nextElementSibling?.className).toMatch(/^dash-change /);
});

test("news opens its https source in a new tab without the opener, its host beside it", async () => {
  const root = await draw();
  const links = [...root.querySelectorAll<HTMLAnchorElement>("a")];
  expect(links.length).toBeGreaterThan(0);
  for (const a of links) {
    expect(a.closest(".dash-news")).not.toBeNull();
    expect(a.protocol).toBe("https:");
    expect(a.target).toBe("_blank");
    expect(a.rel).toBe("noopener noreferrer");
    expect(a.parentElement?.querySelector(".dash-source")?.textContent).toContain(a.hostname);
  }
});

test(
  "charts are Vega SVG from the page's templates, labelled for a screen reader",
  { timeout: 60_000 },
  async () => {
    const root = await draw();
    const svg = await until(
      () =>
        root.querySelector(".dash-spark svg") ??
        (root.querySelector(".dash-spark .dash-none")
          ? (() => {
              throw new Error("vega failed");
            })()
          : null),
      50_000,
    );
    const img = svg.closest('[role="img"]');
    expect(img?.getAttribute("aria-label") ?? "").toContain(
      "2330 台積電 收盤價，2026-11-05 至 2026-12-08",
    );
    expect(svg.querySelector("[aria-label]")).toBeNull();
    const model = dataModelOf(
      viewOf(readCall(JSON.stringify(sample)) ?? (undefined as never), TODAY),
    );
    for (const s of model.stocks) {
      const text = JSON.stringify([s.spark, s.detail]);
      for (const key of ['"url"', '"usermeta"', '"transform"', '"signals"', '"expr"', '"href"'])
        expect(text).not.toContain(key);
    }
    expect(root.querySelector("style")).toBeNull();
  },
);

test("drawn only once the local end reports it shown", async () => {
  for (const status of [null, "failed"]) {
    const { root } = await render(<Thread state={state(items({ status }))} />);
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(root.querySelector(".dash")).toBeNull();
    expect(root.querySelector(".ui-form-fallback")).toBeNull();
    document.body.innerHTML = "";
  }
});

test(
  "a shown dashboard cut short is read whole first; one the local end cannot give, or not allowed, is a line instead",
  { timeout: 30_000 },
  async () => {
    const cut = items({ truncated: true });
    const loading = (await render(<Thread state={state(cut)} />)).root;
    const wait = await until(() => loading.querySelector(".ui-form-fallback"));
    expect(wait.textContent).toBe("儀表板資料較大，正在向本機端讀取完整內容…");
    document.body.innerHTML = "";
    const none = {
      ...state(cut),
      drawn: { byCall: { [CALL]: { kind: "missing" } }, pending: {} },
    } satisfies State;
    const gone = (await render(<Thread state={none} />)).root;
    const line = await until(() => gone.querySelector(".ui-form-fallback"));
    expect(line.textContent).toBe("儀表板內容不完整或格式不對，無法顯示。");
    document.body.innerHTML = "";
    for (const over of [
      { input: "{not json" },
      { input: JSON.stringify({ ...sample, spec: { mark: "line" } }) },
      {
        input: JSON.stringify({
          ...sample,
          stocks: [
            {
              ...sample.stocks[0],
              news: [{ ...sample.stocks[0]?.news[0], url: "javascript:alert(1)" }],
            },
          ],
        }),
      },
    ]) {
      const { root } = await render(<Thread state={state(items(over))} />);
      const line = await until(() => root.querySelector(".ui-form-fallback"));
      expect(line.textContent).toBe("儀表板內容不完整或格式不對，無法顯示。");
      expect(root.querySelector(".dash")).toBeNull();
      document.body.innerHTML = "";
    }
  },
);

test("the A2UI surface validates strictly", () => {
  const view = viewOf(readCall(JSON.stringify(sample)) ?? (undefined as never), TODAY);
  const built = buildDashboard(CALL, view);
  expect(built.ok ? "ok" : built.problem).toBe("ok");
});

async function reopen(status: string | null) {
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  const receive = (m: ServerMessage) => act(async () => h.last().receive(m));
  const conv = "0a1b2c3d-0000-4000-8000-00000000000b";
  await receive(server("relay.status", { online: true, localSince: 1 }));
  await receive(
    server("conv.list.result", {
      convs: [{ id: conv, title: "股票", provider: "anthropic", model: "m", updatedAt: 1 }],
    }),
  );
  await act(async () => r.root.querySelector<HTMLButtonElement>(".side-bar .conv")?.click());
  await receive(
    server(
      "conv.snapshot",
      {
        epoch: "epoch-1",
        more: true,
        items: [
          ...items({ status }),
          {
            seq: 3,
            turn: T,
            kind: "assistant",
            text: "畫好了。",
            truncated: false,
            state: "complete",
          },
        ],
      },
      { conv },
    ),
  );
  return r;
}

test("a reloaded page draws it from the snapshot; a call there without its result is not drawn", async () => {
  const shown = await reopen("done");
  await until(() => shown.root.querySelector(".dash-grid"));
  expect(shown.root.querySelector(".dash-title")?.textContent).toBe(sample.title);
  shown.unmount();
  document.body.innerHTML = "";
  const pending = await reopen(null);
  await act(async () => new Promise((r) => setTimeout(r, 50)));
  expect(pending.root.querySelector(".dash")).toBeNull();
  pending.unmount();
});

test(
  "fifty stocks with a year of closes, its item cut: the page reads the whole input in parts and draws every card, after a drop halfway and after a reload too",
  { timeout: 60_000 },
  async () => {
    const json = JSON.stringify(bigDashboard({ stocks: 50, points: 260, news: 2 }));
    const parts = splitParts(json);
    expect(parts.length).toBeGreaterThan(1);
    const open = async () => {
      const h = socketHarness();
      const r = await render(<App socket={h.socket} now={h.now} />);
      await act(async () => h.last().ready());
      const receive = (m: ServerMessage) => act(async () => h.last().receive(m));
      const conv = "0a1b2c3d-0000-4000-8000-00000000000c";
      await receive(server("relay.status", { online: true, localSince: 1 }));
      await receive(
        server("conv.list.result", {
          convs: [{ id: conv, title: "股票", provider: "anthropic", model: "m", updatedAt: 1 }],
        }),
      );
      await act(async () => r.root.querySelector<HTMLButtonElement>(".side-bar .conv")?.click());
      await receive(
        server(
          "conv.snapshot",
          {
            epoch: "epoch-1",
            more: false,
            items: items({ input: json.slice(0, 16_000), truncated: true }),
          },
          { conv },
        ),
      );
      const asked = () =>
        h
          .last()
          .messages()
          .findLast((m) => m.kind === "tool.input");
      const answer = async (from: number) => {
        const re = asked()?.id ?? "";
        await receive(
          server(
            "tool.input.result",
            { callId: CALL, input: { kind: "parts", parts: parts.length } },
            { conv, re },
          ),
        );
        for (const [index, text] of parts.entries())
          if (index >= from) await receive(server("text.part", { index, text }, { re }));
      };
      return { h, r, conv, asked, answer, receive };
    };
    const cards = (root: HTMLElement) => root.querySelectorAll(".dash-card").length;

    const a = await open();
    expect(a.asked()?.p).toEqual({ callId: CALL });
    expect(a.asked()?.conv).toBe(a.conv);
    expect(a.r.root.textContent).toContain("正在向本機端讀取完整內容");
    // Half of it, then the connection drops: what came is not drawn, and it is asked again.
    const re = a.asked()?.id ?? "";
    await a.receive(
      server(
        "tool.input.result",
        { callId: CALL, input: { kind: "parts", parts: parts.length } },
        { conv: a.conv, re },
      ),
    );
    await a.receive(server("text.part", { index: 0, text: parts[0] as string }, { re }));
    await act(async () => {
      a.h.last().end(1006);
      await a.h.advance(10_000);
    });
    await act(async () => a.h.last().ready());
    await a.receive(server("relay.status", { online: true, localSince: 2 }));
    expect(
      a.h
        .last()
        .messages()
        .filter((m) => m.kind === "tool.input"),
    ).toHaveLength(1);
    expect(a.r.root.querySelector(".dash")).toBeNull();
    await a.answer(0);
    await until(() => (cards(a.r.root) === 50 ? true : undefined), 20_000);
    a.r.unmount();
    document.body.innerHTML = "";

    // A reload starts from the snapshot's cut item and reads it whole again.
    const b = await open();
    await b.answer(0);
    await until(() => (cards(b.r.root) === 50 ? true : undefined), 20_000);
    b.r.unmount();
  },
);

test("a part out of order drops what came and asks again; the local end having none is a line", async () => {
  const json = JSON.stringify(sample);
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  const receive = (m: ServerMessage) => act(async () => h.last().receive(m));
  const conv = "0a1b2c3d-0000-4000-8000-00000000000d";
  await receive(server("relay.status", { online: true, localSince: 1 }));
  await receive(
    server("conv.list.result", {
      convs: [{ id: conv, title: "股票", provider: "anthropic", model: "m", updatedAt: 1 }],
    }),
  );
  await act(async () => r.root.querySelector<HTMLButtonElement>(".side-bar .conv")?.click());
  await receive(
    server(
      "conv.snapshot",
      {
        epoch: "epoch-1",
        more: false,
        items: items({ input: json.slice(0, 100), truncated: true }),
      },
      { conv },
    ),
  );
  const asks = () =>
    h
      .last()
      .messages()
      .filter((m) => m.kind === "tool.input");
  const re = asks()[0]?.id ?? "";
  await receive(
    server("tool.input.result", { callId: CALL, input: { kind: "parts", parts: 2 } }, { conv, re }),
  );
  await receive(server("text.part", { index: 1, text: json }, { re }));
  expect(asks()).toHaveLength(2);
  const again = asks()[1]?.id ?? "";
  await receive(
    server("tool.input.result", { callId: CALL, input: { kind: "missing" } }, { conv, re: again }),
  );
  const line = await until(() => r.root.querySelector(".ui-form-fallback"));
  expect(line.textContent).toBe("儀表板內容不完整或格式不對，無法顯示。");
  expect(asks()).toHaveLength(2);
  r.unmount();
});
