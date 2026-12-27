import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  VOICE_CHUNK_BYTES,
  VOICE_SESSION_MS,
  type VoiceMode,
  VOICE_SAMPLE_RATE,
} from "@tars/protocol";
import {
  CONFIG_TEMPLATE,
  parseConfig,
  type TarsConfig,
} from "../../../src/features/agent/config.ts";
import { settleReserved, spent, spentToday } from "../../../src/features/agent/ledger.ts";
import {
  E2E_GEMINI_LIVE_VAR,
  failureOf,
  GEMINI_LIVE_PATH,
  openVoice,
  VOICE_PROMPT,
  VOICE_TIMING,
  VOICE_USD_PER_MINUTE,
  voiceStatus,
  type VoiceDeps,
  type VoiceEnd,
  type VoiceTiming,
} from "../../../src/features/serve/voice.ts";
import { openWikiDb } from "../../../src/features/wiki/db.ts";
import { live, startFakeLive, type FakeLive } from "../../fakes/gemini-live.ts";
import { fakeSecrets } from "../../helpers.ts";
import { agentDb, NOW } from "../agent/db-fixture.ts";
import { recordedLog } from "./fixture.ts";

const KEY = "AIzaFakeKey0123456789abcdefghij";
/** 100 ms of 16-bit mono PCM, as the page sends it. */
const CHUNK_BYTES = (VOICE_SAMPLE_RATE * 2) / 10;
const CHUNK = Buffer.alloc(CHUNK_BYTES, 1).toString("base64");
const usdFor = (chunks: number) => ((chunks * 0.1) / 60) * VOICE_USD_PER_MINUTE;
const aboutUsdFor = (chunks: number): number => expect.closeTo(usdFor(chunks), 15);
const RESERVE = 10 * VOICE_USD_PER_MINUTE;

const fakes: FakeLive[] = [];
afterEach(() => {
  for (const f of fakes.splice(0)) f.stop();
});

const ON = CONFIG_TEMPLATE.replace(
  "[providers.gemini]\nenabled = false",
  "[providers.gemini]\nenabled = true",
);

function configOf(text: string): TarsConfig {
  const r = parseConfig(Bun.TOML.parse(text));
  expect(r.problems).toEqual([]);
  return r.config;
}

interface Heard {
  ready: number;
  texts: string[];
  end: VoiceEnd | undefined;
}

async function setup(opts: { config?: string; key?: boolean; timing?: Partial<VoiceTiming> } = {}) {
  const fake = startFakeLive();
  fakes.push(fake);
  const { db, paths } = await agentDb();
  const log = recordedLog();
  const config = configOf(opts.config ?? ON);
  const deps: VoiceDeps = {
    db,
    paths,
    env: { [E2E_GEMINI_LIVE_VAR]: fake.url },
    secrets: fakeSecrets(opts.key === false ? {} : { "llm:gemini": KEY }),
    log,
    config: async () => config,
    now: () => NOW.getTime(),
    warn: () => undefined,
    timing: { flushMs: 20, ...opts.timing },
  };
  const cfg = config.providers.gemini;
  if (cfg === undefined) throw new Error("no gemini");
  const start = (mode: VoiceMode = "SMART", convId = "") => {
    const heard: Heard = { ready: 0, texts: [], end: undefined };
    const session = openVoice(
      deps,
      { mode, convId },
      {
        ready: () => void heard.ready++,
        text: (t) => void heard.texts.push(t),
        end: (e) => {
          if (heard.end !== undefined) throw new Error("end twice");
          heard.end = e;
        },
      },
    );
    return { session, heard };
  };
  const started = async (mode: VoiceMode = "SMART", convId = "") => {
    const s = start(mode, convId);
    await fake.until(() => s.heard.ready === 1);
    const conn = fake.conns.at(-1);
    if (conn === undefined) throw new Error("no connection");
    return { ...s, conn };
  };
  const ended = async (h: Heard) => {
    await fake.until(() => h.end !== undefined);
    return h.end;
  };
  return { fake, db, deps, log, cfg, start, started, ended };
}

const rows = (db: Database) =>
  db
    .query(
      "SELECT turn_id, conv_id, provider, model, state, cost_usd, cost_source, uncached_input_tokens, output_tokens FROM usage",
    )
    .all();

describe("a voice session", () => {
  test("setup names the model, the mode, the language and the prompt; the key only in the query", async () => {
    const { fake, started } = await setup();
    const { conn } = await started("VERBATIM");
    expect(conn.path).toBe(GEMINI_LIVE_PATH);
    expect(conn.key).toBe(KEY);
    expect(conn.setup()).toEqual({
      model: "models/gemini-3.5-transcribe-live",
      generationConfig: { responseModalities: ["TEXT"] },
      systemInstruction: { parts: [{ text: VOICE_PROMPT }] },
      inputAudioTranscription: { mode: "VERBATIM", languageCodes: ["zh-TW"] },
    });
    expect(JSON.stringify(conn.received)).not.toContain(KEY);
    expect(VOICE_PROMPT).toContain("優先使用繁體中文（台灣用字）輸出");
    expect(VOICE_PROMPT).toContain("不翻譯、不改大小寫");
    const smart = await started("SMART");
    expect(smart.conn.setup()).toMatchObject({
      inputAudioTranscription: { mode: "SMART", languageCodes: ["zh-TW"] },
    });
    expect(fake.conns).toHaveLength(2);
  });

  test("[voice] sets the model and the language", async () => {
    const { started } = await setup({
      config: ON.replace('model = "gemini-3.5-transcribe-live"', 'model = "gemini-live-x"').replace(
        'language = "zh-TW"',
        'language = "en-US"',
      ),
    });
    const { conn } = await started();
    expect(conn.setup()).toMatchObject({
      model: "models/gemini-live-x",
      inputAudioTranscription: { languageCodes: ["en-US"] },
    });
  });

  test("audio goes through as 16 kHz PCM; the text so far comes back, in Taiwan's Traditional characters", async () => {
    const { fake, started } = await setup();
    const { session, heard, conn } = await started();
    session.audio(CHUNK);
    session.audio(CHUNK);
    await fake.until(() => conn.audio().length === 2);
    expect(conn.received.at(-1)).toEqual({
      realtimeInput: { audio: { data: CHUNK, mimeType: "audio/pcm;rate=16000" } },
    });
    conn.send(live.interim("打开软件"));
    await fake.until(() => heard.texts.length === 1);
    expect(heard.texts).toEqual(["開啟軟體"]);
    conn.send(live.final("打开软件。"));
    conn.send(live.interim("运行 git status"));
    conn.send(live.final("打开软件，运行 git status。"));
    await fake.until(() => heard.texts.length === 4);
    expect(heard.texts.slice(1)).toEqual([
      "開啟軟體。",
      "開啟軟體。執行 git status",
      "開啟軟體，執行 git status。",
    ]);
  });

  test("VERBATIM: each inputTranscription is the next piece, joined with a space only between Latin words", async () => {
    const { fake, started } = await setup();
    const { heard, conn } = await started("VERBATIM");
    conn.send(live.final("請打開"));
    conn.send(live.final("README.md"));
    conn.send(live.final("then run"));
    conn.send(live.final("tests"));
    await fake.until(() => heard.texts.length === 4);
    expect(heard.texts.at(-1)).toBe("請開啟README.md then run tests");
  });

  test("stop: audioStreamEnd, the last words, then done with the text; booked at the estimate for the audio sent", async () => {
    const { fake, db, started, ended, log } = await setup({ timing: { flushMs: 200 } });
    const { session, heard, conn } = await started("SMART", "conv-1");
    for (let i = 0; i < 5; i++) session.audio(CHUNK);
    await fake.until(() => conn.audio().length === 5);
    conn.send(live.interim("午餐"));
    session.stop();
    await fake.until(() => conn.ended());
    session.audio(CHUNK);
    conn.send(live.final("午餐一百二十元"));
    conn.send(live.usage(150, 12));
    const end = await ended(heard);
    expect(end).toEqual({ state: "done", text: "午餐一百二十元", costUsd: usdFor(5) });
    expect(conn.audio()).toHaveLength(5);
    await fake.until(() => conn.closed !== undefined);
    expect(rows(db)).toEqual([
      {
        turn_id: null,
        conv_id: "conv-1",
        provider: "gemini",
        model: "gemini-3.5-transcribe-live",
        state: "estimated",
        cost_usd: usdFor(5),
        cost_source: "estimate",
        uncached_input_tokens: 150,
        output_tokens: 12,
      },
    ]);
    expect(JSON.stringify(log.lines)).not.toContain(KEY);
  });

  test("the interim left when it ends is kept: the last words are not lost", async () => {
    const { fake, started, ended } = await setup();
    const { session, heard, conn } = await started("VERBATIM");
    session.audio(CHUNK);
    conn.send(live.final("你好"));
    conn.send(live.interim("世界"));
    await fake.until(() => heard.texts.length === 2);
    session.stop();
    expect(await ended(heard)).toMatchObject({ state: "done", text: "你好世界" });
  });

  test.each(["SMART", "VERBATIM"] as const)(
    "%s: an empty final keeps what was confirmed and drops the interim, on screen and in voice.end",
    async (mode) => {
      const { fake, started, ended } = await setup();
      const { session, heard, conn } = await started(mode);
      session.audio(CHUNK);
      conn.send(live.final("已確定"));
      conn.send(live.interim("乙"));
      conn.send(live.final(""));
      await fake.until(() => heard.texts.length === 3);
      session.stop();
      expect(heard.texts).toEqual(["已確定", "已確定乙", "已確定"]);
      expect(await ended(heard)).toMatchObject({ state: "done", text: "已確定" });
    },
  );

  test("Chinese only: another language's text is not converted", async () => {
    const { fake, started } = await setup({
      config: ON.replace('language = "zh-TW"', 'language = "ja-JP"'),
    });
    const { heard, conn } = await started();
    conn.send(live.final("软件を開く"));
    await fake.until(() => heard.texts.length === 1);
    expect(heard.texts).toEqual(["软件を開く"]);
  });

  test("cmn-Hans-CN is Chinese too: converted to Taiwan's Traditional characters", async () => {
    const { fake, started } = await setup({
      config: ON.replace('language = "zh-TW"', 'language = "cmn-Hans-CN"'),
    });
    const { heard, conn } = await started();
    conn.send(live.final("打开软件"));
    await fake.until(() => heard.texts.length === 1);
    expect(heard.texts).toEqual(["開啟軟體"]);
  });

  test("text that carries the key reaches the page masked, in voice.text and voice.end", async () => {
    const { fake, started, ended } = await setup();
    const { session, heard, conn } = await started("VERBATIM");
    session.audio(CHUNK);
    conn.send(live.final(`金鑰 ${KEY}`));
    await fake.until(() => heard.texts.length === 1);
    conn.send(live.final(KEY.slice(0, 20)));
    conn.send(live.final(KEY.slice(20)));
    await fake.until(() => heard.texts.length === 3);
    session.stop();
    const end = await ended(heard);
    expect(end?.state).toBe("done");
    expect(JSON.stringify({ texts: heard.texts, end })).not.toContain(KEY);
    expect(end?.text).toBe("金鑰 [金鑰已遮蔽] [金鑰已遮蔽]");
  });

  test("a settlement the database refuses: failed local_error, the text kept; reconcile books the audio sent", async () => {
    const { fake, db, started, ended } = await setup();
    const { session, heard, conn } = await started();
    session.audio(CHUNK);
    await fake.until(() => conn.audio().length === 1);
    conn.send(live.final("記帳"));
    await fake.until(() => heard.texts.length === 1);
    db.run("PRAGMA query_only = ON");
    session.stop();
    expect(await ended(heard)).toEqual({ state: "failed", reason: "local_error", text: "記帳" });
    db.run("PRAGMA query_only = OFF");
    expect(rows(db)).toMatchObject([{ state: "reserved", cost_usd: RESERVE }]);
    settleReserved(db);
    expect(rows(db)).toMatchObject([{ state: "estimated", cost_usd: usdFor(1) }]);
  });

  test("a void the database refuses: reconcile books nothing", async () => {
    const { db, started, ended } = await setup();
    const { session, heard } = await started();
    db.run("PRAGMA query_only = ON");
    session.stop();
    expect(await ended(heard)).toMatchObject({ state: "failed", reason: "local_error" });
    db.run("PRAGMA query_only = OFF");
    settleReserved(db);
    expect(rows(db)).toMatchObject([{ state: "estimated", cost_usd: 0 }]);
  });

  test("after audioStreamEnd it waits 450 ms for the last words when Gemini does not close", async () => {
    const { fake, started, ended } = await setup({ timing: { flushMs: VOICE_TIMING.flushMs } });
    const { session, heard, conn } = await started();
    session.audio(CHUNK);
    await fake.until(() => conn.audio().length === 1);
    const from = performance.now();
    session.stop();
    expect(await ended(heard)).toMatchObject({ state: "done" });
    const waited = performance.now() - from;
    expect(waited).toBeGreaterThanOrEqual(440);
    expect(waited).toBeLessThan(900);
  });

  test("the reservation is ten minutes at the estimate, held while the session runs", async () => {
    const { db, cfg, started } = await setup();
    await started();
    expect(db.query("SELECT state, cost_usd FROM usage").all()).toEqual([
      { state: "reserved", cost_usd: RESERVE },
    ]);
    expect(spentToday(db, "gemini", NOW)).toBe(RESERVE);
    expect(spent(db, "gemini", cfg, NOW)).toBe(RESERVE);
  });

  test("stopped before Gemini answered: done with nothing, the socket closed, nothing charged", async () => {
    const { fake, db, start, ended } = await setup();
    fake.onSetup = "hang";
    const { session, heard } = start();
    await fake.until(() => fake.conns[0]?.setup() !== undefined);
    session.stop();
    expect(await ended(heard)).toEqual({ state: "done", text: "", costUsd: 0 });
    await fake.until(() => fake.conns[0]?.closed !== undefined);
    expect(heard.ready).toBe(0);
    expect(rows(db)).toMatchObject([{ state: "voided", cost_usd: 0 }]);
  });

  test("close (the page went away): Gemini's socket is closed at once, the audio booked", async () => {
    const { fake, db, started, ended } = await setup({ timing: { flushMs: 60_000 } });
    const { session, heard, conn } = await started();
    session.audio(CHUNK);
    await fake.until(() => conn.audio().length === 1);
    session.close();
    await fake.until(() => conn.closed !== undefined);
    expect(conn.ended()).toBe(false);
    expect((await ended(heard))?.costUsd).toBe(usdFor(1));
    expect(rows(db)).toMatchObject([{ state: "estimated", cost_usd: usdFor(1) }]);
  });

  test("no setupComplete in time is timeout; the session's length stops it by itself", async () => {
    const slow = await setup({ timing: { setupMs: 30 } });
    slow.fake.onSetup = "hang";
    const a = slow.start();
    expect(await slow.ended(a.heard)).toEqual({ state: "failed", reason: "timeout", costUsd: 0 });
    const long = await setup({ timing: { sessionMs: 50 } });
    const b = await long.started();
    b.session.audio(CHUNK);
    await long.fake.until(() => b.conn.ended());
    expect(await long.ended(b.heard)).toMatchObject({ state: "done", costUsd: usdFor(1) });
  });

  test("a refusal says why: the key and token-like runs are taken out of Google's words", async () => {
    const { fake, start, ended, log } = await setup();
    const token = ["abc123", "def456", "ghi789"].join("");
    fake.onSetup = {
      code: 1007,
      reason: `Request contains an invalid argument: ${KEY} token=${token}`,
    };
    const { heard } = start();
    const end = await ended(heard);
    expect(end).toMatchObject({ state: "failed", reason: "rejected", costUsd: 0 });
    expect(end?.detail).toContain("Request contains an invalid argument");
    expect(end?.detail).not.toContain(KEY);
    expect(end?.detail).not.toContain(token);
    expect(log.lines).toContainEqual({
      event: "voice",
      fields: { state: "closed", code: 1007, voice: "rejected" },
    });
    expect(JSON.stringify(log.lines)).not.toContain(KEY);
  });

  test("the text heard before a failure stays in voice.end", async () => {
    const { fake, started, ended } = await setup();
    const { session, heard, conn } = await started("VERBATIM");
    session.audio(CHUNK);
    conn.send(live.final("先說的"));
    await fake.until(() => heard.texts.length === 1);
    conn.close(1011, "Internal error encountered.");
    expect(await ended(heard)).toEqual({
      state: "failed",
      reason: "upstream",
      text: "先說的",
      costUsd: usdFor(1),
    });
  });

  // Router ruling #108 (#100 point 4): after stop, only a normal close is done; any other is
  // failed with failureOf's reason, and the text heard stays (review r8 appendix B).
  test.each([
    [1000, "", { state: "done" }],
    [1011, "Internal error encountered.", { state: "failed", reason: "upstream" }],
    [1011, "RESOURCE_EXHAUSTED", { state: "failed", reason: "rate_limit" }],
    [
      1007,
      "Request contains an invalid argument.",
      { state: "failed", reason: "rejected", detail: "Request contains an invalid argument." },
    ],
  ] as const)(
    "closed with %i %s after stop, while the last words were awaited: the text heard stays",
    async (code, why, end) => {
      const { fake, started, ended } = await setup({ timing: { flushMs: VOICE_TIMING.flushMs } });
      const { session, heard, conn } = await started("VERBATIM");
      session.audio(CHUNK);
      conn.send(live.final("先說的"));
      await fake.until(() => heard.texts.length === 1);
      session.stop();
      await fake.until(() => conn.ended());
      conn.close(code, why);
      expect(await ended(heard)).toEqual({ ...end, text: "先說的", costUsd: usdFor(1) });
    },
  );

  test("Gemini off or no key: refused before anything is sent or booked", async () => {
    const off = await setup({ config: CONFIG_TEMPLATE });
    const a = off.start();
    expect(await off.ended(a.heard)).toEqual({ state: "failed", reason: "not_configured" });
    const nokey = await setup({ key: false });
    const b = nokey.start();
    expect(await nokey.ended(b.heard)).toEqual({ state: "failed", reason: "no_key" });
    expect([...off.fake.conns, ...nokey.fake.conns]).toEqual([]);
    expect(rows(off.db)).toEqual([]);
    expect(rows(nokey.db)).toEqual([]);
  });

  test("the caps: past the daily cap or the stop line, refused before connecting", async () => {
    const { fake, db, cfg, start, ended } = await setup();
    db.run(
      `INSERT INTO usage (turn_id, conv_id, step, attempt, provider, model, state, reserved_usd,
         max_tokens, cost_usd, cost_source, price, at, day, month)
       VALUES (NULL, '', 0, 1, 'gemini', 'v', 'final', 0, 0, ?, 'provider', '{}', ?, ?, ?)`,
      [cfg.daily_cap_usd - RESERVE / 2, NOW.getTime(), "2026-11-19", "2026-11"],
    );
    const a = start();
    expect(await ended(a.heard)).toEqual({ state: "failed", reason: "daily_cap" });
    db.run("DELETE FROM usage");
    db.run(
      "INSERT INTO adjustments (provider, at, month, spent_usd, usage_upto, usage_pending) VALUES ('gemini', 1, '2026-11', ?, 0, '[]')",
      [cfg.quota_usd * cfg.stop_ratio],
    );
    const b = start();
    expect(await ended(b.heard)).toEqual({ state: "failed", reason: "budget_stopped" });
    expect(fake.conns).toEqual([]);
  });

  test("the wiki's spend counts: one reservation short is refused; an unreadable wiki.db is budget_unreadable", async () => {
    const { fake, db, deps, cfg, start, ended } = await setup();
    const wiki = await openWikiDb(deps.paths);
    wiki.run("PRAGMA foreign_keys=OFF");
    wiki.run(
      `INSERT INTO usage (turn_id, conv_id, step, attempt, provider, model, state, reserved_usd,
         max_tokens, cost_usd, cost_source, price, at, day, month)
       VALUES ('w', '', 0, 1, 'gemini', 'v', 'final', 0, 0, ?, 'provider', '{}', ?, ?, ?)`,
      [cfg.daily_cap_usd - RESERVE / 2, NOW.getTime() - 1, "2026-11-19", "2026-11"],
    );
    wiki.close();
    const a = start();
    expect(await ended(a.heard)).toEqual({ state: "failed", reason: "daily_cap" });
    writeFileSync(deps.paths.wikiDb, Buffer.alloc(4096, 0x5a));
    const b = start();
    expect(await ended(b.heard)).toEqual({ state: "failed", reason: "budget_unreadable" });
    expect(fake.conns).toEqual([]);
    expect(rows(db)).toEqual([]);
  });

  test("an e2e URL that is not loopback is refused: local_error, nothing sent", async () => {
    const { deps, start, ended, fake } = await setup();
    Object.assign(deps.env, { [E2E_GEMINI_LIVE_VAR]: "wss://example.com" });
    const { heard } = start();
    expect(await ended(heard)).toEqual({ state: "failed", reason: "local_error" });
    expect(fake.conns).toEqual([]);
  });
});

describe("failureOf", () => {
  test.each([
    [1007, "API key not valid. Please pass a valid API key.", "auth"],
    [1008, "Permission denied on resource", "auth"],
    [1011, "You exceeded your current quota", "rate_limit"],
    [1011, "RESOURCE_EXHAUSTED", "rate_limit"],
    [1011, "Deadline expired before operation could complete.", "timeout"],
    [1006, "", "connection"],
    [1007, "Request contains an invalid argument.", "rejected"],
    [1008, "models/x is not found for API version v1beta", "rejected"],
    [1011, "Internal error encountered.", "upstream"],
  ] as const)("%i %s: %s", (code, reason, want) => {
    expect(failureOf(code, reason)).toBe(want);
  });
});

describe("voiceStatus", () => {
  test("Gemini at an endpoint of the owner's: that key is not for Google", async () => {
    const config = configOf(ON);
    const gemini = { ...config.providers.gemini!, baseUrl: "https://llm.example.com/v1" };
    const own = { ...config, providers: { ...config.providers, gemini } };
    expect(await voiceStatus(own, fakeSecrets({ "llm:gemini": KEY }))).toEqual({
      ready: false,
      reason: "not_configured",
    });
  });

  test("ready only with Gemini on and its key", async () => {
    const secrets = fakeSecrets({ "llm:gemini": KEY });
    expect(await voiceStatus(configOf(ON), secrets)).toEqual({ ready: true });
    expect(await voiceStatus(configOf(CONFIG_TEMPLATE), secrets)).toEqual({
      ready: false,
      reason: "not_configured",
    });
    expect(await voiceStatus(configOf(ON), fakeSecrets({ "llm:openrouter": KEY }))).toEqual({
      ready: false,
      reason: "no_key",
    });
  });
});

describe("[voice]", () => {
  test("defaults to Gemini's transcription model and zh-TW; an OpenRouter slug or a bad code is refused", () => {
    expect(configOf(ON).voice).toEqual({ model: "gemini-3.5-transcribe-live", language: "zh-TW" });
    const r = parseConfig(
      Bun.TOML.parse(
        ON.replace(
          'model = "gemini-3.5-transcribe-live"',
          'model = "openai/gpt-4o-transcribe"',
        ).replace('language = "zh-TW"', 'language = "zh_TW"'),
      ),
    );
    expect(r.problems).toHaveLength(2);
  });
});

type Refuse = "reserve" | "first chunk" | "a middle chunk" | "settlement" | "nowhere";

describe("billing: each chunk's cost is written before Gemini gets it", () => {
  test.each([
    { refuse: "reserve", sent: 0, end: { state: "failed", reason: "budget_unreadable" }, row: [] },
    {
      refuse: "first chunk",
      sent: 0,
      end: { state: "failed", reason: "local_error", text: "記帳" },
      row: [{ state: "estimated", cost_usd: 0 }],
    },
    {
      refuse: "a middle chunk",
      sent: 2,
      end: { state: "failed", reason: "local_error", text: "記帳" },
      row: [{ state: "estimated", cost_usd: aboutUsdFor(2) }],
    },
    {
      refuse: "settlement",
      sent: 4,
      end: { state: "failed", reason: "local_error", text: "記帳" },
      row: [{ state: "estimated", cost_usd: aboutUsdFor(4) }],
    },
    {
      refuse: "nowhere",
      sent: 4,
      end: { state: "done", text: "記帳", costUsd: aboutUsdFor(4) },
      row: [{ state: "estimated", cost_usd: aboutUsdFor(4) }],
    },
  ] satisfies { refuse: Refuse; sent: number; end: VoiceEnd; row: object[] }[])(
    "refused from the $refuse: Gemini gets $sent chunks, the end and the row match them",
    async ({ refuse, sent, end, row }) => {
      const { fake, db, start, ended } = await setup();
      const readOnly = (on: boolean) => db.run(`PRAGMA query_only = ${on ? "ON" : "OFF"}`);
      if (refuse === "reserve") readOnly(true);
      const { session, heard } = start();
      if (refuse !== "reserve") {
        await fake.until(() => heard.ready === 1);
        const conn = fake.conns[0];
        if (conn === undefined) throw new Error("no connection");
        conn.send(live.final("记帐"));
        await fake.until(() => heard.texts.length === 1);
        for (let i = 0; i < 4; i++) {
          if ((refuse === "first chunk" && i === 0) || (refuse === "a middle chunk" && i === 2))
            readOnly(true);
          session.audio(CHUNK);
        }
        await fake.until(() => conn.audio().length === sent);
        if (refuse === "settlement") readOnly(true);
        session.stop();
      }
      expect(await ended(heard)).toEqual(end);
      expect(fake.conns.reduce((n, c) => n + c.audio().length, 0)).toBe(sent);
      readOnly(false);
      settleReserved(db);
      settleReserved(db);
      expect(db.query("SELECT state, cost_usd FROM usage").all()).toEqual(row);
    },
  );

  test("the process ends mid-session: reconcile, run twice, books the chunks Gemini got", async () => {
    const { fake, db, started } = await setup();
    const { session, conn } = await started();
    for (let i = 0; i < 3; i++) session.audio(CHUNK);
    await fake.until(() => conn.audio().length === 3);
    settleReserved(db);
    settleReserved(db);
    expect(db.query("SELECT state, cost_usd FROM usage").all()).toEqual([
      { state: "estimated", cost_usd: aboutUsdFor(3) },
    ]);
  });
});

const recorded = (mode: VoiceMode): unknown[] =>
  readFileSync(join(import.meta.dir, "../../fixtures/gemini-live", `${mode}.jsonl`), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as unknown);

const after = (head: string, tails: string[]) => tails.map((t) => head + t);
const SAID_1 = "明天下午三點開會。";
const sentence2 = (sixth: string) => [
  "禮拜三",
  "禮拜三。",
  "禮拜三，不對。",
  "禮拜三，不對。 是",
  "禮拜三，不對。 是 星期",
  sixth,
  "禮拜三，不對。是星期三 下午開",
  "禮拜三，不對。是星期三 下午 開會。",
  "禮拜三，不對。是星期三 下午開 會，請帶",
];
const SENTENCE_3 = ["記", "記得帶", "記得帶 筆電跟", "記得帶筆 電跟", "記得帶筆 電跟 檔案。"];

describe("text: Gemini Live's recorded messages, as the page sees them", () => {
  const smart2 = `${SAID_1}星期三下午開會，請帶資料。`;
  const verbatim2 = `${SAID_1}禮拜三，不對，是星期三下午開會，請帶資料。`;
  test.each<{ mode: VoiceMode; screen: string[]; end: string }>([
    {
      mode: "SMART",
      screen: [
        "明天",
        "明 天下 午",
        "明天下午 3 點",
        "明天下午 3點 開會。",
        "明天下午 3點開會。",
        SAID_1,
        ...after(SAID_1, [
          ...sentence2("禮拜三，不對。 是星期 三下"),
          "禮拜三，不對。是星期三 下午開會，請帶資料。",
        ]),
        smart2,
        ...after(smart2, [...SENTENCE_3, "記得帶筆 電跟 resume 檔案。"]),
        `${smart2}記得帶筆電跟相關檔案。`,
      ],
      end: `${smart2}記得帶筆電跟相關檔案。`,
    },
    {
      mode: "VERBATIM",
      screen: [
        "明天",
        "明 天 下 午",
        "明 天 下 午 3 點",
        "明 天 下 午 3 點 開 會 。",
        "明 天 下 午 3 點 開 會。",
        SAID_1,
        ...after(SAID_1, [
          ...sentence2("禮拜三，不對。是星期 三下"),
          "禮拜三，不對。是星期三下午開會，請 帶資料。",
          "禮拜三，不對。是星期三 下午開會，請帶資料。",
        ]),
        verbatim2,
        ...after(verbatim2, [...SENTENCE_3, "記得帶筆 電跟檔案。"]),
        `${verbatim2}記得帶筆電跟 React 檔案。`,
      ],
      end: `${verbatim2}記得帶筆電跟 React 檔案。`,
    },
  ])("$mode", async ({ mode, screen, end }) => {
    const { fake, started, ended } = await setup();
    const { session, heard, conn } = await started(mode);
    session.audio(CHUNK);
    for (const m of recorded(mode)) conn.send(m);
    await fake.until(() => heard.texts.length === screen.length);
    session.stop();
    expect(await ended(heard)).toMatchObject({ state: "done", text: end });
    expect(heard.texts).toEqual(screen);
  });

  test("a modelTurn is not shown; it is logged as skipped", async () => {
    const { fake, started, ended, log } = await setup();
    const { session, heard, conn } = await started("VERBATIM");
    conn.send(live.model("不該出現"));
    conn.send(live.final("對"));
    await fake.until(() => heard.texts.length === 1);
    session.stop();
    expect(await ended(heard)).toMatchObject({ state: "done", text: "對" });
    expect(heard.texts).toEqual(["對"]);
    expect(log.lines).toContainEqual({
      event: "voice",
      fields: { state: "skipped", provider: "gemini" },
    });
  });
});

describe("the audio limit: at most 600 s a session, never past the day's room", () => {
  const LARGEST = Buffer.alloc(VOICE_CHUNK_BYTES, 1).toString("base64");
  const TEN_MINUTES = ((VOICE_SESSION_MS / 1000) * VOICE_SAMPLE_RATE * 2) / VOICE_CHUNK_BYTES;
  const capped = ON.replaceAll("daily_cap_usd = 10", `daily_cap_usd = ${RESERVE}`);

  test.each([
    { name: "exactly 600 s", chunks: TEN_MINUTES, stopsItself: false },
    { name: "600 s and one chunk more", chunks: TEN_MINUTES + 1, stopsItself: true },
  ])(
    "$name: Gemini gets 600 s at most; the session ends done, booked within the day's cap",
    async ({ chunks, stopsItself }) => {
      const { fake, db, cfg, started, ended } = await setup({ config: capped });
      const { session, heard, conn } = await started();
      conn.send(live.final("十分鐘"));
      await fake.until(() => heard.texts.length === 1);
      for (let i = 0; i < chunks; i++) {
        session.audio(LARGEST);
        if (i % 100 === 0) await Bun.sleep(1);
      }
      await fake.until(() => conn.audio().length === TEN_MINUTES);
      await Bun.sleep(20);
      expect(conn.audio()).toHaveLength(TEN_MINUTES);
      expect(conn.ended()).toBe(stopsItself);
      if (!stopsItself) session.stop();
      expect(await ended(heard)).toEqual({ state: "done", text: "十分鐘", costUsd: RESERVE });
      expect(spentToday(db, "gemini", NOW)).toBeLessThanOrEqual(cfg.daily_cap_usd);
    },
  );

  test("the day's room is under ten minutes: refused before connecting, nothing booked", async () => {
    const { fake, db, start, ended } = await setup({
      config: ON.replaceAll("daily_cap_usd = 10", `daily_cap_usd = ${RESERVE - 0.0001}`),
    });
    const { heard } = start();
    expect(await ended(heard)).toEqual({ state: "failed", reason: "daily_cap" });
    expect(fake.conns).toEqual([]);
    expect(rows(db)).toEqual([]);
  });
});
