import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { classify, dangerousCall, type Classified } from "../../../src/features/agent/tars-tool.ts";
import { installSample, sampleScript } from "../script/sample.ts";
import { isolatedPaths } from "./db-fixture.ts";

const FAVA = readFileSync(
  join(import.meta.dir, "../../../examples/scripts/fava-ledger/script.py"),
  "utf8",
);

function world(scripts: Record<string, string>) {
  const paths = isolatedPaths();
  mkdirSync(paths.outRoot, { recursive: true });
  for (const [name, source] of Object.entries(scripts)) installSample(paths.scripts, name, source);
  return {
    paths,
    ctx: {
      paths,
      hosts: { file: paths.configFile, hosts: { fava: "https://fava.example.com/beancount" } },
      approveCommand: (n: string) => `tars script approve ${n}`,
    },
  };
}

/** A script with no card's shape of its own: read-only, one fixed host. */
const freeShape = (dangerous: string) =>
  sampleScript({
    dependencies: [],
    tarsLines: [
      'name = "notes"',
      'summary = "讀筆記"',
      'domains = ["api.example.com"]',
      'effects = "read-only"',
      `dangerous = ${dangerous}`,
      'args = "list | show <id>"',
      'outputs = "o"',
      'exit = { 0 = "ok" }',
    ],
  });

const dangerousOf = (c: Classified) => (c.kind === "approve" ? c.fields.dangerous : undefined);

describe("T99 classify 的 dangerous", () => {
  test("T99(a) fava-ledger -- delete --id x 是 true", async () => {
    const { ctx } = world({ "fava-ledger": FAVA });
    const c = await classify(["script", "run", "fava-ledger", "--", "delete", "--id", "x"], ctx);
    expect(c.kind).toBe("approve");
    expect(dangerousOf(c)).toBe(true);
  });

  test("T99(b) -- add … 沒有這個欄位", async () => {
    const { ctx } = world({ "fava-ledger": FAVA });
    const c = await classify(
      ["script", "run", "fava-ledger", "--", "add", "--amount", "120", "--narration", "午餐"],
      ctx,
    );
    expect(c.kind).toBe("approve");
    expect(c.kind === "approve" && "dangerous" in c.fields).toBe(false);
  });

  test("T99(c) -- 後沒有字或第一個字是 --id，是 true", async () => {
    const { ctx } = world({ "fava-ledger": FAVA });
    expect(dangerousOf(await classify(["script", "run", "fava-ledger", "--"], ctx))).toBe(true);
    expect(dangerousOf(await classify(["script", "run", "fava-ledger"], ctx))).toBe(true);
    expect(
      dangerousOf(await classify(["script", "run", "fava-ledger", "--", "--id", "x"], ctx)),
    ).toBe(true);
    expect(dangerousCall(["delete"], [])).toBe(true);
    expect(dangerousCall(["delete"], ["-x"])).toBe(true);
    expect(dangerousCall(["delete"], ["add"])).toBe(false);
  });

  test("T99(d) dangerous 是空的腳本，任何子指令都沒有這個欄位", async () => {
    const plain = FAVA.replace('# dangerous = ["update", "delete"]\n', "");
    const { ctx } = world({ "fava-ledger": plain });
    for (const args of [["delete", "--id", "x"], [], ["--id", "x"], ["update"]]) {
      const c = await classify(["script", "run", "fava-ledger", "--", ...args], ctx);
      expect(c.kind).toBe("approve");
      expect(c.kind === "approve" && "dangerous" in c.fields).toBe(false);
    }
    expect(dangerousCall([], [])).toBe(false);
  });

  test("T99(e) 帶 --out 時同樣依 -- 後的第一個字判斷", async () => {
    const { paths, ctx } = world({ "fava-ledger": FAVA });
    const out = join(paths.outRoot, "x");
    const del = await classify(
      ["script", "run", "fava-ledger", "--out", out, "--", "delete", "--id", "x"],
      ctx,
    );
    expect(dangerousOf(del)).toBe(true);
    const add = await classify(["script", "run", "fava-ledger", "--out", out, "--", "add"], ctx);
    expect(add.kind === "approve" && "dangerous" in add.fields).toBe(false);
  });

  test("T99(f) 免核准形狀的腳本宣告 dangerous = [list]", async () => {
    const { ctx } = world({ notes: freeShape('["list"]') });
    for (const args of [["list"], []]) {
      const c = await classify(["script", "run", "notes", "--", ...args], ctx);
      expect(c.kind).toBe("approve");
      expect(dangerousOf(c)).toBe(true);
    }
    const show = await classify(["script", "run", "notes", "--", "show", "1"], ctx);
    expect(show.kind).toBe("allow");
    expect("fields" in show).toBe(false);
  });
});
