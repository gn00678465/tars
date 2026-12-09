// M3 layer 0: the tools' definitions come from one table, and Pi never cuts a result again.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { TOOL_RESULT_BYTES_MAX } from "../../../src/features/agent/config.ts";
import { createTarsExtension } from "../../../src/features/agent/core/extension.ts";
import { PREAMBLE } from "../../../src/features/agent/prompt.ts";
import {
  classify,
  SUBCOMMANDS,
  TOOL_SPECS,
  type ClassifyContext,
} from "../../../src/features/agent/tars-tool.ts";
import { text } from "../../fakes/anthropic.ts";
import { isolatedPaths } from "./db-fixture.ts";
import { ended, MODEL_ID, piFrontend, piHarness, type PiHarness } from "./pi-fixture.ts";

/** D1's twelve lines, written out here: a row lost, added or changed in SUBCOMMANDS fails. */
const EXPECTED: [string, string][] = [
  ["script search", "script search <字>… [--json]"],
  ["script list", "script list [--json]"],
  ["script show", "script show <名稱> [--json]"],
  [
    "script run",
    "script run <名稱> [--timeout <秒，1 到 300，預設 120>] [--out out/<子目錄>] [-- <參數>…]",
  ],
  ["secret list", "secret list [--json]"],
  ["cost", "cost [--json]"],
  ["models list", "models list [--json]"],
  [
    "wiki search",
    "wiki search <查詢> [--also <詞>]… [--since <日期>] [--until <日期>] [--limit <n>] [--json]",
  ],
  ["wiki list", "wiki list [<分類>] [--json]"],
  ["wiki show", "wiki show <分類>/<名稱> [--json]"],
  ["wiki source", "wiki source <對話>/<回合> [--json]"],
  ["wiki status", "wiki status"],
];

const tarsDescription = () => TOOL_SPECS.find((t) => t.name === "tars")?.description ?? "";

function ctx(): ClassifyContext {
  const paths = isolatedPaths();
  mkdirSync(paths.outRoot, { recursive: true });
  return {
    paths,
    hosts: { file: paths.configFile, hosts: {} },
    approveCommand: (n) => `tars script approve ${n}`,
  };
}

const harnesses: PiHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
});

describe("T41 the tools", () => {
  test("T41(a) SUBCOMMANDS is the twelve rows, in order, word for word", () => {
    expect(SUBCOMMANDS.map((s) => [s.head, s.usage])).toEqual(EXPECTED);
  });

  test("T41(b) the tars description is made from the rows, each as a line", () => {
    const want = [
      '執行白名單內的一個 tars 子指令。argv 是 tars 之後的參數，例如 ["script", "search", "天氣"]。可用的子指令：',
      ...EXPECTED.map(([, usage]) => `- ${usage}`),
      "選項只接受「--名稱 值」兩個元素的寫法。白名單以外的子指令一律被擋下。",
    ].join("\n");
    expect(tarsDescription()).toBe(want);
    for (const [, usage] of EXPECTED) expect(tarsDescription()).toContain(`\n- ${usage}\n`);
  });

  test("T41(b) the other tools: the order, file_read's example, ui_show's status", () => {
    expect(TOOL_SPECS.map((t) => t.name)).toEqual([
      "skill_load",
      "file_read",
      "ui_show",
      "tars",
      "ask_owner",
      "chart_show",
      "dashboard_show",
    ]);
    expect(TOOL_SPECS[1]?.description).toEndWith("例如 tars-mode/playbooks/<名稱>.md。");
    expect(TOOL_SPECS[2]?.description).toEndWith(
      "只在遠端網頁能用，這次能不能用看最後一個 <tars-status>。",
    );
  });

  test("T41(c) the preamble lists no usage", () => {
    for (const [, usage] of EXPECTED) expect(PREAMBLE).not.toContain(usage);
  });

  test("T41(d) every row's head is on the allowlist", async () => {
    const c = ctx();
    for (const [head] of EXPECTED) {
      const r = await classify(head.split(" "), c);
      expect(r.kind === "refuse" ? r.reason : "").not.toContain("不在白名單上");
    }
  });

  test("T41(e) wiki status takes no argument", async () => {
    const c = ctx();
    expect(await classify(["wiki", "status"], c)).toEqual({
      kind: "allow",
      canonicalArgv: ["wiki", "status"],
      timeoutMs: 30_000,
    });
    expect(await classify(["wiki", "status", "--json"], c)).toEqual({
      kind: "refuse",
      reason: "wiki status 不接受參數",
    });
  });

  test("T41(f) the terminal and the web page send the same tools, ui_show among them", async () => {
    const h = await piHarness();
    harnesses.push(h);
    h.fake.reply(text("a"), text("b"));
    ended(await h.turn("hi"));
    ended(
      await h.engine.runTurn(
        { provider: "anthropic", model: MODEL_ID, effort: "low", text: "hi" },
        piFrontend("remote"),
        new AbortController().signal,
      ),
    );
    const [tty, remote] = h.fake.messages().map((r) => JSON.stringify(r.body.tools));
    expect(remote).toBe(tty as string);
    expect(tty).toContain('"name":"ui_show"');
  });

  test("T41(g) every tool's Pi output limit is above tool_result_bytes's ceiling", () => {
    const ext = createTarsExtension(
      {
        deps: {} as never,
        bus: {} as never,
        grants: {} as never,
        liveTurn: () => undefined,
        system: () => [],
      },
      { summary: "pi" },
    );
    expect(ext.tools?.map((t) => t.name)).toEqual([
      "skill_load",
      "file_read",
      "tars",
      "ui_show",
      "ask_owner",
      "chart_show",
      "dashboard_show",
    ]);
    for (const t of ext.tools ?? [])
      expect(t.outputLimits?.maxBytes ?? 0).toBeGreaterThan(TOOL_RESULT_BYTES_MAX);
  });
});
