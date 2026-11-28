import type { Database } from "bun:sqlite";
import { ACTION_TEXT_CHARS } from "@tars/protocol";
import { sha256 } from "../../core/hash.ts";
import { actionHash } from "./approvals.ts";
import type { ScriptFields } from "./tars-tool.ts";

/** What the card says first when the run reuses an earlier one's key (M5 G3b). */
export const REUSED_NOTE = "上一次同樣的動作結果不明，這次會用同一個去重鍵";
/** And the way out (M5 D1): a no here ends the reuse. */
export const REFUSE_NOTE =
  "若這次拒絕，下一次同樣的動作會用新的鍵（服務端若已有這一筆，就會再新增一筆）";

export interface RunKey {
  readonly key: string;
  /** The key is an earlier call's: the card must be shown, whatever the mode (G3b). */
  readonly reused: boolean;
}

/**
 * The TARS_IDEMPOTENCY_KEY for a script run, written on its tool call before anyone is asked, so
 * a crash after the script started leaves the key for the next run. Each call gets its own, so
 * an action the owner means to do twice is done twice, unless the last run of the same action in
 * this conversation that ended in done or interrupted (an unknown end: cut off, timed out, killed
 * by a signal), or whose reused key the owner refused, ended in interrupted: then this one reuses
 * that key, and the service sees the same write again. A refusal ends the reuse: the owner has
 * said they know how the unknown run ended (M5 D1).
 * Only a script that writes outside reuses: a run with no card (`fields` undefined: read-only,
 * one host, no --out), one whose writes stay on this machine, or one the owner listed as
 * read-only (`mayReuse` false) always gets its own, as no service would see the write twice.
 */
export function runKey(
  db: Database,
  call: { id: string; convId: string },
  fields: ScriptFields | undefined,
  mayReuse: boolean,
): RunKey {
  const own = sha256(`${call.convId}\n${call.id}`).slice(0, 32);
  if (fields === undefined) {
    db.run("UPDATE tool_calls SET idempotency_key = ? WHERE id = ?", [own, call.id]);
    return { key: own, reused: false };
  }
  const hash = actionHash(fields);
  const last = db
    .query(
      `SELECT idempotency_key AS key, state FROM tool_calls
       WHERE conv_id = ? AND action_hash = ? AND id != ?
         AND (state IN ('done', 'interrupted') OR key_reuse = 'refused')
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(call.convId, hash, call.id) as { key: string | null; state: string } | null;
  const reused =
    mayReuse &&
    fields.effects === "external-write" &&
    last?.state === "interrupted" &&
    last.key !== null;
  const key = reused ? (last.key as string) : own;
  db.run("UPDATE tool_calls SET idempotency_key = ?, action_hash = ?, key_reuse = ? WHERE id = ?", [
    key,
    hash,
    reused ? "reused" : null,
    call.id,
  ]);
  return { key, reused };
}

/** The owner said no to a reused key's card: the next run of the action gets a key of its own. */
export function refuseReuse(db: Database, callId: string): void {
  db.run("UPDATE tool_calls SET key_reuse = 'refused' WHERE id = ? AND key_reuse = 'reused'", [
    callId,
  ]);
}

/**
 * The card's line for a reused key: the note and what a no does, then what this call does. Over
 * the protocol's limit the notes stay and the rest is left to 細節.
 */
export function reusedFields(fields: ScriptFields): ScriptFields {
  const head = `${REUSED_NOTE}；${REFUSE_NOTE}。`;
  const line =
    fields.actionText === undefined
      ? `${head}腳本說明：${fields.summary}`
      : `${head}本次：${fields.actionText}`;
  return {
    ...fields,
    actionText: line.length > ACTION_TEXT_CHARS ? `${head}本次動作見細節` : line,
  };
}
