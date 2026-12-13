import type { Database } from "bun:sqlite";
import type { Provider } from "../../core/secrets.ts";
import { utcDay, type Price, type ResolvedModel } from "./catalog.ts";
import type { Limits, ProviderConfig } from "./config.ts";
import { estimateTokens } from "./bytes.ts";
import {
  totalInputTokens,
  type BudgetReason,
  type CacheTtl,
  type InputUsage,
  type TurnKind,
  type Usage,
} from "./types.ts";

// Everything here is computed from the database at the time asked; nothing is kept in memory,
// so a `tars cost adjust` from another terminal counts at the next reservation.

const MIN_OUTPUT = 1024;
const SAFETY = 1.2;

export type UsageState = "reserved" | "final" | "estimated" | "voided";

/** The price snapshot a usage row keeps, so its cost can be redone from the row alone. */
export interface PriceSnapshot extends Price {
  readonly pricedAt: string;
  readonly cacheTtl: CacheTtl;
}

const month = (now: Date) => utcDay(now).slice(0, 7);
const sum = (db: Database, sql: string, ...params: (string | number)[]) =>
  (
    db.query(`SELECT COALESCE(SUM(cost_usd), 0) AS s FROM usage WHERE ${sql}`).get(...params) as {
      s: number;
    }
  ).s;

/**
 * This period's spend: the last adjustment plus usage it does not cover, or all usage (+ prior
 * spend). One read transaction, so the schema probe and both tables come from the same snapshot;
 * inside a caller's transaction Bun makes it a savepoint.
 */
export const spent = (db: Database, provider: Provider, cfg: ProviderConfig, now: Date): number =>
  db.transaction(() => readSpent(db, provider, cfg, now)).deferred();

export interface Adjustment {
  readonly spentUsd: number;
  readonly at: number;
  /** null on a version 1 database, whose adjustment covers usage by time. */
  readonly usageUpto: number | null;
  readonly usagePending: readonly number[];
}

const scopeOf = (provider: Provider, cfg: ProviderConfig, now: Date) =>
  cfg.period === "utc-month"
    ? { scope: "provider = ?1 AND month = ?2", params: [provider, month(now)] }
    : { scope: "provider = ?1", params: [provider] };

/** The period's last `tars cost adjust`, or null. */
export function latestAdjustment(
  db: Database,
  provider: Provider,
  cfg: ProviderConfig,
  now: Date,
): Adjustment | null {
  const { scope, params } = scopeOf(provider, cfg, now);
  // A reader never migrates, so it may see version 1.
  const v1 =
    db.query("SELECT 1 FROM pragma_table_info('adjustments') WHERE name = 'usage_upto'").get() ===
    null;
  const adj = db
    .query(
      `SELECT spent_usd, at${v1 ? "" : ", usage_upto, usage_pending"} FROM adjustments
       WHERE ${scope} ORDER BY id DESC LIMIT 1`,
    )
    .get(...params) as {
    spent_usd: number;
    at: number;
    usage_upto?: number;
    usage_pending?: string;
  } | null;
  if (adj === null) return null;
  return {
    spentUsd: adj.spent_usd,
    at: adj.at,
    usageUpto: adj.usage_upto ?? null,
    usagePending: JSON.parse(adj.usage_pending ?? "[]") as number[],
  };
}

function readSpent(db: Database, provider: Provider, cfg: ProviderConfig, now: Date): number {
  const { scope, params } = scopeOf(provider, cfg, now);
  const adj = latestAdjustment(db, provider, cfg, now);
  if (adj === null)
    return sum(db, scope, ...params) + (cfg.period === "utc-month" ? 0 : cfg.prior_spend_usd);
  return adj.usageUpto === null
    ? adj.spentUsd + sum(db, `${scope} AND at > ?${params.length + 1}`, ...params, adj.at)
    : adj.spentUsd +
        uncovered(db, scope, params, { upto: adj.usageUpto, pending: adj.usagePending });
}

/** What an adjustment covers: every usage row up to `upto` except those in `pending`. */
export interface UsageBoundary {
  readonly upto: number;
  readonly pending: readonly number[];
}

/** The rows recorded so far, less those still reserved: a request in flight is on no bill yet. */
export function usageBoundary(db: Database, provider: Provider): UsageBoundary {
  return db
    .transaction(() => {
      const { upto } = db.query("SELECT COALESCE(MAX(id), 0) AS upto FROM usage").get() as {
        upto: number;
      };
      const pending = db
        .query("SELECT id FROM usage WHERE provider = ? AND state = 'reserved'")
        .all(provider) as { id: number }[];
      return { upto, pending: pending.map((r) => r.id) };
    })
    .deferred();
}

/** The cost of the period's rows a boundary does not cover; they count on top of its figure. */
const uncovered = (db: Database, scope: string, params: (string | number)[], b: UsageBoundary) =>
  sum(
    db,
    `${scope} AND (id > ?${params.length + 1} OR id IN (SELECT value FROM json_each(?${params.length + 2})))`,
    ...params,
    b.upto,
    JSON.stringify(b.pending),
  );

/** The period's spend once an adjustment to `spentUsd` with boundary `b` is written. */
export function spentAfterAdjust(
  db: Database,
  provider: Provider,
  cfg: ProviderConfig,
  now: Date,
  spentUsd: number,
  b: UsageBoundary,
): number {
  const { scope, params } = scopeOf(provider, cfg, now);
  return spentUsd + uncovered(db, scope, params, b);
}

/** Today's (UTC) usage; an adjustment corrects the period's total, not any one day. */
export const spentToday = (db: Database, provider: Provider, now: Date) =>
  sum(db, "provider = ? AND day = ?", provider, utcDay(now));

export const turnSpent = (db: Database, turnId: string) => sum(db, "turn_id = ?", turnId);
export const usageCost = (db: Database, usageId: number) => sum(db, "id = ?", usageId);

/**
 * Input tokens for the next request. With a measured total from the last request under the same
 * prefix, that plus the new bytes; without one (a new or just-compacted conversation, or a
 * changed prefix) the whole prompt's bytes.
 */
export function estimateInput(s: {
  fullBytes: number;
  newBytes: number;
  lastTotal: number;
}): number {
  const base =
    s.lastTotal > 0 ? s.lastTotal + estimateTokens(s.newBytes) : estimateTokens(s.fullBytes);
  return Math.ceil(base * SAFETY);
}

export const cacheWritePrice = (price: Price, ttl: CacheTtl) =>
  ttl === "1h" ? (price.cacheWrite1h ?? price.cacheWrite) : price.cacheWrite;

export const effectiveWindow = (model: ResolvedModel, limits: Limits) =>
  Math.min(model.contextWindow, limits.max_input_tokens);

/** Spend recorded in another database (wiki.db) against the same provider. */
export interface OtherSpend {
  readonly period: number;
  readonly today: number;
}

export interface ReserveInput<X extends string = never> {
  readonly db: Database;
  readonly provider: ProviderConfig;
  readonly limits: Limits;
  readonly model: ResolvedModel;
  readonly estInput: number;
  readonly turnId: string | undefined;
  readonly turnKind: TurnKind | "sync";
  /** Upper bound on the output, before the budget lowers it. */
  readonly maxOutput: number;
  readonly now: Date;
  /** Added to what the provider's two caps see as spent. Absent: 0. */
  readonly other?: OtherSpend;
  /** The caller's own caps: the reason each one gives, and what is left under it. */
  readonly extraCaps?: readonly (readonly [X, number])[];
  /** true: refuse rather than lower maxOutput, since a cut-off answer is of no use. */
  readonly exactOutput?: boolean;
}

export type Reservation<X extends string = never> =
  | {
      readonly ok: true;
      readonly maxTokens: number;
      readonly inputUsd: number;
      readonly capped: boolean;
    }
  | { readonly ok: false; readonly reason: BudgetReason | X };

/**
 * Prices the next request before it is sent. Input still in a warm cache is priced at the read
 * rate; the rest at the dearer of input and cache write. The output limit shrinks to what the
 * tightest of the three budgets can pay, instead of refusing outright. A compaction request, in
 * its own turn or inside a chat turn, is not held to the per-turn cap: it happens when the context
 * is nearly full, and refusing it would leave the conversation too long to continue and too dear
 * to shorten; a sync job is not held to it either, as each is one request.
 */
export function reserve<X extends string = never>(r: ReserveInput<X>): Reservation<X> {
  const { limits, model, provider: cfg, now } = r;
  const price = model.price;
  const inputUsd =
    (r.estInput * Math.max(price.input, cacheWritePrice(price, limits.cache_ttl))) / 1e6;
  const other = r.other ?? { period: 0, today: 0 };
  const caps: (readonly [BudgetReason | X, number])[] = [
    [
      "budget_stopped",
      cfg.quota_usd * cfg.stop_ratio - (spent(r.db, model.provider, cfg, now) + other.period),
    ],
    ["daily_cap", cfg.daily_cap_usd - (spentToday(r.db, model.provider, now) + other.today)],
    ...(r.extraCaps ?? []),
  ];
  if (r.turnKind === "chat")
    caps.push([
      "turn_cap",
      limits.turn_cap_usd - (r.turnId === undefined ? 0 : turnSpent(r.db, r.turnId)),
    ]);
  const [tightest, room] = caps.reduce((a, b) => (b[1] < a[1] ? b : a));
  const headroom = room - inputUsd;
  const affordable =
    price.output > 0 ? Math.floor((headroom * 1e6) / price.output) : headroom >= 0 ? Infinity : -1;
  if (affordable < (r.exactOutput === true ? r.maxOutput : MIN_OUTPUT))
    return { ok: false, reason: tightest };
  const maxTokens = Math.min(r.maxOutput, affordable);
  return { ok: true, maxTokens, inputUsd, capped: maxTokens < r.maxOutput };
}

export function insertReserved(
  db: Database,
  u: {
    turnId: string;
    convId: string;
    step: number;
    attempt: number;
    model: ResolvedModel;
    cacheTtl: CacheTtl;
    maxTokens: number;
    inputUsd: number;
    now: Date;
  },
): number {
  const reserved = u.inputUsd + (u.maxTokens * u.model.price.output) / 1e6;
  const snapshot: PriceSnapshot = {
    ...u.model.price,
    pricedAt: u.model.pricedAt,
    cacheTtl: u.cacheTtl,
  };
  const insert = db.query(
    `INSERT INTO usage (turn_id, conv_id, step, attempt, provider, model, state, reserved_usd,
         max_tokens, cost_usd, cost_source, price, at, day, month)
       VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, 'reserved', ?, ?, ?, ?) RETURNING id`,
  );
  return withTurnCost(db, u.turnId, () => {
    const row = insert.get(
      u.turnId,
      u.convId,
      u.step,
      u.attempt,
      u.model.provider,
      u.model.id,
      reserved,
      u.maxTokens,
      reserved,
      JSON.stringify(snapshot),
      u.now.getTime(),
      utcDay(u.now),
      month(u.now),
    ) as { id: number };
    return row.id;
  });
}

interface UsageRow {
  id: number;
  turn_id: string;
  conv_id: string;
  state: UsageState;
  reserved_usd: number;
  max_tokens: number;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  price: string;
  at: number;
}

const usageRow = (db: Database, id: number) =>
  db.query("SELECT * FROM usage WHERE id = ?").get(id) as UsageRow;

const inputUsd = (u: InputUsage, p: PriceSnapshot) =>
  (u.uncachedInputTokens * p.input +
    u.cacheWriteTokens * cacheWritePrice(p, p.cacheTtl) +
    u.cacheReadTokens * p.cacheRead) /
  1e6;

const rowInput = (r: UsageRow): InputUsage => ({
  uncachedInputTokens: r.uncached_input_tokens,
  cacheReadTokens: r.cache_read_tokens,
  cacheWriteTokens: r.cache_write_tokens,
});

/** turns.cost_usd always equals the sum of its usage rows. */
export function syncTurnCost(db: Database, turnId: string): void {
  db.run(
    "UPDATE turns SET cost_usd = (SELECT COALESCE(SUM(cost_usd), 0) FROM usage WHERE turn_id = ?1) WHERE id = ?1",
    [turnId],
  );
}

/** A usage write and the turn total it changes commit together or not at all. */
function withTurnCost<T>(db: Database, turnId: string, write: () => T): T {
  return db.transaction(() => {
    const out = write();
    syncTurnCost(db, turnId);
    return out;
  })();
}

/** start arrived: the input is known; the output stays at its reservation. */
export function recordStart(db: Database, usageId: number, usage: InputUsage): void {
  const row = usageRow(db, usageId);
  const price = JSON.parse(row.price) as PriceSnapshot;
  const cost = inputUsd(usage, price) + (row.max_tokens * price.output) / 1e6;
  withTurnCost(db, row.turn_id, () =>
    db.run(
      `UPDATE usage SET uncached_input_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?, cost_usd = ?
       WHERE id = ?`,
      [usage.uncachedInputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, cost, usageId],
    ),
  );
}

/**
 * end arrived: the row is final, priced by the table or by the provider's own figure. A chat
 * request also becomes the conversation's measured baseline; a summary request's input is not
 * the conversation's context, so compaction resets the baseline itself.
 */
export function recordEnd(
  db: Database,
  e: {
    usageId: number;
    usage: Usage;
    costUsd?: number;
    turnKind: TurnKind | "sync";
  },
): void {
  const row = usageRow(db, e.usageId);
  const price = JSON.parse(row.price) as PriceSnapshot;
  const table = inputUsd(e.usage, price) + (e.usage.outputTokens * price.output) / 1e6;
  const u = e.usage;
  withTurnCost(db, row.turn_id, () => {
    db.run(
      `UPDATE usage SET state = 'final', uncached_input_tokens = ?, cache_read_tokens = ?,
         cache_write_tokens = ?, output_tokens = ?, thinking_tokens = ?, cost_usd = ?, cost_source = ?
       WHERE id = ?`,
      [
        u.uncachedInputTokens,
        u.cacheReadTokens,
        u.cacheWriteTokens,
        u.outputTokens,
        u.thinkingTokens,
        e.costUsd ?? table,
        e.costUsd === undefined ? "table" : "provider",
        e.usageId,
      ],
    );
    if (e.turnKind === "chat")
      db.run("UPDATE conversations SET last_total_input_tokens = ? WHERE id = ?", [
        totalInputTokens(u),
        row.conv_id,
      ]);
  });
}

/**
 * A request that failed or was aborted. A provider that answered with a status before any
 * start refused it and charged nothing [unmeasured for the compatible endpoints]. Otherwise it
 * may have run: a known input is kept and the output is estimated from the text that arrived;
 * an unknown input stays at its reservation. Without a start the output counts as nothing,
 * unless the request reasoned and may have run.
 */
export function recordFailure(
  db: Database,
  f: {
    usageId: number;
    status?: number;
    receivedStart: boolean;
    textBytes: number;
    /** Did start report the input? Defaults to receivedStart, as Anthropic's always does. */
    inputKnown?: boolean;
    /** Did this request count as reasoning (consume decides)? */
    reasoning?: boolean;
    /** No start, but the upstream may have run it (ProviderError.mayHaveRun). */
    mayHaveRun?: boolean;
  },
): UsageState {
  if (f.status !== undefined && !f.receivedStart) {
    setEstimate(db, f.usageId, "voided", 0, 0);
    return "voided";
  }
  const row = usageRow(db, f.usageId);
  const price = JSON.parse(row.price) as PriceSnapshot;
  if (f.receivedStart && (f.inputKnown ?? f.receivedStart)) {
    const outputTokens = estimateTokens(f.textBytes);
    const cost = inputUsd(rowInput(row), price) + (outputTokens * price.output) / 1e6;
    setEstimate(db, f.usageId, "estimated", outputTokens, cost);
  } else if (f.receivedStart) unknownInput(db, f.usageId, f.textBytes, f.reasoning === true);
  // The rule settleEnd follows without usage: a reasoning request keeps its whole reservation.
  else if (f.mayHaveRun === true && f.reasoning === true)
    unknownInput(db, f.usageId, f.textBytes, true);
  else setEstimate(db, f.usageId, "estimated", 0, reservedInput(row, price));
  return "estimated";
}

/** A response that ended normally without reporting usage: costed as an unknown input. */
export function recordEstimatedEnd(
  db: Database,
  e: { usageId: number; textBytes: number; reasoning: boolean },
): void {
  unknownInput(db, e.usageId, e.textBytes, e.reasoning);
}

/** The input cost the reservation was sized with: the reserved amount less a full output. */
const reservedInput = (row: { reserved_usd: number; max_tokens: number }, price: PriceSnapshot) =>
  row.reserved_usd - (row.max_tokens * price.output) / 1e6;

/**
 * The input as reserved. The output from the text received, or, when the request reasoned, the
 * whole output limit: thinking may have used tokens the stream never showed, and the text
 * cannot tell how many.
 */
function unknownInput(db: Database, usageId: number, textBytes: number, reasoning: boolean) {
  const row = usageRow(db, usageId);
  const price = JSON.parse(row.price) as PriceSnapshot;
  const outputTokens = reasoning ? row.max_tokens : estimateTokens(textBytes);
  const cost = reservedInput(row, price) + (outputTokens * price.output) / 1e6;
  setEstimate(db, usageId, "estimated", outputTokens, cost);
}

function setEstimate(
  db: Database,
  usageId: number,
  state: "estimated" | "voided",
  outputTokens: number,
  cost: number,
) {
  const row = usageRow(db, usageId);
  withTurnCost(db, row.turn_id, () =>
    db.run(
      "UPDATE usage SET state = ?, output_tokens = ?, cost_usd = ?, cost_source = ? WHERE id = ?",
      [state, outputTokens, cost, state === "voided" ? "none" : "estimate", usageId],
    ),
  );
}

/** Reconcile: a reservation left becomes an estimate at its reserved amount, or its accrued cost. */
export function settleReserved(db: Database): string[] {
  const turns =
    // A voice session's reservation has no turn to sync; the UPDATE below still settles it.
    (
      db
        .query(
          "SELECT DISTINCT turn_id FROM usage WHERE state = 'reserved' AND turn_id IS NOT NULL",
        )
        .all() as { turn_id: string }[]
    ).map((r) => r.turn_id);
  db.run(
    `UPDATE usage SET state = 'estimated', cost_source = 'estimate',
       cost_usd = COALESCE(json_extract(price, '$.accruedUsd'), cost_usd)
     WHERE state = 'reserved'`,
  );
  for (const t of turns) syncTurnCost(db, t);
  return turns;
}

/**
 * After a dead process: reserved usage becomes estimated, and a running turn (a chat turn, or a
 * sync job) becomes interrupted with its total caught up to its usage rows.
 */
export function reconcileLedger(db: Database, now: Date): { usage: number; turns: number } {
  const usage = settleReserved(db).length;
  const running = db.query("SELECT id FROM turns WHERE state = 'running'").all() as {
    id: string;
  }[];
  for (const t of running) syncTurnCost(db, t.id);
  const turns = db.run(
    "UPDATE turns SET state = 'interrupted', ended_at = ? WHERE state = 'running'",
    [now.getTime()],
  ).changes;
  return { usage, turns };
}

/** Before a tool runs: the first budget line already reached, or null. */
export function limitReached(
  db: Database,
  s: {
    provider: Provider;
    cfg: ProviderConfig;
    limits: Limits;
    turnId: string;
    now: Date;
    other?: OtherSpend;
  },
): BudgetReason | null {
  const other = s.other ?? { period: 0, today: 0 };
  if (spent(db, s.provider, s.cfg, s.now) + other.period >= s.cfg.quota_usd * s.cfg.stop_ratio)
    return "budget_stopped";
  if (spentToday(db, s.provider, s.now) + other.today >= s.cfg.daily_cap_usd) return "daily_cap";
  if (turnSpent(db, s.turnId) >= s.limits.turn_cap_usd) return "turn_cap";
  return null;
}

/**
 * A voice session (serve/voice.ts) is billed per session, with no turn and no token price: it is
 * held to the provider's two caps with its longest session's estimate reserved up front, then
 * settled with the estimate for the audio it sent. The check and the reserved row commit in one
 * immediate transaction, so two pages at once cannot both pass on the same room.
 */
export function reserveVoice(
  db: Database,
  v: {
    provider: Provider;
    cfg: ProviderConfig;
    now: Date;
    reserveUsd: number;
    other: OtherSpend;
    /** "" for a page on a new conversation: no conversation exists yet. */
    convId: string;
    model: string;
    durationMs: number;
  },
): { ok: true; usageId: number } | { ok: false; reason: "budget_stopped" | "daily_cap" } {
  return db
    .transaction(() => {
      const period = spent(db, v.provider, v.cfg, v.now) + v.other.period;
      if (period + v.reserveUsd > v.cfg.quota_usd * v.cfg.stop_ratio)
        return { ok: false as const, reason: "budget_stopped" as const };
      if (spentToday(db, v.provider, v.now) + v.other.today + v.reserveUsd > v.cfg.daily_cap_usd)
        return { ok: false as const, reason: "daily_cap" as const };
      const row = db
        .query(
          `INSERT INTO usage (turn_id, conv_id, step, attempt, provider, model, state, reserved_usd,
             max_tokens, cost_usd, cost_source, price, at, day, month)
           VALUES (NULL, ?, 0, 1, ?, ?, 'reserved', ?, 0, ?, 'reserved', ?, ?, ?, ?) RETURNING id`,
        )
        .get(
          v.convId,
          v.provider,
          v.model,
          v.reserveUsd,
          v.reserveUsd,
          JSON.stringify({ kind: "voice", durationMs: v.durationMs, accruedUsd: 0 }),
          v.now.getTime(),
          utcDay(v.now),
          month(v.now),
        ) as { id: number };
      return { ok: true as const, usageId: row.id };
    })
    .immediate();
}

/**
 * The cost a voice session has run up so far, kept on its reservation for reconcile: a session
 * whose settleVoice failed, or whose process died, is booked at it instead of the reservation.
 */
export function accrueVoice(db: Database, usageId: number, costUsd: number): void {
  db.run(
    "UPDATE usage SET price = json_set(price, '$.accruedUsd', ?) WHERE id = ? AND state = 'reserved'",
    [costUsd, usageId],
  );
}

/**
 * The voice session's end. Gemini Live is priced by the minute and reports no cost, so the
 * figure is tars's estimate from the audio sent, with the tokens it reported if any. voided:
 * it never reached the model, so nothing was charged.
 */
export function settleVoice(
  db: Database,
  usageId: number,
  end:
    | {
        readonly kind: "estimated";
        readonly costUsd: number;
        readonly input?: number;
        readonly output?: number;
      }
    | { readonly kind: "voided" },
): number {
  if (end.kind === "voided")
    db.run("UPDATE usage SET state = 'voided', cost_usd = 0, cost_source = 'none' WHERE id = ?", [
      usageId,
    ]);
  else
    db.run(
      `UPDATE usage SET state = 'estimated', cost_usd = ?, cost_source = 'estimate',
         uncached_input_tokens = ?, output_tokens = ? WHERE id = ?`,
      [end.costUsd, end.input ?? 0, end.output ?? 0, usageId],
    );
  return usageCost(db, usageId);
}

export interface BudgetStatus {
  readonly provider: Provider;
  readonly period: ProviderConfig["period"];
  readonly spentUsd: number;
  readonly quotaUsd: number;
  readonly warnUsd: number;
  readonly stopUsd: number;
  readonly todayUsd: number;
  readonly dailyCapUsd: number;
  readonly state: "ok" | "warn" | "stopped";
}

/** db undefined: no database yet, so nothing spent. `other` is added to both sums. */
export function status(
  db: Database | undefined,
  provider: Provider,
  cfg: ProviderConfig,
  now: Date,
  other: OtherSpend = { period: 0, today: 0 },
): BudgetStatus {
  const spentUsd =
    other.period +
    (db === undefined
      ? cfg.period === "total"
        ? cfg.prior_spend_usd
        : 0
      : spent(db, provider, cfg, now));
  const warnUsd = cfg.quota_usd * cfg.warn_ratio;
  const stopUsd = cfg.quota_usd * cfg.stop_ratio;
  return {
    provider,
    period: cfg.period,
    spentUsd,
    quotaUsd: cfg.quota_usd,
    warnUsd,
    stopUsd,
    todayUsd: other.today + (db === undefined ? 0 : spentToday(db, provider, now)),
    dailyCapUsd: cfg.daily_cap_usd,
    state: spentUsd >= stopUsd ? "stopped" : spentUsd >= warnUsd ? "warn" : "ok",
  };
}

/**
 * "Up to now, this period's spend is `spentUsd`", from the provider's own bill. It covers the
 * rows inside `boundary`, by default every row recorded so far except those still reserved; the
 * rest keep counting on top of the figure. A caller whose figure was read earlier passes the
 * boundary it took before reading it.
 */
export function adjust(
  db: Database,
  provider: Provider,
  spentUsd: number,
  note: string | undefined,
  now: Date,
  boundary?: UsageBoundary,
): void {
  db.transaction(() => {
    const { upto, pending } = boundary ?? usageBoundary(db, provider);
    db.run(
      `INSERT INTO adjustments (provider, at, month, spent_usd, note, usage_upto, usage_pending)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [provider, now.getTime(), month(now), spentUsd, note ?? null, upto, JSON.stringify(pending)],
    );
  }).immediate();
}

export interface RecentRequest {
  readonly at: number;
  readonly model: string;
  readonly state: UsageState;
  readonly costUsd: number;
  readonly costSource: string;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly thinkingTokens: number;
}

export function recentRequests(db: Database | undefined, count: number): RecentRequest[] {
  if (db === undefined) return [];
  return db
    .query(
      `SELECT at, model, state, cost_usd AS costUsd, cost_source AS costSource,
         uncached_input_tokens AS uncachedInputTokens, cache_read_tokens AS cacheReadTokens,
         cache_write_tokens AS cacheWriteTokens, output_tokens AS outputTokens,
         thinking_tokens AS thinkingTokens
       FROM usage ORDER BY at DESC, id DESC LIMIT ?`,
    )
    .all(count) as RecentRequest[];
}
