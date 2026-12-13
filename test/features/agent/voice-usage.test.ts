/**
 * A voice session's usage row has no turn (turn_id NULL, migration 12). Every reader of usage that
 * adds up money must count it: an INNER JOIN on turns would drop it. One test per kind of reader.
 */
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolvePaths } from "../../../src/core/paths.ts";
import { CONFIG_TEMPLATE } from "../../../src/features/agent/config.ts";
import { openDb } from "../../../src/features/agent/db.ts";
import {
  accrueVoice,
  limitReached,
  reconcileLedger,
  reserve,
  insertReserved,
  reserveVoice,
  settleReserved,
  settleVoice,
  spentToday,
  spent,
  spentAfterAdjust,
  usageBoundary,
} from "../../../src/features/agent/ledger.ts";
import { reconcileOpenRouter } from "../../../src/features/agent/openrouter-key.ts";
import { run } from "../../../src/main.ts";
import { tempHome, testDeps } from "../../helpers.ts";
import { agentDb, MODEL, NOW, PROVIDER, seedTurn } from "./db-fixture.ts";

const OPENROUTER = { ...MODEL, provider: "openrouter" as const };
const LIMITS = {
  turn_cap_usd: 1,
  max_requests_per_turn: 20,
  max_output_tokens: 16000,
  max_input_tokens: 200000,
  tool_result_bytes: 16384,
  approval_timeout_s: 600,
  price_warn_days: 30,
  price_refuse_days: 90,
  context_warn_ratio: 0.6,
  context_compact_ratio: 0.75,
  auto_compact: true,
  compact_keep_recent_tokens: 20000,
  compact_max_output_tokens: 4096,
  cache_ttl: "5m" as const,
};

/** A voice session's reservation, as serve/voice.ts writes it: caps wide enough to pass. */
function voiceReserved(db: Database, reserveUsd: number, convId = ""): number {
  const r = reserveVoice(db, {
    provider: "openrouter",
    cfg: { ...PROVIDER, quota_usd: 1e6, daily_cap_usd: 1e6 },
    now: NOW,
    reserveUsd,
    other: { period: 0, today: 0 },
    convId,
    model: "gemini-3.5-transcribe-live",
    durationMs: 600_000,
  });
  if (!r.ok) throw new Error(r.reason);
  return r.usageId;
}

function voiceRow(db: Database, usd: number, convId = ""): number {
  const id = voiceReserved(db, 0.09, convId);
  settleVoice(db, id, { kind: "estimated", costUsd: usd });
  return id;
}

const chatReserve = (db: Database, turnKind: "chat" | "sync", cfg = PROVIDER) =>
  reserve({
    db,
    provider: cfg,
    limits: LIMITS,
    model: OPENROUTER,
    estInput: 100,
    turnId: undefined,
    turnKind,
    maxOutput: 4096,
    now: NOW,
  });

describe("a voice session with no turn counts in", () => {
  test("T130(d) the period's spend, so the stop line (budget_stopped) refuses a chat request", async () => {
    const { db } = await agentDb();
    // A daily cap above the stop line, so the stop line is the one reached.
    const cfg = { ...PROVIDER, daily_cap_usd: 1000 };
    voiceRow(db, cfg.quota_usd * cfg.stop_ratio);
    expect(spent(db, "openrouter", cfg, NOW)).toBe(95);
    expect(chatReserve(db, "chat", cfg)).toEqual({ ok: false, reason: "budget_stopped" });
    const t = seedTurn(db);
    expect(
      limitReached(db, { provider: "openrouter", cfg, limits: LIMITS, turnId: t.turnId, now: NOW }),
    ).toBe("budget_stopped");
  });

  test("T130(d) today's spend, so the daily cap refuses a chat request", async () => {
    const { db } = await agentDb();
    voiceRow(db, PROVIDER.daily_cap_usd);
    expect(chatReserve(db, "chat")).toEqual({ ok: false, reason: "daily_cap" });
    const t = seedTurn(db);
    expect(
      limitReached(db, {
        provider: "openrouter",
        cfg: PROVIDER,
        limits: LIMITS,
        turnId: t.turnId,
        now: NOW,
      }),
    ).toBe("daily_cap");
  });

  test("a sync job's reservation (the wiki path), which reads the same books", async () => {
    const { db } = await agentDb();
    voiceRow(db, PROVIDER.daily_cap_usd);
    expect(chatReserve(db, "sync")).toEqual({ ok: false, reason: "daily_cap" });
  });

  test("OpenRouter's reconcile: in flight it counts on top of the key's figure, after it is covered", async () => {
    const { db } = await agentDb();
    const inFlight = voiceReserved(db, 0.5);
    const b = usageBoundary(db, "openrouter");
    expect(b.pending).toEqual([inFlight]);
    expect(spentAfterAdjust(db, "openrouter", PROVIDER, NOW, 2, b)).toBe(2.5);
    settleVoice(db, inFlight, { kind: "estimated", costUsd: 0.25 });
    // The key says 2 was used; the transcription in flight then is on top: 2.25 > 0.25 local.
    expect(reconcileOpenRouter(db, PROVIDER, { limit: 10, remaining: 8 }, NOW, b)).toEqual({
      kind: "raised",
      to: 2,
    });
    expect(spent(db, "openrouter", PROVIDER, NOW)).toBe(2.25);
    // A new boundary covers it: the next figure replaces it.
    const later = usageBoundary(db, "openrouter");
    expect(spentAfterAdjust(db, "openrouter", PROVIDER, NOW, 3, later)).toBe(3);
  });

  test("a start after a crash: a reservation left becomes the cost it accrued, with no turn to update", async () => {
    const { db } = await agentDb();
    const id = voiceReserved(db, 0.5);
    voiceReserved(db, 0.5);
    accrueVoice(db, id, 0.125);
    expect(reconcileLedger(db, NOW)).toEqual({ usage: 0, turns: 0 });
    expect(db.query("SELECT state, cost_usd FROM usage").all()).toEqual([
      { state: "estimated", cost_usd: 0.125 },
      { state: "estimated", cost_usd: 0 },
    ]);
    expect(spent(db, "openrouter", PROVIDER, NOW)).toBe(0.125);
  });

  test("tars cost: the provider's totals and the recent requests", async () => {
    const home = tempHome();
    const env = {
      HOME: home,
      TARS_DATA_DIR: join(home, "data"),
      XDG_CONFIG_HOME: join(home, "config"),
    };
    const paths = resolvePaths(env);
    mkdirSync(paths.config, { recursive: true });
    writeFileSync(paths.configFile, CONFIG_TEMPLATE);
    const db = await openDb(paths);
    voiceRow(db, 0.125);
    db.close();
    const deps = testDeps({ env });
    expect(await run(["cost", "--json"], deps)).toBe(0);
    const out = JSON.parse(deps.io.stdout.join("\n"));
    expect(
      out.providers.find((p: { provider: string }) => p.provider === "openrouter"),
    ).toMatchObject({ spentUsd: 0.125, todayUsd: 0.125 });
    expect(out.recent).toMatchObject([
      {
        model: "gemini-3.5-transcribe-live",
        state: "estimated",
        costUsd: 0.125,
        costSource: "estimate",
      },
    ]);
  });
});

describe("T130(i) a start after a crash", () => {
  test("a reservation from before accruedUsd (ded33a2's row) keeps its reserved amount, as ded33a2's reconcile did", async () => {
    const { db } = await agentDb();
    const id = voiceReserved(db, 0.09);
    db.run("UPDATE usage SET price = ? WHERE id = ?", [
      JSON.stringify({ kind: "voice", durationMs: 600_000 }),
      id,
    ]);
    settleReserved(db);
    settleReserved(db);
    expect(db.query("SELECT state, cost_usd, cost_source FROM usage").all()).toEqual([
      { state: "estimated", cost_usd: 0.09, cost_source: "estimate" },
    ]);
  });

  test("T130(i) a voice reservation and a turn's both settle as estimates; once only", async () => {
    const home = tempHome();
    const env = {
      HOME: home,
      TARS_DATA_DIR: join(home, "data"),
      XDG_CONFIG_HOME: join(home, "config"),
    };
    const paths = resolvePaths(env);
    mkdirSync(paths.config, { recursive: true });
    writeFileSync(paths.configFile, CONFIG_TEMPLATE);
    const db = await openDb(paths);
    const r = 0.375;
    const voice = voiceReserved(db, 0.5);
    accrueVoice(db, voice, r);
    const t = seedTurn(db);
    const chat = insertReserved(db, {
      turnId: t.turnId,
      convId: t.convId,
      step: 1,
      attempt: 1,
      model: OPENROUTER,
      cacheTtl: "5m",
      maxTokens: 1000,
      inputUsd: 0.125,
      now: NOW,
    });
    const chatUsd = (
      db.query("SELECT cost_usd FROM usage WHERE id = ?").get(chat) as { cost_usd: number }
    ).cost_usd;

    expect(reconcileLedger(db, NOW).usage).toBe(1);
    expect(
      db.query("SELECT id, turn_id IS NULL AS free, state, cost_usd, cost_source FROM usage").all(),
    ).toEqual([
      { id: voice, free: 1, state: "estimated", cost_usd: r, cost_source: "estimate" },
      { id: chat, free: 0, state: "estimated", cost_usd: chatUsd, cost_source: "estimate" },
    ]);
    expect(db.query("SELECT cost_usd FROM turns WHERE id = ?").get(t.turnId)).toEqual({
      cost_usd: chatUsd,
    });
    expect(usageBoundary(db, "openrouter").pending).toEqual([]);
    // r is what tips the daily cap: without it the turn's row alone stays under.
    const cfg = { ...PROVIDER, daily_cap_usd: r + chatUsd };
    expect(spentToday(db, "openrouter", NOW)).toBe(r + chatUsd);
    expect(
      limitReached(db, { provider: "openrouter", cfg, limits: LIMITS, turnId: t.turnId, now: NOW }),
    ).toBe("daily_cap");

    const changes = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    expect(settleReserved(db)).toEqual([]);
    expect(changes()).toBe(before);
    expect(spentToday(db, "openrouter", NOW)).toBe(r + chatUsd);
    db.close();

    const deps = testDeps({ env });
    expect(await run(["cost", "--json"], deps)).toBe(0);
    const out = JSON.parse(deps.io.stdout.join("\n"));
    expect(
      out.providers.find((p: { provider: string }) => p.provider === "openrouter"),
    ).toMatchObject({ todayUsd: r + chatUsd });
  });
});
