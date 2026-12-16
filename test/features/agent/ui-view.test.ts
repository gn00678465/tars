// A ui_show screen reads its data from an earlier data tool's whole result: the model names the
// call and a JSON pointer, and never copies the numbers.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readDrawnView } from "@tars/protocol/ui-view";
import {
  playbookBql,
  stockResult,
  stockScreen,
} from "../../../apps/web/src/components/view/screens.sample.ts";
import { estimateTokens, utf8Bytes } from "../../../src/features/agent/bytes.ts";
import { uiView, viewSources, WHOLE_RESULT_BYTES } from "../../../src/features/agent/ui-view.ts";
import { PI_SCHEMA_VERSION, VERIFIED_PI_VERSION } from "../../../src/features/agent/pi-version.ts";
import * as store from "../../../src/features/agent/store.ts";
import { toolText } from "../../../src/features/agent/tars-tool.ts";
import type { Item } from "../../../src/features/agent/types.ts";
import type { SandboxResult } from "../../../src/core/spawn.ts";
import { outputTokens, tarsCall, text, toolUse } from "../../fakes/anthropic.ts";
import { addScript, ended, piHarness, toolResults, type PiHarness } from "./pi-fixture.ts";

const DEFAULT_MAX_OUTPUT_TOKENS = 16_000;
const BIG = { stocks: 50, points: 260, news: 2 };
const BQL = playbookBql(
  await Bun.file(
    join(import.meta.dir, "../../../tars-skills/tars-mode/playbooks/stock-dashboard.md"),
  ).text(),
);
const DATA = stockResult(BIG, BQL);
/** One run that prints all three results the screen names, so one call id serves them all. */
const priceText = JSON.stringify({ ...DATA.price, ...DATA.quotes, ...DATA.ledger });
const stockScreenOf = (id: string) =>
  stockScreen({ price: id, quotes: id, ledger: id }, DATA.picks);
const ran = (stdout: string): SandboxResult =>
  ({ exit: 0, stdout, stderr: "", truncated: false }) as SandboxResult;

type Drawn = { dataModel: { stocks: { p: { id: string; closes: number[] } }[] } };
const closesOf = (d: Drawn) => d.dataModel.stocks.map((s) => [s.p.id, s.p.closes]);
const want = (o: typeof BIG) => stockResult(o, BQL).price.stocks.map((s) => [s.id, s.closes]);

/** The stock screen with the result's stocks written into the data model: what copying costs. */
function copied(o: typeof BIG) {
  const screen = stockScreenOf("x");
  return {
    ...screen,
    dataModel: { ...screen.dataModel, stocks: stockResult(o, BQL).price.stocks },
  };
}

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
  call("tars", id, { argv: ["script", "run", "holdings", "--", "query"] });

/** A conversation where `p1` ran the holdings query, its result cut for the model. */
function conversation(whole: Record<string, string>, more: Item[] = []) {
  const items = [runCall("p1"), result("p1", "（給模型的版本已截斷）"), ...more];
  return viewSources(items, (callId) => whole[callId]);
}

describe("ui_show: data read from a tool result", () => {
  const whole = { "9:p1": toolText(ran(priceText), false).text };

  test("fifty stocks with a year each: every close comes from the run's whole stdout", () => {
    const out = uiView(stockScreenOf("p1"), "remote", conversation(whole));
    expect(out.status).toBe("done");
    expect(out.drawn === undefined ? [] : closesOf(out.drawn as unknown as Drawn)).toEqual(
      want(BIG),
    );
    expect(readDrawnView(out.drawn).ok).toBe(true);
  });

  // Each stock's row joins the results by its id, a held one the ledger's row by its commodity
  // too: about 200 tokens a stock, against some 2,900 for its closes copied.
  test("the call stays under max_output_tokens; copying the closes would not", () => {
    const refs = stockScreenOf("toolu_01ABCDEFGHIJKLMNOPQRSTUV");
    const block = (input: unknown) => [{ type: "tool_use" as const, id: "x", name: "d", input }];
    const tokens = outputTokens(block(refs));
    expect(tokens).toBe(estimateTokens(utf8Bytes(JSON.stringify(refs))));
    expect(tokens).toBeLessThan(DEFAULT_MAX_OUTPUT_TOKENS * 0.65);
    expect(outputTokens(block(copied(BIG)))).toBeGreaterThan(DEFAULT_MAX_OUTPUT_TOKENS * 8);
    console.log(
      `ui_show stock screen 50x260x2: ${tokens} tokens with @result, ${outputTokens(block(copied(BIG)))} with the data copied`,
    );
  });

  test("an MCP result is read too", () => {
    const items = [call("mcp_call", "m1"), result("m1", "（截斷）")];
    const one = stockResult({ ...BIG, stocks: 1 }, BQL);
    const viaMcp = viewSources(items, () =>
      JSON.stringify({ ...one.price, ...one.quotes, ...one.ledger }),
    );
    expect(
      uiView(stockScreen({ price: "m1", quotes: "m1", ledger: "m1" }, one.picks), "remote", viaMcp)
        .status,
    ).toBe("done");
  });

  const refused = (sources: ReturnType<typeof conversation>, input: unknown) => {
    const out = uiView(input, "remote", sources);
    expect(out.status).toBe("failed");
    expect(out.drawn).toBeUndefined();
    return out.text;
  };
  const one = (ref: Record<string, unknown>) => ({
    components: [{ id: "root", component: "Text", text: { "@path": "/stock/name" } }],
    dataModel: { stock: ref },
  });
  const at = (from: string, where?: Record<string, string>) =>
    one({ "@result": from, path: "/stocks", ...(where === undefined ? {} : { where }) });

  test("each reference that cannot be read says why, so the model can fix it", () => {
    const sources = conversation(whole, [
      call("ui_show", "c1"),
      result("c1", "已在網頁顯示畫面。"),
      runCall("x1"),
      result("x1", "exit 1", "failed"),
      runCall("old"),
      result("old", priceText),
    ]);
    expect(refused(sources, at("nope"))).toContain(
      "找不到工具呼叫 nope，@result 要填這個對話裡 tars script run、file_read 或 mcp_call 的工具呼叫 id",
    );
    expect(refused(sources, at("c1"))).toContain("c1 是 ui_show，不是取資料的工具");
    expect(refused(sources, at("x1"))).toContain("x1 沒有成功的結果");
    expect(refused(sources, at("old"))).toContain(
      `old 的完整結果沒有存下（超過 ${WHOLE_RESULT_BYTES} 位元組，或是更新 tars 以前的結果）。太大就改用腳本查詢縮小範圍`,
    );
    expect(refused(sources, at("p1", { id: "9999" }))).toContain(
      "/stocks 裡沒有 id=9999（有 2300、2301、",
    );
    expect(refused(sources, one({ "@result": "p1", path: "/nothing" }))).toContain(
      "p1 的結果裡沒有 /nothing",
    );
    expect(refused(sources, one({ "@result": "p1" }))).toContain("path");
  });

  test("a result cut at the capture limit is refused; its titles are to be copied as text", () => {
    const cut = toolText(ran(priceText.slice(0, 5000)), false).text;
    const sources = conversation({ ...whole, "9:cut": cut }, [runCall("cut"), result("cut", "…")]);
    expect(refused(sources, at("cut"))).toContain("cut 的結果不是一份完整的 JSON");
  });

  test("the terminal does not fail: the same data comes back as a text summary", () => {
    const out = uiView(stockScreenOf("p1"), "tty", conversation(whole));
    expect(out.status).toBe("done");
    expect(out.text).toStartWith("終端不能畫畫面，下面是同樣資料的文字摘要。");
    const lines = out.text.split("\n");
    expect(lines).toContain("## 我的股票儀表板");
    expect(lines).toContain("stocks（50 項）");
    expect(lines).toContain("| p/name | p/id | tags | last | prefix | 單日 | 近 1 月 |");
    const tw = lines.filter((l) => /^\| [^|]+ \| 2\d{3} \| 台股、/.test(l));
    expect(tw.length).toBe(38);
    expect(tw[0]).toStartWith("| 台積電 | 2300 | 台股、個股、持有 | 90.35 | NT$ | −2.17% | ");
    expect(out.text).toContain("- asOf：2026-12-08");
  });
});

describe("ui_show on the engine: a script's output, referenced, drawn whole", () => {
  const harnesses: PiHarness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.stop();
  });

  test("the model sees the run cut at tool_result_bytes; the screen gets all 260 closes of 50 stocks", async () => {
    const h = await piHarness();
    harnesses.push(h);
    h.fake.keepMaxTokens = true;
    addScript(h, "finmind-market", "read-only");
    h.runTars = async () => ran(priceText);
    const plain = { ...BIG, news: 0 };
    const d = copied(plain);
    // A screen with every close copied: cut at max_tokens, it never runs.
    h.fake.reply(
      tarsCall("tu-price", ["script", "run", "finmind-market", "--", "query"]),
      toolUse("tu-copy", "ui_show", d),
    );
    const first = ended(await h.turn("幫我做一份股票儀表板"));
    h.fake.reply(toolUse("tu-dash", "ui_show", stockScreenOf("tu-price")), text("畫好了"));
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
    const drawn = JSON.parse(store.readToolText(h.db, key, "drawn") ?? "{}") as Drawn;
    expect(closesOf(drawn)).toEqual(want(plain));

    // A fork keeps the run in its copied items: a dashboard there reads the same whole result.
    h.fake.reply(toolUse("tu-fork", "ui_show", stockScreenOf("tu-price")), text("好"));
    const child = ended(await h.turn("再畫一次", { fork: { convId } }));
    const forked = toolResults(h.db, child.convId).at(-1);
    expect(forked?.status).toBe("done");
    const again = JSON.parse(store.readToolText(h.db, forked?.callId ?? "", "drawn") ?? "{}");
    expect(again).toEqual(drawn);
  });

  test("file_read pages a one-line file for the model; the screen reads the whole file", async () => {
    const h = await piHarness();
    harnesses.push(h);
    mkdirSync(h.paths.outRoot, { recursive: true });
    const file = join(h.paths.outRoot, "stocks.json");
    writeFileSync(file, priceText);
    const plain = { ...BIG, news: 0 };
    h.fake.reply(
      toolUse("tu-file", "file_read", { path: file }),
      toolUse("tu-dash", "ui_show", stockScreenOf("tu-file")),
      text("畫好了"),
    );
    const { convId } = ended(await h.turn("用 stocks.json 畫儀表板"));
    const [read, dash] = toolResults(h.db, convId);
    expect(read?.status).toBe("done");
    expect(read?.truncated).toBe(true);
    expect(read?.text).toContain("第 1 行太長，只有前段");
    expect(dash?.status).toBe("done");
    const drawn = JSON.parse(
      store.readToolText(h.db, dash?.callId ?? "", "drawn") ?? "{}",
    ) as Drawn;
    expect(closesOf(drawn)).toEqual(want(plain));
  });

  test("a file past 1 MiB or a run cut at the capture limit is not kept; both say to narrow the query", async () => {
    const h = await piHarness();
    harnesses.push(h);
    addScript(h, "finmind-market", "read-only");
    h.runTars = async () => ({ ...ran(priceText.slice(0, 5000)), truncated: true });
    mkdirSync(h.paths.outRoot, { recursive: true });
    const file = join(h.paths.outRoot, "big.json");
    writeFileSync(file, " ".repeat(WHOLE_RESULT_BYTES + 1));

    h.fake.reply(
      tarsCall("tu-run", ["script", "run", "finmind-market", "--", "query"]),
      toolUse("tu-file", "file_read", { path: file }),
      toolUse("tu-d1", "ui_show", stockScreenOf("tu-run")),
      toolUse("tu-d2", "ui_show", stockScreenOf("tu-file")),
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
    h.fake.reply(
      tarsCall("tu-price", ["script", "run", "finmind-market", "--", "query"]),
      toolUse("tu-dash", "ui_show", stockScreenOf("tu-price")),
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
