import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolvePaths } from "../../../src/core/paths.ts";
import { CONFIG_TEMPLATE } from "../../../src/features/agent/config.ts";
import { MIGRATIONS, openDb, openSqlite } from "../../../src/features/agent/db.ts";
import { insertReserved, recordFailure } from "../../../src/features/agent/ledger.ts";
import { run } from "../../../src/main.ts";
import { scriptedTerminal, tempHome, TEST_NOW, testDeps } from "../../helpers.ts";
import { syncUsage } from "../wiki/wiki-fixture.ts";
import { MODEL, NOW, seedTurn } from "./db-fixture.ts";
import { openWikiDb } from "../../../src/features/wiki/db.ts";

function setup({
  config = true,
  extraEnv = {},
}: { config?: boolean; extraEnv?: Record<string, string> } = {}) {
  const home = tempHome();
  const env = {
    HOME: home,
    TARS_DATA_DIR: join(home, "data"),
    XDG_CONFIG_HOME: join(home, "config"),
    ...extraEnv,
  };
  const paths = resolvePaths(env);
  if (config) {
    mkdirSync(paths.config, { recursive: true });
    writeFileSync(paths.configFile, CONFIG_TEMPLATE);
  }
  return { env, paths };
}

const json = (stdout: string[]) => JSON.parse(stdout.join("\n"));

describe("tars cost", () => {
  test("without a database everything is 0 and no database is created", async () => {
    const { env, paths } = setup();
    const deps = testDeps({ env });
    expect(await run(["cost", "--json"], deps)).toBe(0);
    expect(json(deps.io.stdout)).toEqual({
      providers: [
        {
          provider: "anthropic",
          period: "utc-month",
          spentUsd: 0,
          quotaUsd: 100,
          warnUsd: 80,
          stopUsd: 95,
          todayUsd: 0,
          dailyCapUsd: 10,
          state: "ok",
          wiki: null,
        },
        {
          provider: "gemini",
          period: "total",
          spentUsd: 0,
          quotaUsd: 1000,
          warnUsd: 800,
          stopUsd: 950,
          todayUsd: 0,
          dailyCapUsd: 10,
          state: "ok",
          wiki: null,
        },
        {
          provider: "openai",
          period: "utc-month",
          spentUsd: 0,
          quotaUsd: 100,
          warnUsd: 80,
          stopUsd: 95,
          todayUsd: 0,
          dailyCapUsd: 10,
          state: "ok",
          wiki: null,
        },
        {
          provider: "openrouter",
          period: "total",
          spentUsd: 0,
          quotaUsd: 10,
          warnUsd: 8,
          stopUsd: 9.5,
          todayUsd: 0,
          dailyCapUsd: 10,
          state: "ok",
          wiki: null,
        },
      ],
      recent: [],
    });
    expect(existsSync(paths.agentDb)).toBe(false);
  });

  test("--json lists the providers' totals and the recent requests", async () => {
    const { env, paths } = setup();
    const db = await openDb(paths);
    const turn = seedTurn(db);
    insertReserved(db, {
      ...turn,
      step: 1,
      attempt: 1,
      model: MODEL,
      cacheTtl: "5m",
      maxTokens: 0,
      inputUsd: 0.25,
      now: NOW,
    });
    db.close();
    const deps = testDeps({ env });
    expect(await run(["cost", "--json"], deps)).toBe(0);
    const out = json(deps.io.stdout);
    expect(out.providers[0]).toMatchObject({ spentUsd: 0.25, todayUsd: 0.25, state: "ok" });
    expect(out.recent).toEqual([
      {
        at: NOW.getTime(),
        model: MODEL.id,
        state: "reserved",
        costUsd: 0.25,
        costSource: "reserved",
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
      },
    ]);
  });

  test("the text form has one line per provider", async () => {
    const { env } = setup();
    const deps = testDeps({ env });
    expect(await run(["cost"], deps)).toBe(0);
    expect(deps.io.stdout).toHaveLength(4);
    expect(deps.io.stdout[0]).toStartWith("anthropic: ");
    expect(deps.io.stdout[1]).toStartWith("gemini: ");
    expect(deps.io.stdout[2]).toStartWith("openai: ");
    expect(deps.io.stdout[3]).toStartWith("openrouter: ");
  });

  test("with a wiki.db: sync's spend is in the totals, with a line and a JSON field of its own", async () => {
    const { env, paths } = setup();
    await syncUsage(paths, 0.42, new Date(TEST_NOW));
    const text = testDeps({ env });
    expect(await run(["cost"], text)).toBe(0);
    // Every configured provider gets its line and its sync line; the sync ran on Anthropic.
    expect(text.io.stdout).toHaveLength(8);
    expect(text.io.stdout[0]).toContain("本期已用 0.42");
    expect(text.io.stdout[1]).toBe(
      "  其中 wiki 同步：本期 0.42；今日 0.42 / 1.00；本月 0.42 / 10.00",
    );
    expect(text.io.stdout[2]).toStartWith("gemini: ");
    expect(text.io.stdout[3]).toBe(
      "  其中 wiki 同步：本期 0.00；今日 0.42 / 1.00；本月 0.42 / 10.00",
    );
    const deps = testDeps({ env });
    expect(await run(["cost", "--json"], deps)).toBe(0);
    expect(json(deps.io.stdout).providers[0]).toMatchObject({
      spentUsd: 0.42,
      todayUsd: 0.42,
      wiki: { period: 0.42, today: 0.42, rawToday: 0.42, rawMonth: 0.42 },
    });
  });

  test("a wiki.db from a newer tars: the message, and exit 1", async () => {
    const { env, paths } = setup();
    const db = await openWikiDb(paths);
    db.run("UPDATE meta SET value = '99' WHERE key = 'schema_version'");
    db.close();
    const deps = testDeps({ env });
    expect(await run(["cost"], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("讀不到 wiki.db 的用量帳");
  });

  test("without config.toml it fails with exit 1", async () => {
    const { env } = setup({ config: false });
    const deps = testDeps({ env });
    expect(await run(["cost"], deps)).toBe(1);
    expect(deps.io.stderr.join("\n")).toContain("tars config init");
  });
});

describe("tars cost adjust", () => {
  test("is refused inside a tars session", async () => {
    const { env, paths } = setup({ extraEnv: { TARS_IN_SESSION: "1" } });
    const deps = testDeps({ env, openTerminal: () => scriptedTerminal(["yes"]) });
    expect(await run(["cost", "adjust", "anthropic", "--spent", "12"], deps)).toBe(1);
    expect(existsSync(paths.agentDb)).toBe(false);
  });

  test("yes records the figure and tars cost reports it", async () => {
    const { env } = setup();
    const terminal = scriptedTerminal(["yes"]);
    const deps = testDeps({ env, openTerminal: () => terminal });
    expect(
      await run(["cost", "adjust", "anthropic", "--spent", "12.40", "--note", "console"], deps),
    ).toBe(0);
    expect(terminal.transcript.join("")).toContain("12.40");
    const after = testDeps({ env });
    expect(await run(["cost", "--json"], after)).toBe(0);
    expect(json(after.io.stdout).providers[0].spentUsd).toBe(12.4);
  });

  test("requests made while the question is open: finished ones are covered, in-flight ones count on top", async () => {
    const { env, paths } = setup();
    const db = await openDb(paths);
    const turn = seedTurn(db);
    let step = 0;
    const request = (usd: number) =>
      insertReserved(db, {
        ...turn,
        step: ++step,
        attempt: 1,
        model: MODEL,
        cacheTtl: "5m",
        maxTokens: 0,
        inputUsd: usd,
        now: NOW,
      });
    const settled = (usd: number) =>
      recordFailure(db, { usageId: request(usd), receivedStart: false, textBytes: 0 });
    settled(5);
    const terminal = scriptedTerminal([
      async () => {
        settled(3);
        request(2); // still reserved when the owner says yes
        return "yes";
      },
    ]);
    const deps = testDeps({ env, openTerminal: () => terminal });
    expect(await run(["cost", "adjust", "anthropic", "--spent", "12"], deps)).toBe(0);
    db.close();
    const after = testDeps({ env });
    expect(await run(["cost", "--json"], after)).toBe(0);
    expect(json(after.io.stdout).providers[0].spentUsd).toBe(14);
  });

  test("the figure shown before confirming includes sync's spend", async () => {
    const { env, paths } = setup();
    await syncUsage(paths, 1.5, new Date(TEST_NOW));
    const terminal = scriptedTerminal(["no"]);
    const deps = testDeps({ env, openTerminal: () => terminal });
    expect(await run(["cost", "adjust", "anthropic", "--spent", "3"], deps)).toBe(1);
    expect(terminal.transcript.join("")).toContain("本機帳的本期已用：1.50 USD");
  });

  describe("agent.db of another version (it takes no lock, so it never upgrades)", () => {
    const version = (file: string) => {
      const db = new Database(file, { readonly: true });
      const row = db.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
        value: string;
      };
      const adjustments = (db.query("SELECT COUNT(*) AS n FROM adjustments").get() as { n: number })
        .n;
      db.close();
      return { version: Number(row.value), adjustments };
    };

    test("an older one is refused before the question and left as it is", async () => {
      const { env, paths } = setup();
      mkdirSync(join(paths.agentDb, ".."), { recursive: true });
      (await openSqlite(paths.agentDb, MIGRATIONS.slice(0, -1))).close();
      const terminal = scriptedTerminal(["yes"]);
      const deps = testDeps({ env, openTerminal: () => terminal });
      expect(await run(["cost", "adjust", "anthropic", "--spent", "3"], deps)).toBe(1);
      expect(deps.io.stderr.join("\n")).toContain(
        `對話資料庫是舊的格式（版本 ${MIGRATIONS.length - 1}，這個 tars 是 ${MIGRATIONS.length}）`,
      );
      expect(terminal.transcript.join("")).not.toContain("確定？");
      expect(version(paths.agentDb)).toEqual({ version: MIGRATIONS.length - 1, adjustments: 0 });
    });

    test("an older one made between the question and the yes is refused too", async () => {
      const { env, paths } = setup();
      const terminal = scriptedTerminal([
        async () => {
          mkdirSync(join(paths.agentDb, ".."), { recursive: true });
          (await openSqlite(paths.agentDb, MIGRATIONS.slice(0, -1))).close();
          return "yes";
        },
      ]);
      const deps = testDeps({ env, openTerminal: () => terminal });
      expect(await run(["cost", "adjust", "anthropic", "--spent", "3"], deps)).toBe(1);
      expect(version(paths.agentDb)).toEqual({ version: MIGRATIONS.length - 1, adjustments: 0 });
    });

    test("a newer one is refused", async () => {
      const { env, paths } = setup();
      const db = await openDb(paths);
      db.run("UPDATE meta SET value = ? WHERE key = 'schema_version'", [
        String(MIGRATIONS.length + 1),
      ]);
      db.close();
      const deps = testDeps({ env, openTerminal: () => scriptedTerminal(["yes"]) });
      expect(await run(["cost", "adjust", "anthropic", "--spent", "3"], deps)).toBe(1);
      expect(deps.io.stderr.join("\n")).toContain("這個資料庫由較新的 tars 建立");
      expect(version(paths.agentDb)).toEqual({ version: MIGRATIONS.length + 1, adjustments: 0 });
    });
  });

  test("no leaves nothing on disk and exits 1", async () => {
    const { env, paths } = setup();
    const deps = testDeps({ env, openTerminal: () => scriptedTerminal(["no"]) });
    expect(await run(["cost", "adjust", "anthropic", "--spent", "3"], deps)).toBe(1);
    expect(existsSync(paths.agentDb)).toBe(false);
  });

  test("a bad amount or provider is a usage error", async () => {
    const { env } = setup();
    expect(await run(["cost", "adjust", "anthropic", "--spent", "-1"], testDeps({ env }))).toBe(2);
    expect(await run(["cost", "adjust", "nobody", "--spent", "1"], testDeps({ env }))).toBe(2);
  });
});
