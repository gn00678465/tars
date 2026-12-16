// The questions table (M5-D15): an ask_owner card's one row, its answer and its signal, as
// approvals.ts keeps a card's. A question is never an approval: no mode, rule or budget reads it.
import type { Database } from "bun:sqlite";
import type { QuestionAnswer } from "@tars/protocol";
import { newId } from "./store.ts";
import type { QuestionBody } from "./question.ts";

export type QuestionState = "pending" | "answered" | "expired" | "cancelled";

export interface QuestionRecord {
  readonly id: string;
  readonly toolCallId: string;
  readonly convId: string;
  readonly body: QuestionBody;
  readonly state: QuestionState;
  readonly answer: readonly QuestionAnswer[] | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly decidedAt: number | null;
  readonly decidedVia: string | null;
  readonly decidedConn: string | null;
}

interface Row {
  id: string;
  tool_call_id: string;
  conv_id: string;
  body: string;
  state: QuestionState;
  answer: string | null;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  decided_via: string | null;
  decided_conn: string | null;
}

const fromRow = (r: Row): QuestionRecord => ({
  id: r.id,
  toolCallId: r.tool_call_id,
  convId: r.conv_id,
  body: JSON.parse(r.body) as QuestionBody,
  state: r.state,
  answer: r.answer === null ? null : (JSON.parse(r.answer) as QuestionAnswer[]),
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  decidedAt: r.decided_at,
  decidedVia: r.decided_via,
  decidedConn: r.decided_conn,
});

export function get(db: Database, id: string): QuestionRecord | undefined {
  const r = db.query("SELECT * FROM questions WHERE id = ?").get(id) as Row | null;
  return r === null ? undefined : fromRow(r);
}

export function byToolCall(db: Database, toolCallId: string): QuestionRecord | undefined {
  const r = db
    .query("SELECT * FROM questions WHERE tool_call_id = ?")
    .get(toolCallId) as Row | null;
  return r === null ? undefined : fromRow(r);
}

/** For a gate that runs again on every wake: a call's first row stays its only one. */
export function createOnce(
  db: Database,
  q: { toolCallId: string; convId: string; body: QuestionBody; now: number; timeoutS: number },
): QuestionRecord {
  db.run(
    `INSERT INTO questions (id, tool_call_id, conv_id, body, state, created_at, expires_at)
     VALUES (?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT (tool_call_id) DO NOTHING`,
    [newId(), q.toolCallId, q.convId, JSON.stringify(q.body), q.now, q.now + q.timeoutS * 1000],
  );
  return byToolCall(db, q.toolCallId) as QuestionRecord;
}

/** A pending question past its deadline. */
export function expire(db: Database, id: string, now: number): QuestionRecord | undefined {
  const changed = db.run(
    `UPDATE questions SET state = 'expired', decided_at = ?, decided_via = 'timeout'
     WHERE id = ? AND state = 'pending'`,
    [now, id],
  ).changes;
  return changed === 0 ? undefined : get(db, id);
}

/** An abort of the conversation: every pending question is cancelled. */
export function cancelConversation(db: Database, convId: string, now: number): QuestionRecord[] {
  const ids = (
    db.query("SELECT id FROM questions WHERE conv_id = ? AND state = 'pending'").all(convId) as {
      id: string;
    }[]
  ).map((r) => r.id);
  db.run(
    `UPDATE questions SET state = 'cancelled', decided_at = ?, decided_via = 'abort'
     WHERE conv_id = ? AND state = 'pending'`,
    [now, convId],
  );
  return ids.map((id) => get(db, id) as QuestionRecord);
}

/** A question whose call Pi cut off: cancelled by an abort, expired by a restart. */
export function settleLost(
  db: Database,
  toolCallId: string,
  state: "cancelled" | "expired",
  via: "abort" | "restart",
  now: number,
): void {
  db.run(
    `UPDATE questions SET state = ?, decided_at = ?, decided_via = ?
     WHERE tool_call_id = ? AND state = 'pending'`,
    [state, now, via, toolCallId],
  );
}

export type AnswerOutcome =
  | { readonly kind: "ok" }
  | {
      readonly kind: "already_decided";
      readonly state: Exclude<QuestionState, "pending">;
      readonly at: number;
      readonly by?: { readonly via: "remote"; readonly conn?: string };
    }
  | { readonly kind: "not_found" }
  | { readonly kind: "invalid" };

/** The compare-and-set: the first answer before the deadline is the only one taken. */
export function answerOnce(
  db: Database,
  a: { id: string; answers: readonly QuestionAnswer[]; conn?: string; now: number },
): AnswerOutcome {
  return db
    .transaction((): AnswerOutcome => {
      const changed = db.run(
        `UPDATE questions SET state = 'answered', answer = ?, decided_at = ?, decided_via = 'remote',
           decided_conn = ?
         WHERE id = ? AND state = 'pending' AND expires_at > ?`,
        [JSON.stringify(a.answers), a.now, a.conn ?? null, a.id, a.now],
      ).changes;
      if (changed === 1) return { kind: "ok" };
      let r = get(db, a.id);
      if (r === undefined) return { kind: "not_found" };
      if (r.state === "pending") r = expire(db, a.id, a.now) ?? (get(db, a.id) as QuestionRecord);
      const state = r.state as Exclude<QuestionState, "pending">;
      return {
        kind: "already_decided",
        state,
        at: r.decidedAt ?? 0,
        ...(r.decidedVia === "remote"
          ? {
              by: {
                via: "remote" as const,
                ...(r.decidedConn === null ? {} : { conn: r.decidedConn }),
              },
            }
          : {}),
      };
    })
    .immediate();
}

export function pending(db: Database): QuestionRecord[] {
  return (
    db
      .query("SELECT * FROM questions WHERE state = 'pending' ORDER BY created_at, id")
      .all() as Row[]
  ).map(fromRow);
}

/** The durable outbox: answered, the gate not yet told. */
export function unsignaled(db: Database): { id: string; taskId: number; expiresAt: number }[] {
  return db
    .query(
      `SELECT q.id, t.pi_task_id AS taskId, q.expires_at AS expiresAt
       FROM questions q JOIN tool_calls t ON t.id = q.tool_call_id
       WHERE q.state = 'answered' AND q.signaled_at IS NULL AND t.pi_task_id IS NOT NULL
       ORDER BY q.decided_at, q.id`,
    )
    .all() as { id: string; taskId: number; expiresAt: number }[];
}

export function markSignaled(db: Database, id: string, at: number, result: string): void {
  db.run(
    "UPDATE questions SET signaled_at = ?, signal_result = ? WHERE id = ? AND signaled_at IS NULL",
    [at, result, id],
  );
}
