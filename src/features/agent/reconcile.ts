import type { Database } from "bun:sqlite";
import { processStartTime } from "../../core/spawn.ts";
import { reconcileLedger } from "./ledger.ts";
import { insertErrorItem, unfinishedToolCalls } from "./store.ts";
import type { ToolCallEndState, ToolCallState } from "./types.ts";

export interface ReconcileReport {
  readonly killed: number;
  readonly approvals: number;
  readonly toolCalls: number;
  readonly usage: number;
  readonly turns: number;
}

export const INTERRUPTED = "中斷，結果不明。這個動作可能已經執行，沒有自動重跑";

export const TURN_INTERRUPTED = "程式在回合進行中結束，這個回合中斷，沒有自動重跑";

/** What a call left unfinished by a dead process becomes, and the result the model will read. */
const SETTLE: Record<Exclude<ToolCallState, ToolCallEndState>, [ToolCallEndState, string]> = {
  received: ["skipped", "程式中斷，這個動作沒有執行"],
  pending_approval: ["expired", "等待核准時程式中斷，沒有執行"],
  // execute() records running before it spawns, so an approved call never had a child.
  approved: ["skipped", "核准後程式中斷，沒有執行"],
  running: ["interrupted", INTERRUPTED],
};

export function reconcileSummary(r: ReconcileReport): string | undefined {
  if (r.killed + r.approvals + r.toolCalls + r.usage + r.turns === 0) return undefined;
  return `上次執行沒有正常結束，已整理：${r.turns} 個回合標為中斷、${r.toolCalls} 個工具呼叫補上結果、${r.approvals} 個核准過期、${r.usage} 個回合的預留轉為估計${r.killed > 0 ? `、清掉 ${r.killed} 個留下的子行程` : ""}`;
}

// --- The Pi engine's start (contract 8, step 4): tars's own rows only; no item is written here.

/**
 * reconcile without items: Pi writes the cut-off calls' results when start() aborts their tasks,
 * and writeMissingTurnErrors adds each interrupted turn's error row after its last projection.
 */
export function reconcileRows(
  db: Database,
  now: Date,
  kill: (pid: number, signal: NodeJS.Signals) => void = process.kill,
): ReconcileReport {
  const calls = unfinishedToolCalls(db);
  let killed = 0;
  for (const c of calls) {
    if (c.state !== "running" || c.childPid === null) continue;
    const start = processStartTime(c.childPid);
    if (start === undefined || start !== c.childStart) continue;
    try {
      kill(-c.childPid, "SIGKILL");
      killed++;
    } catch {}
  }
  return db.transaction(() => {
    const at = now.getTime();
    const approvals = db.run(
      `UPDATE approvals SET state = 'expired', decided_at = ?, decided_via = 'restart'
       WHERE state = 'pending'`,
      [at],
    ).changes;
    db.run(
      `UPDATE questions SET state = 'expired', decided_at = ?, decided_via = 'restart'
       WHERE state = 'pending'`,
      [at],
    );
    for (const c of calls)
      db.run(
        "UPDATE tool_calls SET state = ?, ended_at = COALESCE(ended_at, ?), child_pid = NULL WHERE id = ?",
        [SETTLE[c.state as keyof typeof SETTLE][0], at, c.id],
      );
    const { usage, turns } = reconcileLedger(db, now);
    return { killed, approvals, toolCalls: calls.length, usage, turns };
  })();
}

/**
 * An error row for each interrupted turn that has none, after everything else of its
 * conversation: `except` leaves out the quarantined conversations, `only` takes one.
 */
export function writeMissingTurnErrors(
  db: Database,
  scope: { except: ReadonlySet<string> } | { only: string },
  now: number,
): number {
  const turns = (
    db
      .query(
        `SELECT t.id, t.conv_id AS convId, t.kind FROM turns t
         JOIN conversations c ON c.id = t.conv_id
         WHERE t.state = 'interrupted' AND c.content_deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM items i WHERE i.turn_id = t.id AND i.kind = 'error')
         ORDER BY t.started_at, t.id`,
      )
      .all() as { id: string; convId: string; kind: string }[]
  ).filter((t) => ("only" in scope ? t.convId === scope.only : !scope.except.has(t.convId)));
  return db.transaction(() => {
    for (const t of turns) {
      const data: Record<string, string> = {};
      if (t.kind === "compaction") data.turnKind = "compaction";
      const script = db
        .query(
          `SELECT json_extract(a.fields, '$.script') AS script FROM tool_calls c
           JOIN approvals a ON a.tool_call_id = c.id
           WHERE c.turn_id = ? AND c.state = 'interrupted'
             AND json_extract(a.fields, '$.script') IS NOT NULL
           ORDER BY c.rowid LIMIT 1`,
        )
        .get(t.id) as { script: string } | null;
      if (script !== null) data.script = script.script.slice(0, 256);
      const step = (
        db
          .query("SELECT COALESCE(MAX(step), 0) AS step FROM items WHERE turn_id = ?")
          .get(t.id) as { step: number }
      ).step;
      insertErrorItem(db, {
        convId: t.convId,
        turnId: t.id,
        step,
        body: {
          code: "interrupted",
          message: TURN_INTERRUPTED,
          ...(Object.keys(data).length === 0 ? {} : { data }),
        },
        now,
      });
    }
    return turns.length;
  })();
}
