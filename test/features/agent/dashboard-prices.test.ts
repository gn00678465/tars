// dashboard_show reads each stock's closes from an earlier data tool's whole result: the model
// names the call and the stock, and never copies the numbers.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  bigDashboard,
  bigDashboardRefs,
  bigPriceResult,
} from "../../../apps/web/src/components/stock-dashboard.big.ts";
import { estimateTokens, utf8Bytes } from "../../../src/features/agent/bytes.ts";
import {
  dashboardShow,
  dashboardSources,
  WHOLE_RESULT_BYTES,
} from "../../../src/features/agent/dashboard.ts";
import { PI_SCHEMA_VERSION, VERIFIED_PI_VERSION } from "../../../src/features/agent/pi-version.ts";
import * as store from "../../../src/features/agent/store.ts";
import { toolText } from "../../../src/features/agent/tars-tool.ts";
import type { Item } from "../../../src/features/agent/types.ts";
import type { SandboxResult } from "../../../src/core/spawn.ts";
import { outputTokens, tarsCall, text, toolUse } from "../../fakes/anthropic.ts";
import { addScript, ended, piHarness, toolResults, type PiHarness } from "./pi-fixture.ts";

const DEFAULT_MAX_OUTPUT_TOKENS = 16_000;
const BIG = { stocks: 50, points: 260, news: 2 };
const priceText = JSON.stringify(bigPriceResult(BIG));
const ran = (stdout: string): SandboxResult =>
  ({ exit: 0, stdout, stderr: "", truncated: false }) as SandboxResult;

let seq = 0;
const call = (name: string, id: string, input: unknown = {}): Item => ({
  seq: ++seq,
  turnId: "t1",
  step: 1,
  kind: "tool_call",
  body: { callId: `9:${id}`, providerCallId: id, name, input },
});
const result = (id: string, body: string, status: "done" | "failed" = "done"): Item => ({
  seq: ++seq,
  turnId: "t1",
  step: 1,
  kind: "tool_result",
  body: { callId: `9:${id}`, status, text: body, truncated: false },
});
const runCall = (id: string) =>
  call("tars", id, { argv: ["script", "run", "finmind-market", "--", "query"] });
const news = (d: ReturnType<typeof bigDashboard>) =>
  JSON.stringify(d.stocks.flatMap((s) => s.news.map((n) => n.url)));

/** A conversation where `p1` ran the price query and `n1` fetched the news. */
function conversation(whole: Record<string, string>, more: Item[] = []) {
  const d = bigDashboard(BIG);
  const items = [
    runCall("p1"),
    result("p1", "（給模型的版本已截斷）"),
    call("mcp_call", "n1"),
    result("n1", news(d)),
    ...more,
  ];
  return dashboardSources(items, (callId) => whole[callId]);
}

describe("dashboard_show: prices read from a tool result", () => {
  test("fifty stocks with a year each: every close comes from the run's whole stdout", () => {
    const sources = conversation({ "9:p1": toolText(ran(priceText), false).text });
    const out = dashboardShow(bigDashboardRefs(BIG, "p1"), "remote", sources);
    expect(out.status).toBe("done");
    const want = bigDashboard(BIG).stocks;
    expect(out.drawn?.stocks.map((s) => [s.symbol, s.dates, s.closes])).toEqual(
      want.map((s) => [s.symbol, s.dates, s.closes]),
    );
    expect(out.drawn?.stocks.every((s) => s.closes.length === 260)).toBe(true);
  });

  test("the call stays far under max_output_tokens; copying the closes would not", () => {
    const refs = bigDashboardRefs(BIG, "toolu_01ABCDEFGHIJKLMNOPQRSTUV");
    const block = (input: unknown) => [{ type: "tool_use" as const, id: "x", name: "d", input }];
    const tokens = outputTokens(block(refs));
    expect(tokens).toBe(estimateTokens(utf8Bytes(JSON.stringify(refs))));
    expect(tokens).toBeLessThan(DEFAULT_MAX_OUTPUT_TOKENS);
    expect(outputTokens(block(bigDashboard(BIG)))).toBeGreaterThan(DEFAULT_MAX_OUTPUT_TOKENS * 8);
    console.log(
      `dashboard_show 50x260x2: ${tokens} tokens with prices references, ${outputTokens(block(bigDashboard(BIG)))} with the closes copied`,
    );
  });

  test("ex-dividend rows join the model's events while there is room, the latest first", () => {
    const priced = bigPriceResult({ stocks: 1, points: 30 });
    const stock = priced.stocks[0] as (typeof priced.stocks)[number];
    const rows = [
      { date: "2026-09-16", kind: "息", dividend: 7.000001 },
      { date: "2026-11-20", kind: "權息", dividend: 1.5 },
      { date: "2026-10-01", kind: "除息" },
      { date: "2026-06-12", kind: "權" },
    ];
    const sources = conversation({
      "9:p1": toolText(ran(JSON.stringify({ stocks: [{ ...stock, events: rows }] })), false).text,
    });
    const d = bigDashboardRefs({ stocks: 1, points: 30, news: 0 }, "p1");
    const out = dashboardShow(d, "remote", sources);
    expect(out.status).toBe("done");
    expect(out.drawn?.stocks[0]?.events).toEqual([
      { kind: "earnings", date: "2026-12-10", label: "公布營收" },
      { kind: "dividend", date: "2026-11-20", label: "除權息 1.5" },
      { kind: "dividend", date: "2026-10-01", label: "除息" },
      { kind: "dividend", date: "2026-09-16", label: "除息 7.000001" },
    ]);
  });

  test("an MCP result is read too", () => {
    const one = bigPriceResult({ stocks: 1, points: 30 });
    const d = bigDashboardRefs({ stocks: 1, points: 30, news: 0 }, "m1");
    const items = [call("mcp_call", "m1"), result("m1", "（截斷）")];
    const viaMcp = dashboardSources(items, () => JSON.stringify(one));
    expect(dashboardShow(d, "remote", viaMcp).status).toBe("done");
  });

  const refused = (sources: ReturnType<typeof conversation>, input: unknown) => {
    const out = dashboardShow(input, "remote", sources);
    expect(out.status).toBe("failed");
    expect(out.drawn).toBeUndefined();
    return out.text;
  };
  const one = (from: string, id = "2300") => ({
    title: "t",
    stocks: [
      {
        symbol: "2300",
        name: "股票0",
        market: "TW",
        kind: "stock",
        relation: "watched",
        prices: { from, id },
        news: [],
        events: [],
      },
    ],
  });
  const whole = { "9:p1": toolText(ran(priceText), false).text };

  test("each reference that cannot be read says why, so the model can fix it", () => {
    const sources = conversation(whole, [
      call("chart_show", "c1"),
      result("c1", "已在網頁顯示圖表。"),
      runCall("x1"),
      result("x1", "exit 1", "failed"),
      runCall("old"),
      result("old", priceText),
      runCall("cut"),
      result("cut", "…"),
      runCall("bad"),
      result("bad", "…"),
    ]);
    expect(refused(sources, one("nope"))).toContain(
      "stocks.0.prices.from：找不到工具呼叫 nope，from 要填這個對話裡 tars script run、file_read 或 mcp_call 的工具呼叫 id",
    );
    expect(refused(sources, one("c1"))).toContain("c1 是 chart_show，不是取資料的工具");
    expect(refused(sources, one("x1"))).toContain("x1 沒有成功的結果");
    expect(refused(sources, one("old"))).toContain(
      `old 的完整結果沒有存下（超過 ${WHOLE_RESULT_BYTES} 位元組，或是更新 tars 以前的結果）。太大就改用腳本查詢縮小範圍`,
    );
    expect(refused(sources, one("p1", "9999"))).toContain(
      "stocks.0.prices.id：p1 的結果裡沒有代號 9999（有 2300、2301、",
    );
    expect(
      refused(sources, { ...one("p1"), stocks: [{ ...one("p1").stocks[0], prices: "p1" }] }),
    ).toContain('stocks.0.prices：要寫成 { "from": "<工具呼叫 id>", "id": "<結果裡的代號>" }');
    const both = { ...one("p1").stocks[0], dates: ["2026-12-08"], closes: [1] };
    expect(refused(sources, { ...one("p1"), stocks: [both] })).toContain(
      "stocks.0：prices 與 dates、closes 只能擇一",
    );
    const { prices: _p, ...neither } = one("p1").stocks[0] as Record<string, unknown>;
    expect(refused(sources, { ...one("p1"), stocks: [neither] })).toContain(
      "stocks.0：要給 prices（引用工具結果），或 dates 與 closes",
    );
  });

  test("a result cut at the capture limit, or of another shape, is refused", () => {
    const cut = toolText(ran(priceText.slice(0, 5000)), false).text;
    const shape = toolText(ran(JSON.stringify({ rows: [] })), false).text;
    const noCloses = toolText(
      ran(JSON.stringify({ stocks: [{ id: "2300", dates: ["2026-12-08"] }] })),
      false,
    ).text;
    const sources = conversation({ ...whole, "9:cut": cut, "9:shape": shape, "9:nc": noCloses }, [
      runCall("cut"),
      result("cut", "…"),
      runCall("shape"),
      result("shape", "…"),
      runCall("nc"),
      result("nc", "…"),
    ]);
    expect(refused(sources, one("cut"))).toContain("cut 的結果不是一份完整的 JSON");
    expect(refused(sources, one("shape"))).toContain(
      "shape 的結果不符合格式（stocks）：頂層要有 stocks 陣列，每項有 id、dates、closes",
    );
    expect(refused(sources, one("nc"))).toContain("nc 的結果不符合格式（stocks.0.closes）");
  });

  test("closes the dashboard cannot take are refused as if the model gave them", () => {
    const bad = { stocks: [{ id: "2300", dates: ["2026-12-08", "2026-12-07"], closes: [1, 2] }] };
    const sources = conversation({ "9:p1": toolText(ran(JSON.stringify(bad)), false).text });
    expect(refused(sources, one("p1"))).toContain("stocks.0.dates.1：日期要由舊到新、不重複");
  });
});

describe("dashboard_show on the engine: a script's output, referenced, drawn whole", () => {
  const harnesses: PiHarness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.stop();
  });

  test("the model sees the run cut at tool_result_bytes; the dashboard gets all 260 closes of 50 stocks", async () => {
    const h = await piHarness();
    harnesses.push(h);
    h.fake.keepMaxTokens = true;
    addScript(h, "finmind-market", "read-only");
    h.runTars = async () => ran(priceText);
    const plain = { ...BIG, news: 0 };
    const d = bigDashboard(plain);
    // What the model had to write before: every close copied. Cut at max_tokens, it never runs.
    h.fake.reply(
      tarsCall("tu-price", ["script", "run", "finmind-market", "--", "query"]),
      toolUse("tu-copy", "dashboard_show", d),
    );
    const first = ended(await h.turn("幫我做一份股票儀表板"));
    h.fake.reply(
      toolUse("tu-dash", "dashboard_show", bigDashboardRefs(plain, "tu-price")),
      text("畫好了"),
    );
    const { convId } = ended(await h.turn("用剛才查到的收盤價畫", { convId: first.convId }));
    const bodies = h.fake.messages().map((r) => r.body);
    expect(bodies.every((b) => b.max_tokens === DEFAULT_MAX_OUTPUT_TOKENS)).toBe(true);
    const items = store.readItems(h.db, convId);
    const results = toolResults(h.db, convId);
    const price = results[0];
    expect(price?.truncated).toBe(true);
    expect(utf8Bytes(price?.text ?? "")).toBeLessThan(utf8Bytes(priceText));
    const callOf = (provider: string) =>
      items.find((i) => i.kind === "tool_call" && i.body.providerCallId === provider);
    const copy = callOf("tu-copy");
    const copyKey = copy?.kind === "tool_call" ? copy.body.callId : "";
    expect(copy?.kind === "tool_call" && copy.body.input).toEqual({});
    expect(results.find((r) => r.callId === copyKey)).toBeUndefined();
    expect(store.readToolText(h.db, copyKey, "drawn")).toBeUndefined();
    const dash = callOf("tu-dash");
    expect(dash?.kind).toBe("tool_call");
    const key = dash?.kind === "tool_call" ? dash.body.callId : "";
    expect(results.find((r) => r.callId === key)?.status).toBe("done");
    const drawn = JSON.parse(store.readToolText(h.db, key, "drawn") ?? "{}") as {
      stocks: { symbol: string; closes: number[] }[];
    };
    expect(drawn.stocks.map((s) => [s.symbol, s.closes])).toEqual(
      d.stocks.map((s) => [s.symbol, s.closes]),
    );

    // A fork keeps the run in its copied items: a dashboard there reads the same whole result.
    h.fake.reply(
      toolUse("tu-fork", "dashboard_show", bigDashboardRefs(plain, "tu-price")),
      text("好"),
    );
    const child = ended(await h.turn("再畫一次", { fork: { convId } }));
    const forked = toolResults(h.db, child.convId).at(-1);
    expect(forked?.status).toBe("done");
    const again = JSON.parse(store.readToolText(h.db, forked?.callId ?? "", "drawn") ?? "{}");
    expect(again).toEqual(drawn);
  });

  test("file_read pages a one-line file for the model; the dashboard reads the whole file", async () => {
    const h = await piHarness();
    harnesses.push(h);
    mkdirSync(h.paths.outRoot, { recursive: true });
    const file = join(h.paths.outRoot, "prices.json");
    writeFileSync(file, priceText);
    const plain = { ...BIG, news: 0 };
    h.fake.reply(
      toolUse("tu-file", "file_read", { path: file }),
      toolUse("tu-dash", "dashboard_show", bigDashboardRefs(plain, "tu-file")),
      text("畫好了"),
    );
    const { convId } = ended(await h.turn("用 prices.json 畫儀表板"));
    const [read, dash] = toolResults(h.db, convId);
    expect(read?.status).toBe("done");
    expect(read?.truncated).toBe(true);
    expect(read?.text).toContain("第 1 行太長，只有前段");
    expect(dash?.status).toBe("done");
    const drawn = JSON.parse(store.readToolText(h.db, dash?.callId ?? "", "drawn") ?? "{}") as {
      stocks: { symbol: string; closes: number[] }[];
    };
    expect(drawn.stocks.map((s) => [s.symbol, s.closes])).toEqual(
      bigDashboard(plain).stocks.map((s) => [s.symbol, s.closes]),
    );
  });

  test("a file past 1 MiB or a run cut at the capture limit is not kept; both say to narrow the query", async () => {
    const h = await piHarness();
    harnesses.push(h);
    addScript(h, "finmind-market", "read-only");
    h.runTars = async () => ({ ...ran(priceText.slice(0, 5000)), truncated: true });
    mkdirSync(h.paths.outRoot, { recursive: true });
    const file = join(h.paths.outRoot, "big.json");
    writeFileSync(file, " ".repeat(WHOLE_RESULT_BYTES + 1));
    const one = bigDashboardRefs({ stocks: 1, points: 30, news: 0 }, "tu-run");
    h.fake.reply(
      tarsCall("tu-run", ["script", "run", "finmind-market", "--", "query"]),
      toolUse("tu-file", "file_read", { path: file }),
      toolUse("tu-d1", "dashboard_show", one),
      toolUse(
        "tu-d2",
        "dashboard_show",
        bigDashboardRefs({ stocks: 1, points: 30, news: 0 }, "tu-file"),
      ),
      text("好"),
    );
    const { convId } = ended(await h.turn("畫儀表板"));
    const [run, read, d1, d2] = toolResults(h.db, convId);
    expect(run?.status).toBe("done");
    expect(store.readToolText(h.db, run?.callId ?? "", "result")).toBeUndefined();
    expect(read?.status).toBe("failed");
    expect(read?.text).toContain("改用腳本查詢縮小範圍");
    expect(d1?.text).toContain("tu-run 的完整結果沒有存下");
    expect(d1?.text).toContain("改用腳本查詢縮小範圍");
    expect(d2?.text).toContain("tu-file 沒有成功的結果");
  });

  test("deleting the conversation's content takes the whole texts too, and counts their bytes", async () => {
    const h = await piHarness();
    harnesses.push(h);
    addScript(h, "finmind-market", "read-only");
    h.runTars = async () => ran(priceText);
    const plain = { ...BIG, news: 0 };
    h.fake.reply(
      tarsCall("tu-price", ["script", "run", "finmind-market", "--", "query"]),
      toolUse("tu-dash", "dashboard_show", bigDashboardRefs(plain, "tu-price")),
      text("畫好了"),
    );
    const { convId } = ended(await h.turn("幫我做一份股票儀表板"));
    const kinds = () =>
      h.db.query("SELECT kind FROM tool_texts WHERE conv_id = ? ORDER BY kind").all(convId);
    expect(kinds()).toEqual([{ kind: "drawn" }, { kind: "result" }]);
    h.db.run("UPDATE conversations SET archived_at = 1 WHERE id = ?", [convId]);
    const check = {
      installed: VERIFIED_PI_VERSION,
      verified: VERIFIED_PI_VERSION,
      schemaVersion: PI_SCHEMA_VERSION,
    };
    const plan = (only?: ReadonlySet<string>) =>
      store.planDeletion(h.db, 2, () => new Map(), check, only);
    const texts = h.db
      .query("SELECT SUM(LENGTH(CAST(text AS BLOB))) AS b FROM tool_texts WHERE conv_id = ?")
      .get(convId) as { b: number };
    const bytes = plan().take[0]?.bytes ?? 0;
    const kept = h.db.query("SELECT * FROM tool_texts").all();
    h.db.run("DELETE FROM tool_texts");
    expect(bytes - (plan().take[0]?.bytes ?? 0)).toBe(texts.b);
    for (const r of kept as {
      tool_call_id: string;
      conv_id: string;
      kind: "result";
      text: string;
    }[])
      store.keepToolText(h.db, {
        callId: r.tool_call_id,
        convId: r.conv_id,
        kind: r.kind,
        text: r.text,
      });
    store.deleteArchivedContent(h.db, plan, 3, 0, new Set([convId]));
    expect(kinds()).toEqual([]);
  });
});
