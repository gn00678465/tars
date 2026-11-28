import type { Database } from "bun:sqlite";
import { ACTION_TEXT_CHARS } from "@tars/protocol";
import { sha256 } from "../../core/hash.ts";
import { actionHash } from "./approvals.ts";
import type { ScriptFields } from "./tars-tool.ts";

/** What the card says first when the run reuses an earlier one's key (M5 G3b). */
export const REUSED_NOTE = "上一次同樣的動作結果不明，這次會用同一個去重鍵";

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
 * by a signal) ended in interrupted: then this one reuses that key, and the service sees the
 * same write again. A run with no card (`fields` undefined: read-only, one host, no --out) always
 * gets its own: reading twice does no harm, and a card there would ask the owner for nothing.
 */
export function runKey(
  db: Database,
  call: { id: string; convId: string },
  fields: ScriptFields | undefined,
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
       WHERE conv_id = ? AND action_hash = ? AND id != ? AND state IN ('done', 'interrupted')
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(call.convId, hash, call.id) as { key: string | null; state: string } | null;
  const reused = last?.state === "interrupted" && last.key !== null;
  const key = reused ? (last.key as string) : own;
  db.run("UPDATE tool_calls SET idempotency_key = ?, action_hash = ? WHERE id = ?", [
    key,
    hash,
    call.id,
  ]);
  return { key, reused };
}

/**
 * The card's line for a reused key: the note, then what this call does. Over the protocol's limit
 * the note stays and the rest is left to 細節.
 */
export function reusedFields(fields: ScriptFields): ScriptFields {
  const line =
    fields.actionText === undefined
      ? `${REUSED_NOTE}。腳本說明：${fields.summary}`
      : `${REUSED_NOTE}。本次：${fields.actionText}`;
  return {
    ...fields,
    actionText: line.length > ACTION_TEXT_CHARS ? `${REUSED_NOTE}。本次動作見細節` : line,
  };
}
