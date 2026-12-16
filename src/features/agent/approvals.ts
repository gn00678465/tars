import type { Database } from "bun:sqlite";
import { canonicalJson } from "../../core/canonical-json.ts";
import { sha256 } from "../../core/hash.ts";
import type { Frontend } from "./frontend.ts";
import { newId, toolCallKey } from "./store.ts";
import type { ScriptFields } from "./tars-tool.ts";
import {
  ALLOWLIST,
  type ApprovalFields,
  type ApprovalRecord,
  type ApprovalState,
  type McpApprovalFields,
  type McpFields,
} from "./types.ts";

/** What a card binds: the action as it will run, and the approval and conversation it is for. */
export const approvalHash = (
  a: { convId: string } & (
    | McpApprovalFields
    | {
        action?: "run_script";
        approvalId: string;
        argv: readonly string[];
        script: string;
        version: string;
      }
  ),
): string =>
  a.action === "mcp_call"
    ? sha256(
        canonicalJson({
          approvalId: a.approvalId,
          convId: a.convId,
          tool: "mcp_call",
          serverId: a.serverId,
          generation: a.generation,
          server: a.server,
          mcpTool: a.tool,
          arguments: a.arguments,
          toolsSha256: a.toolsSha256,
        }),
      )
    : sha256(
        canonicalJson({
          approvalId: a.approvalId,
          convId: a.convId,
          tool: "tars",
          argv: a.argv,
          script: a.script,
          version: a.version,
        }),
      );

export type CardFields = ScriptFields | McpFields;

/**
 * Records the pending approval and moves the call to pending_approval in one transaction,
 * before anyone is asked; a failure here throws and the tool never runs.
 */
export function create(
  db: Database,
  a: { toolCallId: string; convId: string; fields: CardFields; now: number; timeoutS: number },
): ApprovalRecord {
  const id = newId();
  const expiresAt = a.now + a.timeoutS * 1000;
  const fields: ApprovalFields = { ...a.fields, approvalId: id, expiresAt };
  const hash = approvalHash({ convId: a.convId, ...fields });
  db.transaction(() => {
    db.run(
      `INSERT INTO approvals (id, tool_call_id, conv_id, hash, fields, state, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      [id, a.toolCallId, a.convId, hash, JSON.stringify(fields), a.now, expiresAt],
    );
    db.run("UPDATE tool_calls SET state = 'pending_approval' WHERE id = ?", [a.toolCallId]);
  })();
  return {
    id,
    toolCallId: a.toolCallId,
    convId: a.convId,
    hash,
    fields,
    state: "pending",
    createdAt: a.now,
    expiresAt,
  };
}

interface ApprovalRow {
  id: string;
  tool_call_id: string;
  conv_id: string;
  hash: string;
  fields: string;
  state: ApprovalState;
  created_at: number;
  expires_at: number;
}

/** Every approval still waiting, oldest first: a browser that connects late gets their cards. */
export const listPending = (db: Database): ApprovalRecord[] =>
  (
    db
      .query("SELECT * FROM approvals WHERE state = 'pending' ORDER BY created_at, id")
      .all() as ApprovalRow[]
  ).map((r) => ({
    id: r.id,
    toolCallId: r.tool_call_id,
    convId: r.conv_id,
    hash: r.hash,
    fields: JSON.parse(r.fields) as ApprovalFields,
    state: r.state,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
  }));

export type DecideResult = "ok" | "already_decided" | "expired" | "hash_mismatch";

/** One compare-and-set: only a pending, unexpired approval with the same hash changes. */
export function decide(
  db: Database,
  d: {
    id: string;
    decision: "approved" | "denied";
    hash: string;
    via: Frontend["via"];
    now: number;
  },
): DecideResult {
  const changed = db.run(
    `UPDATE approvals SET state = ?, decided_at = ?, decided_via = ?
     WHERE id = ? AND state = 'pending' AND expires_at > ? AND hash = ?`,
    [d.decision, d.now, d.via, d.id, d.now, d.hash],
  ).changes;
  if (changed === 1) return "ok";
  const row = db.query("SELECT state, expires_at, hash FROM approvals WHERE id = ?").get(d.id) as {
    state: ApprovalState;
    expires_at: number;
    hash: string;
  } | null;
  if (row === null || row.state !== "pending") return "already_decided";
  if (row.expires_at <= d.now) {
    expire(db, d.id);
    return "expired";
  }
  return "hash_mismatch";
}

export const stateOf = (db: Database, id: string) =>
  (db.query("SELECT state FROM approvals WHERE id = ?").get(id) as { state: ApprovalState }).state;

const settlePending = (db: Database, id: string, state: "cancelled" | "expired") =>
  db.run("UPDATE approvals SET state = ? WHERE id = ? AND state = 'pending'", [state, id])
    .changes === 1;

export const cancel = (db: Database, id: string) => settlePending(db, id, "cancelled");
export const expire = (db: Database, id: string) => settlePending(db, id, "expired");

export type ApprovalMode = "manual" | "auto";

/** The page's approval mode: the last switch recorded, Manual before any. */
export const mode = (db: Database): ApprovalMode =>
  (
    db.query("SELECT mode FROM approval_modes ORDER BY id DESC LIMIT 1").get() as {
      mode: ApprovalMode;
    } | null
  )?.mode ?? "manual";

/** Records a switch; switching to the mode already on records nothing. */
export function setMode(db: Database, next: ApprovalMode, now: number): boolean {
  return db.transaction(() => {
    if (mode(db) === next) return false;
    db.run("INSERT INTO approval_modes (at, mode, via) VALUES (?, ?, 'remote')", [now, next]);
    return true;
  })();
}

/**
 * The action an approval lets run, without who asked or when: the same argv to the same hosts is
 * the same hash. The hosts count because a host: name resolves through config.toml, which can
 * point the same argv somewhere else without a new version.
 */
export const actionHash = (f: {
  script: string;
  version: string;
  argv: readonly string[];
  domains: readonly string[];
}) =>
  sha256(
    canonicalJson({
      tool: "tars",
      script: f.script,
      version: f.version,
      argv: f.argv,
      domains: f.domains,
    }),
  );

/**
 * The approval Auto may rely on: of this action in this conversation, the last one not Auto's own
 * and no longer pending, when that one is a person's approval. A denial, an expiry or a
 * cancellation after an approval takes it back, until the owner approves the action again.
 */
export function basisFor(db: Database, convId: string, fields: ScriptFields): string | undefined {
  const want = actionHash(fields);
  const rows = db
    .query(
      `SELECT id, fields, state, decided_via FROM approvals
       WHERE conv_id = ? AND state != 'pending' AND decided_via IS NOT 'auto'
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all(convId) as { id: string; fields: string; state: string; decided_via: string | null }[];
  // Only a script's approval is a basis: an MCP card and a row wiped to '{}' never are.
  const last = rows.find((r) => {
    const f = JSON.parse(r.fields) as Partial<ApprovalFields>;
    return f.action === "run_script" && actionHash(f as ScriptFields) === want;
  });
  return last?.state === "approved" && (last.decided_via === "tty" || last.decided_via === "remote")
    ? last.id
    : undefined;
}

/**
 * An approval Auto settles itself: written approved, by 'auto', with the approval it relied on,
 * and the call moved to approved in the same transaction.
 */
export function createAuto(
  db: Database,
  a: { toolCallId: string; convId: string; fields: ScriptFields; basis: string; now: number },
): string {
  const id = newId();
  const fields: ApprovalFields = { ...a.fields, approvalId: id, expiresAt: a.now };
  const hash = approvalHash({ convId: a.convId, ...fields });
  db.transaction(() => {
    db.run(
      `INSERT INTO approvals (id, tool_call_id, conv_id, hash, fields, state, created_at,
         expires_at, decided_at, decided_via, auto_basis)
       VALUES (?, ?, ?, ?, ?, 'approved', ?, ?, ?, 'auto', ?)`,
      [id, a.toolCallId, a.convId, hash, JSON.stringify(fields), a.now, a.now, a.now, a.basis],
    );
    db.run("UPDATE tool_calls SET state = 'approved' WHERE id = ?", [a.toolCallId]);
  })();
  return id;
}

/** createAuto for an MCP call an allow-for-this-conversation rule let through (M5-D9). */
export function createAutoMcp(
  db: Database,
  a: { toolCallId: string; convId: string; fields: McpFields; basis: string; now: number },
): string {
  const id = newId();
  const fields: ApprovalFields = { ...a.fields, approvalId: id, expiresAt: a.now };
  const hash = approvalHash({ convId: a.convId, ...fields });
  db.transaction(() => {
    db.run(
      `INSERT INTO approvals (id, tool_call_id, conv_id, hash, fields, state, created_at,
         expires_at, decided_at, decided_via, auto_basis)
       VALUES (?, ?, ?, ?, ?, 'approved', ?, ?, ?, 'auto', ?)`,
      [id, a.toolCallId, a.convId, hash, JSON.stringify(fields), a.now, a.now, a.now, a.basis],
    );
    db.run("UPDATE tool_calls SET state = 'approved' WHERE id = ?", [a.toolCallId]);
  })();
  return id;
}

/**
 * The same MCP call (server, tool, arguments) in this conversation whose last real try ended
 * unknown: MCP has no idempotency key, so sending it again may write twice (M5-D10 1b). Only
 * calls that needed approval have a row, and a call stopped at the gate never ran, so it does
 * not count.
 */
export function mcpResend(
  db: Database,
  convId: string,
  fields: Pick<McpFields, "serverId" | "tool" | "arguments">,
): boolean {
  const row = db
    .query(
      `SELECT c.state FROM approvals a JOIN tool_calls c ON c.id = a.tool_call_id
       WHERE a.conv_id = ? AND c.name = 'mcp_call' AND a.fields != '{}'
         AND json_extract(a.fields, '$.action') = 'mcp_call'
         AND json_extract(a.fields, '$.serverId') = ?
         AND json_extract(a.fields, '$.tool') = ?
         AND json_extract(a.fields, '$.arguments') = ?
         AND c.state IN ('interrupted', 'done', 'failed', 'running')
       ORDER BY c.rowid DESC LIMIT 1`,
    )
    .get(convId, fields.serverId, fields.tool, fields.arguments) as { state: string } | null;
  return row?.state === "interrupted";
}

/**
 * An MCP call an allow-for-this-conversation rule may cover: a write the definitions call
 * neither destructive nor changed, and not the call right after one that ended unknown.
 */
export const mcpConversationOk = (
  db: Database,
  convId: string,
  fields: Pick<McpFields, "reasons" | "serverId" | "tool" | "arguments">,
): boolean =>
  fields.reasons.length === 1 &&
  fields.reasons[0] === "not_read_only" &&
  !mcpResend(db, convId, fields);

/**
 * A pending card the owner may approve for the whole conversation (M5-D9): judged here from the
 * rows, never from what a page says. Not a card on the danger list: a reused key, a dangerous
 * subcommand, an MCP call with any reason but not_read_only or right after an unknown end.
 */
export function conversationEligible(db: Database, approvalId: string): boolean {
  const r = get(db, approvalId);
  if (r === undefined || r.state !== "pending") return false;
  const f = r.fields;
  if (f.action === "mcp_call") return mcpConversationOk(db, r.convId, f);
  if (f.action !== "run_script") return false;
  return f.dangerous !== true && toolCallKey(db, r.toolCallId)?.reused !== true;
}

// script run <name> --expect-version <v> --timeout <s> [--out <dir>] -- <sub> …
const OUT_AT = 7;

const hasOut = (argv: readonly string[]) => argv[OUT_AT] === "--out";

/**
 * M5: a subcommand the owner listed in config.toml as read-only, run by Auto with no approval
 * before it; the basis says which. Its --out, if any, is mounted read-only (listedRun). A
 * dangerous subcommand is never read-only, whatever the list says (M5-D2).
 */
export function listedBasis(
  fields: ScriptFields,
  listed: Readonly<Record<string, readonly string[]>>,
): string | undefined {
  if (fields.dangerous === true) return undefined;
  const end = fields.argv.indexOf("--");
  const sub = fields.argv[end + 1];
  if (end !== OUT_AT + (hasOut(fields.argv) ? 2 : 0) || sub === undefined) return undefined;
  if (!Object.hasOwn(listed, fields.script)) return undefined;
  return listed[fields.script]?.includes(sub) === true
    ? `${ALLOWLIST}${fields.script} ${sub}`
    : undefined;
}

/**
 * Listed with no --out: read-only whoever approves it, so its run has no unknown-end mark and
 * never reuses a key (M5-D2). With --out it is read-only only when Auto lets it through on the
 * list, which the gate decides after the key.
 */
export const listedNoOut = (
  fields: ScriptFields,
  listed: Readonly<Record<string, readonly string[]>>,
): boolean => !hasOut(fields.argv) && listedBasis(fields, listed) !== undefined;

/** The row the gate wrote, not the list read again: the mount follows the recorded auto_basis. */
export function listedRun(db: Database, toolCallId: string): boolean {
  const r = db
    .query("SELECT auto_basis FROM approvals WHERE tool_call_id = ? AND decided_via = 'auto'")
    .get(toolCallId) as { auto_basis: string | null } | null;
  return r?.auto_basis?.startsWith(ALLOWLIST) === true;
}

export const outReadOnly = (argv: readonly string[]): readonly string[] =>
  hasOut(argv)
    ? [...argv.slice(0, OUT_AT + 2), "--out-read-only", ...argv.slice(OUT_AT + 2)]
    : argv;

// --- The Pi engine's approvals (contract 7): one row per tool call, decided once.

/** A row with how it ended; decided_conn is the page connection that decided it. */
export interface DecidedApproval extends ApprovalRecord {
  readonly decidedAt: number | null;
  readonly decidedVia: string | null;
  readonly decidedConn: string | null;
}

interface FullRow extends RowBase {
  decided_at: number | null;
  decided_via: string | null;
  decided_conn: string | null;
}
type RowBase = {
  id: string;
  tool_call_id: string;
  conv_id: string;
  hash: string;
  fields: string;
  state: ApprovalState;
  created_at: number;
  expires_at: number;
};

const fromRow = (r: FullRow): DecidedApproval => ({
  id: r.id,
  toolCallId: r.tool_call_id,
  convId: r.conv_id,
  hash: r.hash,
  fields: JSON.parse(r.fields) as ApprovalFields,
  state: r.state,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  decidedAt: r.decided_at,
  decidedVia: r.decided_via,
  decidedConn: r.decided_conn,
});

export function get(db: Database, id: string): DecidedApproval | undefined {
  const r = db.query("SELECT * FROM approvals WHERE id = ?").get(id) as FullRow | null;
  return r === null ? undefined : fromRow(r);
}

export function byToolCall(db: Database, toolCallId: string): DecidedApproval | undefined {
  const r = db
    .query("SELECT * FROM approvals WHERE tool_call_id = ?")
    .get(toolCallId) as FullRow | null;
  return r === null ? undefined : fromRow(r);
}

/** create, for a gate that runs again on every wake: the first row of a call stays its only one. */
export function createOnce(
  db: Database,
  a: { toolCallId: string; convId: string; fields: CardFields; now: number; timeoutS: number },
): DecidedApproval {
  return db.transaction(() => {
    const id = newId();
    const expiresAt = a.now + a.timeoutS * 1000;
    const fields: ApprovalFields = { ...a.fields, approvalId: id, expiresAt };
    const hash = approvalHash({ convId: a.convId, ...fields });
    db.run(
      `INSERT INTO approvals (id, tool_call_id, conv_id, hash, fields, state, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT (tool_call_id) DO NOTHING`,
      [id, a.toolCallId, a.convId, hash, JSON.stringify(fields), a.now, expiresAt],
    );
    db.run("UPDATE tool_calls SET state = 'pending_approval' WHERE id = ? AND state = 'received'", [
      a.toolCallId,
    ]);
    return byToolCall(db, a.toolCallId) as DecidedApproval;
  })();
}

/** A pending card past its deadline: expired by the timeout, the call with it. */
export function expireTimeout(db: Database, id: string, now: number): DecidedApproval | undefined {
  return db.transaction(() => {
    const changed = db.run(
      `UPDATE approvals SET state = 'expired', decided_at = ?, decided_via = 'timeout'
       WHERE id = ? AND state = 'pending'`,
      [now, id],
    ).changes;
    if (changed === 0) return undefined;
    db.run(
      `UPDATE tool_calls SET state = 'expired', ended_at = COALESCE(ended_at, ?)
       WHERE id = (SELECT tool_call_id FROM approvals WHERE id = ?) AND state = 'pending_approval'`,
      [now, id],
    );
    return get(db, id);
  })();
}

/** A pending card whose call Pi cut off: cancelled by an abort, expired by a restart. */
export function settleLost(
  db: Database,
  toolCallId: string,
  state: "cancelled" | "expired",
  via: "abort" | "restart",
  now: number,
): void {
  db.run(
    `UPDATE approvals SET state = ?, decided_at = ?, decided_via = ?
     WHERE tool_call_id = ? AND state = 'pending'`,
    [state, now, via, toolCallId],
  );
}

/** engine.abort's first step: the conversation's pending cards, cancelled. */
export function cancelConversation(db: Database, convId: string, now: number): DecidedApproval[] {
  const ids = (
    db.query("SELECT id FROM approvals WHERE conv_id = ? AND state = 'pending'").all(convId) as {
      id: string;
    }[]
  ).map((r) => r.id);
  db.run(
    `UPDATE approvals SET state = 'cancelled', decided_at = ?, decided_via = 'abort'
     WHERE conv_id = ? AND state = 'pending'`,
    [now, convId],
  );
  db.run(
    `UPDATE tool_calls SET state = 'cancelled', ended_at = COALESCE(ended_at, ?)
     WHERE conv_id = ? AND state = 'pending_approval'`,
    [now, convId],
  );
  return ids.map((id) => get(db, id) as DecidedApproval);
}

export type DecideOutcome =
  | { readonly kind: "ok"; readonly state: "approved" | "denied" }
  | {
      readonly kind: "already_decided";
      readonly state: "approved" | "denied" | "expired" | "cancelled";
      readonly at: number;
      readonly by?: { readonly via: "tty" | "remote" | "auto"; readonly conn?: string };
    }
  | { readonly kind: "hash_mismatch" }
  | { readonly kind: "not_found" }
  /** scope: the card may not be approved for the conversation, or its rules are full. */
  | { readonly kind: "not_allowed" };

/**
 * engine.decide's compare-and-set, in one IMMEDIATE transaction: the first answer is the only
 * one. "unanswered" is recorded as denied but is not the owner's no (idempotency.ts).
 */
export function decideOnce(
  db: Database,
  d: {
    id: string;
    decision: "approved" | "denied" | "unanswered";
    hash: string;
    via: "tty" | "remote";
    conn?: string;
    now: number;
  },
  onOwnerDenied: (toolCallId: string) => void,
): DecideOutcome {
  return db
    .transaction((): DecideOutcome => {
      const state = d.decision === "approved" ? "approved" : "denied";
      const changed = db.run(
        `UPDATE approvals SET state = ?, decided_at = ?, decided_via = ?, decided_conn = ?
         WHERE id = ? AND state = 'pending' AND expires_at > ? AND hash = ?`,
        [state, d.now, d.via, d.via === "remote" ? (d.conn ?? null) : null, d.id, d.now, d.hash],
      ).changes;
      if (changed === 1) {
        const r = get(db, d.id) as DecidedApproval;
        if (state === "approved")
          db.run(
            "UPDATE tool_calls SET state = 'approved' WHERE id = ? AND state = 'pending_approval'",
            [r.toolCallId],
          );
        else if (d.decision === "denied") onOwnerDenied(r.toolCallId);
        return { kind: "ok", state };
      }
      let r = get(db, d.id);
      if (r === undefined) return { kind: "not_found" };
      if (r.state === "pending" && r.expiresAt <= d.now) {
        expireTimeout(db, d.id, d.now);
        r = get(db, d.id) as DecidedApproval;
      }
      if (r.state === "pending") return { kind: "hash_mismatch" };
      const by =
        r.decidedVia === "tty" || r.decidedVia === "remote" || r.decidedVia === "auto"
          ? {
              via: r.decidedVia as "tty" | "remote" | "auto",
              ...(r.decidedConn === null ? {} : { conn: r.decidedConn }),
            }
          : undefined;
      return {
        kind: "already_decided",
        state: r.state,
        at: r.decidedAt ?? 0,
        ...(by === undefined ? {} : { by }),
      };
    })
    .immediate();
}

/** The durable outbox: decided by a person, the gate not yet told. */
export function unsignaled(db: Database): { id: string; taskId: number; expiresAt: number }[] {
  return db
    .query(
      `SELECT a.id, t.pi_task_id AS taskId, a.expires_at AS expiresAt
       FROM approvals a JOIN tool_calls t ON t.id = a.tool_call_id
       WHERE a.state IN ('approved', 'denied') AND a.signaled_at IS NULL
         AND a.decided_via IN ('tty', 'remote') AND t.pi_task_id IS NOT NULL
       ORDER BY a.decided_at, a.id`,
    )
    .all() as { id: string; taskId: number; expiresAt: number }[];
}

export function markSignaled(db: Database, id: string, at: number, result: string): void {
  db.run(
    "UPDATE approvals SET signaled_at = ?, signal_result = ? WHERE id = ? AND signaled_at IS NULL",
    [at, result, id],
  );
}
