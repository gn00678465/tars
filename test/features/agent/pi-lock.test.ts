// T20: Pi's tables have one writer, the lock's holder; cost adjust writes beside it (contract 9).
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { acquireLock, openDb } from "../../../src/features/agent/db.ts";
import { adapterFor } from "../../../src/features/agent/provider.ts";
import { run } from "../../../src/main.ts";
import { startFakeAnthropic, text, type FakeAnthropic } from "../../fakes/anthropic.ts";
import { fakeSecrets, scriptedTerminal, testDeps, TEST_NOW } from "../../helpers.ts";
import { all, piHarness, piHome, REPO, type PiHarness, type PiHome } from "./pi-fixture.ts";

let fake: FakeAnthropic | undefined;
const harnesses: PiHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
  await fake?.stop();
  fake = undefined;
});

const LINK = `
[link]
url = "wss://link.example.test/link"
access_team_domain = "team.example.test"
access_aud = "aud-e2e"
owner_email = "owner@example.test"
`;

const depsFor = (home: Pick<PiHome, "env">, answers?: readonly string[]) =>
  testDeps({
    env: home.env,
    secrets: fakeSecrets({ "llm:anthropic": "sk-test" }),
    adapterFor,
    selfCommand: [process.execPath, join(REPO, "src/main.ts")],
    ...(answers === undefined ? {} : { openTerminal: () => scriptedTerminal(answers) }),
  });

const stderr = (deps: ReturnType<typeof testDeps>) => deps.io.stderr.join("\n");

/** Pi creates its tables when its storage opens, so none means it never opened. */
function piTables(file: string): number {
  const db = new Database(file, { readonly: true });
  try {
    return all<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name LIKE 'pi\\_%' ESCAPE '\\'",
    )[0]?.n as number;
  } finally {
    db.close();
  }
}

describe("T20 one writer of Pi's tables", () => {
  test("T20 a second tars chat or serve is refused, names the holder and never opens Pi's storage", async () => {
    fake = startFakeAnthropic();
    const home = piHome(fake.url);
    appendFileSync(home.paths.configFile, LINK);
    (await openDb(home.paths)).close();
    expect(piTables(home.paths.agentDb)).toBe(0);

    const lock = await acquireLock(home.paths, new Date(TEST_NOW), "serve");
    try {
      const holder = `對話資料庫正由 tars serve 使用（pid ${process.pid}，`;
      const chat = depsFor(home);
      expect(await run(["chat", "--message", "hi"], chat)).toBe(1);
      expect(stderr(chat)).toContain(holder);
      const serve = depsFor(home);
      expect(await run(["serve"], serve)).toBe(1);
      expect(stderr(serve)).toContain(holder);
      expect(piTables(home.paths.agentDb)).toBe(0);
      expect(fake.messages()).toHaveLength(0);
    } finally {
      lock.release();
    }

    // The same command once the lock is free does open it: the check above can fail.
    fake.reply(text("ok"));
    expect(await run(["chat", "--message", "hi"], depsFor(home))).toBe(0);
    expect(piTables(home.paths.agentDb)).toBeGreaterThan(0);
  });

  test("T20 cost adjust records while the holder has Pi's storage open", async () => {
    const h = await piHarness();
    harnesses.push(h);
    const lock = await acquireLock(h.paths, new Date(TEST_NOW), "serve");
    try {
      const deps = depsFor(h, ["yes"]);
      expect(await run(["cost", "adjust", "anthropic", "--spent", "1.5"], deps)).toBe(0);
      expect(deps.io.stdout).toContain("adjusted anthropic: 1.50 USD");
      expect(all(h.db, "SELECT provider, spent_usd FROM adjustments")).toEqual([
        { provider: "anthropic", spent_usd: 1.5 },
      ]);
    } finally {
      lock.release();
    }
  });
});
