import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  CONFIG_TEMPLATE,
  parseConfig,
  type TarsConfig,
} from "../../../src/features/agent/config.ts";
import { spent, spentToday } from "../../../src/features/agent/ledger.ts";
import {
  transcribe,
  VOICE_PROMPT,
  VOICE_RESERVE_USD_PER_MINUTE,
  voiceStatus,
  type VoiceDeps,
} from "../../../src/features/serve/voice.ts";
import { startFakeStt, sttError, sttText, type FakeStt } from "../../fakes/openrouter-stt.ts";
import { fakeSecrets } from "../../helpers.ts";
import { writeFileSync } from "node:fs";
import { openWikiDb } from "../../../src/features/wiki/db.ts";
import { agentDb, NOW } from "../agent/db-fixture.ts";
import { recordedLog } from "./fixture.ts";

const KEY = "key-now";
/** 1,500 bytes of audio, as base64. */
const AUDIO = Buffer.alloc(1_500, 7).toString("base64");

const fakes: FakeStt[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});

const ON = CONFIG_TEMPLATE.replace(
  "[providers.openrouter]\nenabled = false",
  "[providers.openrouter]\nenabled = true",
);

function configOf(text: string): TarsConfig {
  const r = parseConfig(Bun.TOML.parse(text));
  expect(r.problems).toEqual([]);
  return r.config;
}

async function setup(opts: { config?: string; key?: boolean; timeoutMs?: number } = {}) {
  const fake = startFakeStt();
  fakes.push(fake);
  const { db, paths } = await agentDb();
  const log = recordedLog();
  const config = configOf(opts.config ?? ON);
  const deps: VoiceDeps = {
    db,
    paths,
    env: { TARS_E2E_OPENROUTER_BASE_URL: fake.url },
    secrets: fakeSecrets(opts.key === false ? {} : { "llm:openrouter": KEY }),
    log,
    config: async () => config,
    now: () => NOW.getTime(),
    warn: () => undefined,
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  };
  const cfg = config.providers.openrouter;
  if (cfg === undefined) throw new Error("no openrouter");
  return { fake, db, deps, log, cfg };
}

const req = { audio: AUDIO, format: "webm" as const, durationMs: 6_000, convId: "" };
const rows = (db: Database) =>
  db
    .query("SELECT turn_id, conv_id, provider, model, state, cost_usd, cost_source FROM usage")
    .all();
const never = new AbortController().signal;

describe("transcribe", () => {
  test("T130(a)(b) sends the audio as OpenRouter's JSON form and books usage.cost with no turn", async () => {
    const { fake, db, deps } = await setup();
    fake.reply(sttText("  請幫我跑 git status  ", 0.00042));
    const out = await transcribe(deps, { ...req, convId: "conv-1" }, never);
    expect(out).toEqual({ ok: true, text: "請幫我跑 git status", costUsd: 0.00042 });
    expect(fake.requests).toHaveLength(1);
    const sent = fake.requests[0];
    expect(sent?.path).toBe("/audio/transcriptions");
    expect(sent?.authorization).toBe(`Bearer ${KEY}`);
    expect(sent?.body).toEqual({
      model: "openai/gpt-4o-transcribe",
      input_audio: { data: AUDIO, format: "webm" },
      prompt: VOICE_PROMPT,
      provider: { data_collection: "deny" },
    });
    expect(VOICE_PROMPT).toBe(
      "以下是繁體中文的口述，可能夾雜英文指令、程式名稱與檔名，例如 git、tars、README.md。中文用繁體字輸出；英文照原字輸出，不翻譯、不改大小寫。",
    );
    expect(rows(db)).toEqual([
      {
        turn_id: null,
        conv_id: "conv-1",
        provider: "openrouter",
        model: "openai/gpt-4o-transcribe",
        state: "final",
        cost_usd: 0.00042,
        cost_source: "provider",
      },
    ]);
  });

  test("T130(h) [voice] sets the model and the language", async () => {
    const { fake, deps } = await setup({
      config: `${ON}\n`
        .replace('model = "openai/gpt-4o-transcribe"', 'model = "openai/whisper-large-v3"\n')
        .replace('language = ""', 'language = "zh"'),
    });
    fake.reply(sttText("好", 0.0001));
    await transcribe(deps, { ...req, format: "m4a" }, never);
    expect(fake.requests[0]?.body).toMatchObject({
      model: "openai/whisper-large-v3",
      language: "zh",
      input_audio: { format: "m4a" },
    });
  });

  test("T130(c) no usage.cost: the reservation stays as the estimate", async () => {
    const { fake, db, deps, log } = await setup();
    fake.reply(sttText("好"));
    const out = await transcribe(deps, req, never);
    const reserve = (6_000 / 60_000) * VOICE_RESERVE_USD_PER_MINUTE;
    expect(out).toEqual({ ok: true, text: "好", costUsd: reserve });
    expect(rows(db)).toMatchObject([
      { state: "estimated", cost_usd: reserve, cost_source: "estimate" },
    ]);
    expect(log.lines).toContainEqual({
      event: "voice",
      fields: { state: "estimated", costUsd: reserve, voice: "no_cost" },
    });
  });

  test("an empty answer is ok with no text: the service heard nothing", async () => {
    const { fake, deps } = await setup();
    fake.reply(sttText("   ", 0.0001));
    expect(await transcribe(deps, req, never)).toEqual({ ok: true, text: "", costUsd: 0.0001 });
  });

  test.each([
    [401, "auth"],
    [402, "credits"],
    [413, "too_large"],
    [429, "rate_limit"],
    [502, "upstream"],
    [529, "upstream"],
    [504, "timeout"],
    [524, "timeout"],
  ] as const)(
    "T130(c)(e) HTTP %i before any answer is %s, charged nothing",
    async (status, reason) => {
      const { fake, db, deps } = await setup();
      fake.reply(sttError(status));
      expect(await transcribe(deps, req, never)).toEqual({ ok: false, reason, costUsd: 0 });
      expect(rows(db)).toMatchObject([{ state: "voided", cost_usd: 0, cost_source: "none" }]);
    },
  );

  test("T130(e) a 400 says the provider's words, the key and token-like runs taken out", async () => {
    const { fake, deps } = await setup();
    // Built at run time: a literal this shape is what gitleaks flags in a public repo.
    const token = "req" + "0123456789abcdefXYZ";
    fake.reply(sttError(400, `Unsupported audio format webm for ${KEY} (${token})`));
    expect(await transcribe(deps, req, never)).toEqual({
      ok: false,
      reason: "rejected",
      detail: "Unsupported audio format webm for [金鑰已遮蔽] ([已遮蔽])",
      costUsd: 0,
    });
  });

  test("T130(e) no upstream under the data policy: the chat's own sentence", async () => {
    const { fake, deps } = await setup();
    fake.reply(sttError(404, "No endpoints found matching your data policy"));
    const out = await transcribe(deps, req, never);
    expect(out).toMatchObject({ ok: false, reason: "data_policy" });
    expect(out.ok ? "" : out.detail).toContain("資料政策");
  });

  test("a 200 that is not a transcription keeps the reservation: it may have run", async () => {
    const { fake, db, deps } = await setup();
    fake.reply({ raw: "<html>" }, { body: { nothing: true } });
    expect(await transcribe(deps, req, never)).toMatchObject({ ok: false, reason: "bad_response" });
    expect(await transcribe(deps, req, never)).toMatchObject({ ok: false, reason: "bad_response" });
    expect(rows(db)).toMatchObject([{ state: "estimated" }, { state: "estimated" }]);
  });

  test("no answer in time is timeout, the reservation kept", async () => {
    const { fake, db, deps } = await setup({ timeoutMs: 50 });
    fake.reply({ hang: true });
    expect(await transcribe(deps, req, never)).toMatchObject({ ok: false, reason: "timeout" });
    expect(rows(db)).toMatchObject([{ state: "estimated" }]);
  });

  test("a connection that fails is connection, the reservation kept", async () => {
    const { fake, db, deps } = await setup();
    fake.stop();
    expect(await transcribe(deps, req, never)).toMatchObject({ ok: false, reason: "connection" });
    expect(rows(db)).toMatchObject([{ state: "estimated" }]);
  });

  test("T130(g) too few bytes is no_audio and sends nothing", async () => {
    const { fake, db, deps } = await setup();
    const tiny = Buffer.alloc(900).toString("base64");
    expect(await transcribe(deps, { ...req, audio: tiny }, never)).toEqual({
      ok: false,
      reason: "no_audio",
    });
    expect(fake.requests).toEqual([]);
    expect(rows(db)).toEqual([]);
  });

  test("OpenRouter off or no key: refused before anything is sent or booked", async () => {
    const off = await setup({ config: CONFIG_TEMPLATE });
    expect(await transcribe(off.deps, req, never)).toEqual({ ok: false, reason: "not_configured" });
    const nokey = await setup({ key: false });
    expect(await transcribe(nokey.deps, req, never)).toEqual({ ok: false, reason: "no_key" });
    expect([...off.fake.requests, ...nokey.fake.requests]).toEqual([]);
    expect([...rows(off.db), ...rows(nokey.db)]).toEqual([]);
  });

  test("T130(d) the caps: past the daily cap or the stop line, refused before sending", async () => {
    // OpenRouter's stop line (9.5) is below the template's daily cap: the cap is lowered.
    const daily = await setup({
      config: ON.replace(
        /(\[providers\.openrouter\][^[]*?)daily_cap_usd = 10/,
        "$1daily_cap_usd = 1",
      ),
    });
    expect(daily.cfg.daily_cap_usd).toBe(1);
    // Today's spend already at the cap, less than one reservation left.
    const reserve = (6_000 / 60_000) * VOICE_RESERVE_USD_PER_MINUTE;
    daily.db.run(
      `INSERT INTO usage (turn_id, conv_id, step, attempt, provider, model, state, reserved_usd,
         max_tokens, cost_usd, cost_source, price, at, day, month)
       VALUES (NULL, '', 0, 1, 'openrouter', 'v', 'final', 0, 0, ?, 'provider', '{}', ?, ?, ?)`,
      [daily.cfg.daily_cap_usd - reserve / 2, NOW.getTime(), "2026-11-19", "2026-11"],
    );
    expect(await transcribe(daily.deps, req, never)).toEqual({ ok: false, reason: "daily_cap" });
    expect(daily.fake.requests).toEqual([]);
    const stop = await setup();
    stop.db.run(
      "INSERT INTO adjustments (provider, at, month, spent_usd, usage_upto, usage_pending) VALUES ('openrouter', 1, '2026-11', ?, 0, '[]')",
      [stop.cfg.quota_usd * stop.cfg.stop_ratio],
    );
    expect(await transcribe(stop.deps, req, never)).toEqual({
      ok: false,
      reason: "budget_stopped",
    });
  });

  test("T130(d) the booked row counts toward the caps and today's spend", async () => {
    const { fake, db, deps, cfg } = await setup();
    fake.reply(sttText("好", 0.25));
    await transcribe(deps, req, never);
    expect(spent(db, "openrouter", cfg, NOW)).toBe(0.25);
    expect(spentToday(db, "openrouter", NOW)).toBe(0.25);
  });
});

/** One finished usage row of `usd` on `day`, in agent.db or (no turn to point at) wiki.db. */
const SPEND = `INSERT INTO usage (turn_id, conv_id, step, attempt, provider, model, state,
  reserved_usd, max_tokens, cost_usd, cost_source, price, at, day, month)
  VALUES (?, '', 0, 1, 'openrouter', 'v', 'final', 0, 0, ?, 'provider', '{}', ?, ?, ?)`;
const spend = (db: Database, turnId: string | null, usd: number, day: string) =>
  db.run(SPEND, [turnId, usd, NOW.getTime() - 1, day, day.slice(0, 7)]);

describe("transcribe and the wiki's spend", () => {
  const reserve = (6_000 / 60_000) * VOICE_RESERVE_USD_PER_MINUTE;
  const TODAY = "2026-11-19";
  test.each([
    // The stop line is 9.5; both spends are from earlier days, so today's cap is far off.
    ["budget_stopped", ON, "2026-11-01", 5, 9.5 - 5 - reserve / 2],
    // The daily cap lowered to 1, below the stop line: today's spend is what is near it.
    [
      "daily_cap",
      ON.replace(/(\[providers\.openrouter\][^[]*?)daily_cap_usd = 10/, "$1daily_cap_usd = 1"),
      TODAY,
      0.5,
      1 - 0.5 - reserve / 2,
    ],
  ] as const)(
    "T130(k) the wiki's spend and agent.db's together are one reservation short: %s, nothing sent",
    async (reason, config, day, wikiUsd, agentUsd) => {
      const { fake, db, deps, cfg } = await setup({ config });
      if (reason === "daily_cap") expect(cfg.daily_cap_usd).toBe(1);
      spend(db, null, agentUsd, day);
      const wiki = await openWikiDb(deps.paths);
      // wiki.db's usage points at its own turns; none is needed for the sum.
      wiki.run("PRAGMA foreign_keys=OFF");
      spend(wiki, "w", wikiUsd, day);
      expect(await transcribe(deps, req, never)).toEqual({ ok: false, reason });
      expect(fake.requests).toHaveLength(0);
      expect(db.query("SELECT COUNT(*) AS n FROM usage WHERE state = 'reserved'").get()).toEqual({
        n: 0,
      });
      // Without the wiki's row the same request goes through.
      wiki.run("DELETE FROM usage");
      wiki.close();
      fake.reply(sttText("好", 0.001));
      expect(await transcribe(deps, req, never)).toMatchObject({ ok: true });
      expect(fake.requests).toHaveLength(1);
    },
  );

  test.each([
    ["a damaged file", "corrupt"],
    ["one a newer tars made", "newer"],
  ] as const)(
    "T130(l) wiki.db cannot be read (%s): budget_unreadable, nothing reserved or sent",
    async (_, kind) => {
      const { fake, db, deps } = await setup();
      if (kind === "corrupt") writeFileSync(deps.paths.wikiDb, Buffer.alloc(4096, 0x5a));
      else {
        const wiki = await openWikiDb(deps.paths);
        wiki.run("UPDATE meta SET value = '999' WHERE key = 'schema_version'");
        wiki.close();
      }
      expect(await transcribe(deps, req, never)).toEqual({
        ok: false,
        reason: "budget_unreadable",
      });
      expect(fake.requests).toHaveLength(0);
      expect(rows(db)).toEqual([]);
    },
  );
});

describe("voiceStatus", () => {
  test("ready only with OpenRouter on and its key", async () => {
    const secrets = fakeSecrets({ "llm:openrouter": KEY });
    expect(await voiceStatus(configOf(ON), secrets)).toEqual({ ready: true });
    expect(await voiceStatus(configOf(CONFIG_TEMPLATE), secrets)).toEqual({
      ready: false,
      reason: "not_configured",
    });
    expect(await voiceStatus(configOf(ON), fakeSecrets())).toEqual({
      ready: false,
      reason: "no_key",
    });
  });
});
