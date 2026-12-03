import type { Database } from "bun:sqlite";
import { shownUserText } from "@tars/protocol";
import { TarsError } from "../../core/exit.ts";
import type { Provider } from "../../core/secrets.ts";
import type {
  CompactionBody,
  Effort,
  ErrorBody,
  Item,
  NewItem,
  ReasonCode,
  ToolCallEndState,
  ToolCallState,
  ToolResultBody,
  ToolResultItem,
  TurnKind,
  TurnState,
} from "./types.ts";

export interface Conversation {
  readonly id: string;
  readonly title: string;
  readonly provider: Provider;
  readonly model: string;
  readonly effort: Effort;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastTotalInputTokens: number;
  readonly lastRequestAt: number | null;
  readonly lastPrefixKey: string | null;
  /** The conversation this one continues; absent for one started fresh. */
  readonly parentId?: string;
  /** When the owner archived it; absent while it is in use. */
  readonly archivedAt?: number;
  /** The Pi conversation holding its model context; null before its first turn reaches Pi. */
  readonly piConvId: number | null;
  /** The key the conversation's last request's thinking was made under (contract 11). */
  readonly thinkingKey: string | null;
  /** Contract 10: the conversation and Pi entry this one was forked from. */
  readonly fork?: { readonly of: string; readonly entry: number };
}

/** tars's connection to agent.db. */
export type TarsDb = Database;

export interface ToolCallRow {
  readonly id: string;
  readonly turnId: string;
  readonly convId: string;
  readonly step: number;
  readonly providerCallId: string;
  readonly name: string;
  readonly input: unknown;
  readonly state: ToolCallState;
  readonly childPid: number | null;
  readonly childStart: string | null;
}

/** The short id people see: the random tail of a UUIDv7, whose head is a timestamp. */
export const shortId = (id: string) => id.slice(-8);

export const newId = () => Bun.randomUUIDv7();

const TITLE_CHARS = 30;

interface ConversationRow {
  id: string;
  title: string;
  provider: Provider;
  model: string;
  effort: Effort;
  created_at: number;
  updated_at: number;
  last_total_input_tokens: number;
  last_request_at: number | null;
  last_prefix_key: string | null;
  parent_id: string | null;
  /** Absent from a database not yet migrated to version 6 (a read-only reader of an older one). */
  archived_at?: number | null;
  /** Absent before version 7. */
  content_deleted_at?: number | null;
  /** Absent before version 10. */
  pi_conv_id?: number | null;
  thinking_key?: string | null;
  fork_of?: string | null;
  fork_entry?: number | null;
}

const toConversation = (r: ConversationRow): Conversation => ({
  id: r.id,
  title: r.title,
  provider: r.provider,
  model: r.model,
  effort: r.effort,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  lastTotalInputTokens: r.last_total_input_tokens,
  lastRequestAt: r.last_request_at,
  lastPrefixKey: r.last_prefix_key,
  ...(r.parent_id === null ? {} : { parentId: r.parent_id }),
  ...(r.archived_at == null ? {} : { archivedAt: r.archived_at }),
  piConvId: r.pi_conv_id ?? null,
  thinkingKey: r.thinking_key ?? null,
  ...(r.fork_of == null || r.fork_entry == null
    ? {}
    : { fork: { of: r.fork_of, entry: r.fork_entry } }),
});

/** A conversation whose content --delete-archived cleared is nobody's to open: only its spend is left. */
function usable(r: ConversationRow): Conversation {
  if (r.content_deleted_at != null)
    throw new TarsError(
      `對話 ${shortId(r.id)} 的內容已在 ${new Date(r.content_deleted_at).toISOString().slice(0, 10)} 刪除，只留花費紀錄`,
    );
  return toConversation(r);
}

export function getConversation(db: Database, id: string): Conversation {
  const row = db
    .query("SELECT * FROM conversations WHERE id = ?")
    .get(id) as ConversationRow | null;
  if (row === null) throw new TarsError(`沒有對話 ${id}`);
  return usable(row);
}

const hasColumn = (db: Database, name: string) =>
  db.query("SELECT 1 FROM pragma_table_info('conversations') WHERE name = ?").get(name) !== null;
const hasArchivedAt = (db: Database) => hasColumn(db, "archived_at");
/** The conversations left to list: those with content; before version 7, all of them. */
const withContent = (db: Database) =>
  hasColumn(db, "content_deleted_at") ? " AND content_deleted_at IS NULL" : "";

/**
 * The conversations in use, newest first; `archived` lists the archived ones instead, most
 * recently archived first. A database not yet migrated has none archived.
 */
export function listConversations(db: Database, opts: { archived?: boolean } = {}): Conversation[] {
  const archived = opts.archived === true;
  if (!hasArchivedAt(db))
    return archived
      ? []
      : (
          db
            .query("SELECT * FROM conversations ORDER BY updated_at DESC")
            .all() as ConversationRow[]
        ).map(toConversation);
  const left = withContent(db);
  return (
    db
      .query(
        archived
          ? `SELECT * FROM conversations WHERE archived_at IS NOT NULL${left} ORDER BY archived_at DESC`
          : `SELECT * FROM conversations WHERE archived_at IS NULL${left} ORDER BY updated_at DESC`,
      )
      .all() as ConversationRow[]
  ).map(toConversation);
}

/** Why a conversation cannot be archived now: a turn (a compaction is one) or an approval waits. */
export type ArchiveBlock = "running" | "approval";

export const archiveBlocker = (db: Database, id: string): ArchiveBlock | undefined =>
  db.query("SELECT 1 FROM turns WHERE conv_id = ? AND state = 'running'").get(id) !== null
    ? "running"
    : db.query("SELECT 1 FROM approvals WHERE conv_id = ? AND state = 'pending'").get(id) !== null
      ? "approval"
      : undefined;

type ArchiveResult = "archived" | "already" | ArchiveBlock;

function archiveOne(db: Database, id: string, now: number): ArchiveResult {
  if (getConversation(db, id).archivedAt !== undefined) return "already";
  const blocked = archiveBlocker(db, id);
  if (blocked !== undefined) return blocked;
  db.run("UPDATE conversations SET archived_at = ? WHERE id = ?", [now, id]);
  return "archived";
}

/**
 * Archives conversations; the checks and the writes are one transaction. updated_at is left as it
 * is, so unarchiving puts one back where it was. Archiving an archived one keeps its time.
 */
export const archiveConversations = (
  db: Database,
  ids: readonly string[],
  now: number,
): ArchiveResult[] =>
  db.transaction((): ArchiveResult[] => ids.map((id) => archiveOne(db, id, now))).immediate();

export const archiveConversation = (db: Database, id: string, now: number): ArchiveResult =>
  archiveConversations(db, [id], now)[0] as ArchiveResult;

/** Whether it was archived. */
export const unarchiveConversation = (db: Database, id: string): boolean =>
  db.run("UPDATE conversations SET archived_at = NULL WHERE id = ? AND archived_at IS NOT NULL", [
    id,
  ]).changes > 0;

/**
 * Why --delete-archived leaves an archived conversation: a turn or an approval waits; a
 * conversation in use continues it; a conversation with content was forked from it; Pi work in it
 * has not ended; the knowledge base has still to read it, or its progress cannot be read.
 */
export type DeleteBlock = ArchiveBlock | "child" | "fork" | "pi_live" | "wiki" | "wiki_unread";

/** One conversation whose content goes, and how much: rows and bytes of text, Pi's included. */
export interface DeleteTarget {
  readonly conv: Conversation;
  readonly items: number;
  readonly toolCalls: number;
  readonly approvals: number;
  readonly bytes: number;
  /** Pi's entry rows that go with it. */
  readonly piEntries: number;
  /** The Pi conversations that go with it: its own, those it owns, and its orphan forks. */
  readonly pi: readonly number[];
}

export interface DeletePlan {
  readonly take: readonly DeleteTarget[];
  readonly skip: readonly { readonly conv: Conversation; readonly why: DeleteBlock }[];
}

/** What a deletion did: `take` went; `late` became deletable after the confirmation and waits. */
export interface DeleteDone extends DeletePlan {
  readonly late: readonly DeleteTarget[];
}

/** Tests only: called inside the deletion's transaction. */
export interface DeleteHooks {
  afterPlan?(db: Database): void;
  afterPiDelete?(db: Database): void;
}

/** The text a deletion clears: the JSON columns become `{}`, so a reader still parses them. */
const CLEARED = "'{}'";
const blob = (column: string) => `COALESCE(SUM(length(CAST(${column} AS BLOB))), 0)`;

// --- Pi's rows. Pi has no deletion API: tars deletes its rows by SQL, only for the release whose
// tables were checked (PI_FINGERPRINT), and only in a process that holds the lock without Pi open.

/** sqlite_master of the pi_ tables 1.7.0 makes (openPiStorage on a new file), normalised and hashed. */
export const PI_FINGERPRINT = "32b62d29f912a8ca";

export function piFingerprint(db: Database): string {
  const rows = db
    .query(
      `SELECT type, name, tbl_name, sql FROM sqlite_master
       WHERE name LIKE 'pi\\_%' ESCAPE '\\' OR tbl_name LIKE 'pi\\_%' ESCAPE '\\' ORDER BY name`,
    )
    .all() as { type: string; name: string; tbl_name: string; sql: string | null }[];
  const text = rows
    .map((r) => `${r.type}|${r.name}|${r.tbl_name}|${(r.sql ?? "").replace(/\s+/g, " ").trim()}`)
    .join("\n");
  return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);
}

const hasPiTables = (db: Database) =>
  db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pi_conversations'")
    .get() !== null;
const linksPi = (db: Database) =>
  hasColumn(db, "pi_conv_id") &&
  db.query("SELECT 1 FROM conversations WHERE pi_conv_id IS NOT NULL LIMIT 1").get() !== null;

/** What piGuard checks Pi's tables against; tests replace the installed version. */
export interface PiDeleteCheck {
  readonly installed: string;
  readonly verified: string;
  readonly schemaVersion: number;
}

/**
 * Whether Pi's rows may be deleted by SQL here: true when they may, false when there are none to
 * delete (no Pi tables and nothing links to them). Anything else refuses the whole command.
 */
export function piGuard(db: Database, check: PiDeleteCheck): boolean {
  const refuse = (why: string) =>
    new TarsError(`Pi 資料表不是已驗證的版本（${why}），沒有刪除任何內容`);
  if (!hasPiTables(db)) {
    if (linksPi(db)) throw refuse("有對話連到 Pi，卻沒有 Pi 的資料表");
    return false;
  }
  if (check.installed !== check.verified)
    throw refuse(`安裝的是 ${check.installed}，驗證過的是 ${check.verified}`);
  // The fingerprint first: a match means pi_durable_schema is there to read.
  const fp = piFingerprint(db);
  if (fp !== PI_FINGERPRINT) throw refuse(`資料表結構 ${fp}`);
  const v = (db.query("SELECT MAX(version) AS v FROM pi_durable_schema").get() as { v: number }).v;
  if (v !== check.schemaVersion) throw refuse(`schema 版本 ${v}`);
  const triggers = db
    .query(
      `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'
       AND (name LIKE 'pi\\_%' ESCAPE '\\' OR tbl_name LIKE 'pi\\_%' ESCAPE '\\')`,
    )
    .get() as { n: number };
  if (triggers.n !== 0) throw refuse("Pi 的資料表上有 trigger");
  return true;
}

const ids = (set: Iterable<number>) => JSON.stringify([...set]);
const IN = "(SELECT value FROM json_each(?))";
const PARENT = "json_extract(record, '$.parent.conversationId')";
const C_PARENT = "json_extract(c.record, '$.parent.conversationId')";

/** The tars conversation with content that links to each Pi conversation. */
function piLinks(
  db: Database,
): Map<number, { id: string; forkOf: string | null; forkEntry: number | null }> {
  const rows = db
    .query(
      `SELECT id, pi_conv_id AS pi, fork_of AS forkOf, fork_entry AS forkEntry FROM conversations
       WHERE pi_conv_id IS NOT NULL AND content_deleted_at IS NULL`,
    )
    .all() as { id: string; pi: number; forkOf: string | null; forkEntry: number | null }[];
  return new Map(rows.map((r) => [r.pi, r]));
}

/**
 * Every Pi conversation that goes with the tars one linked to `root`: those owned by one in the set,
 * and orphan forks of one in the set (no tars link and no entry of their own, left by a crash
 * between Pi's fork and tars's link), repeated until a round adds none.
 */
function piClosure(
  db: Database,
  root: number | null,
  linked: ReadonlyMap<number, unknown>,
): number[] {
  if (root === null) return [];
  const set = new Set([root]);
  const owned = db.query(`SELECT id FROM pi_conversations WHERE owner_conversation_id IN ${IN}`);
  const forks = db.query(
    `SELECT c.id FROM pi_conversations c WHERE ${C_PARENT} IN ${IN}
     AND NOT EXISTS (SELECT 1 FROM pi_entries e WHERE e.conversation_id = c.id)`,
  );
  for (let grew = true; grew;) {
    grew = false;
    const found = [
      ...(owned.all(ids(set)) as { id: number }[]),
      ...(forks.all(ids(set)) as { id: number }[]).filter((r) => !linked.has(r.id)),
    ];
    for (const { id } of found)
      if (!set.has(id)) {
        set.add(id);
        grew = true;
      }
  }
  return [...set];
}

/**
 * Forks agree on both sides: each tars fork names the Pi conversation its Pi row forked from, and
 * each Pi fork is an orphan or a tars fork's. Conversations whose content is gone take no part.
 */
function checkForks(db: Database, linked: ReturnType<typeof piLinks>): void {
  const bad: string[] = [];
  const parentOf = db.query(
    `SELECT json_extract(record, '$.parent.conversationId') AS conv,
       json_extract(record, '$.parent.at') AS at FROM pi_conversations WHERE id = ?`,
  );
  const tars = db.query(
    "SELECT pi_conv_id AS pi, content_deleted_at AS gone FROM conversations WHERE id = ?",
  );
  const piOf = (id: string) => tars.get(id) as { pi: number | null; gone: number | null } | null;
  for (const [pi, x] of linked) {
    if (x.forkOf === null) continue;
    const row = parentOf.get(pi) as { conv: number | null; at: number | null } | null;
    const source = piOf(x.forkOf);
    if (
      row === null ||
      source === null ||
      source.gone !== null ||
      row.conv !== source.pi ||
      row.at !== x.forkEntry
    )
      bad.push(`對話 ${x.id}`);
  }
  const piForks = db
    .query(
      `SELECT c.id, ${C_PARENT} AS conv,
         json_extract(c.record, '$.parent.at') AS at,
         EXISTS (SELECT 1 FROM pi_entries e WHERE e.conversation_id = c.id) AS used
       FROM pi_conversations c WHERE ${C_PARENT} IS NOT NULL`,
    )
    .all() as { id: number; conv: number; at: number; used: number }[];
  for (const y of piForks) {
    const x = linked.get(y.id);
    if (x === undefined) {
      if (y.used !== 0) bad.push(`Pi 對話 ${y.id}`);
      continue;
    }
    const source = x.forkOf === null ? null : piOf(x.forkOf);
    if (source === null || source.pi !== y.conv || x.forkEntry !== y.at)
      bad.push(`Pi 對話 ${y.id}`);
  }
  if (bad.length > 0)
    throw new TarsError(
      `分叉的紀錄在 tars 與 Pi 兩邊不一致，沒有刪除任何內容：${[...new Set(bad)].join("、")}`,
    );
}

function measure(db: Database, conv: Conversation, pi: readonly number[]): DeleteTarget {
  const items = db
    .query(`SELECT COUNT(*) AS n, ${blob("body")} AS b FROM items WHERE conv_id = ?`)
    .get(conv.id) as { n: number; b: number };
  const calls = db
    .query(`SELECT COUNT(*) AS n, ${blob("input")} AS b FROM tool_calls WHERE conv_id = ?`)
    .get(conv.id) as { n: number; b: number };
  const approvals = db
    .query(`SELECT COUNT(*) AS n, ${blob("fields")} AS b FROM approvals WHERE conv_id = ?`)
    .get(conv.id) as { n: number; b: number };
  const piRows = pi.length === 0 ? { entries: 0, bytes: 0 } : piMeasure(db, pi);
  return {
    conv,
    items: items.n,
    toolCalls: calls.n,
    approvals: approvals.n,
    bytes: items.b + calls.b + approvals.b + Buffer.byteLength(conv.title) + piRows.bytes,
    piEntries: piRows.entries,
    pi,
  };
}

/** The documents a set of Pi conversations owns, directly or through their tasks. */
const PI_DOCS = `SELECT id FROM pi_documents WHERE (scope_kind = 'conversation' AND owner_id IN ${IN})
  OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id IN ${IN}))`;

function piMeasure(db: Database, pi: readonly number[]): { entries: number; bytes: number } {
  const set = ids(pi);
  const sum = (sql: string, ...p: string[]) => (db.query(sql).get(...p) as { n: number }).n;
  const rec = (table: string, column: string) =>
    sum(`SELECT ${blob("record")} AS n FROM ${table} WHERE ${column} IN ${IN}`, set);
  return {
    entries: sum(`SELECT COUNT(*) AS n FROM pi_entries WHERE conversation_id IN ${IN}`, set),
    bytes:
      rec("pi_entries", "conversation_id") +
      rec("pi_tasks", "conversation_id") +
      rec("pi_submissions", "conversation_id") +
      rec("pi_conversations", "id") +
      sum(`SELECT ${blob("record")} AS n FROM pi_documents WHERE id IN (${PI_DOCS})`, set, set) +
      sum(
        `SELECT ${blob("content")} AS n FROM pi_document_revisions WHERE document_id IN (${PI_DOCS})`,
        set,
        set,
      ),
  };
}

/**
 * The archived conversations whose content --delete-archived takes now: archived before `cutoff`,
 * not yet cleared, oldest archive first. `wiki` names those the knowledge base still holds back.
 * `only` limits what may be taken to those (the confirmed ones); the others are left out of both
 * lists. A database without the version 7 column has none cleared; one without archiving, none.
 */
export function planDeletion(
  db: Database,
  cutoff: number,
  wiki: (ids: readonly string[]) => ReadonlyMap<string, "wiki" | "wiki_unread">,
  check: PiDeleteCheck,
  only?: ReadonlySet<string>,
): DeletePlan {
  if (!hasArchivedAt(db)) return { take: [], skip: [] };
  const pi = piGuard(db, check);
  const old = (
    db
      .query(
        `SELECT * FROM conversations WHERE archived_at IS NOT NULL AND archived_at < ?${withContent(db)}
         ORDER BY archived_at, id`,
      )
      .all(cutoff) as (ConversationRow & { pi_conv_id?: number | null })[]
  )
    .filter((r) => only === undefined || only.has(r.id))
    .map((r) => ({ conv: toConversation(r), pi: r.pi_conv_id ?? null }));
  const held = wiki(old.map((c) => c.conv.id));
  const child = db.query(
    "SELECT 1 FROM conversations WHERE parent_id = ? AND archived_at IS NULL LIMIT 1",
  );
  const linked = pi ? piLinks(db) : new Map<number, never>();
  if (pi) checkForks(db, linked);
  const closure = new Map(old.map((c) => [c.conv.id, pi ? piClosure(db, c.pi, linked) : []]));
  const own = (id: string) => closure.get(id) ?? [];

  // Prepared only with Pi's tables there; without them every closure is empty.
  const piForks = pi
    ? db.query(`SELECT id FROM pi_conversations WHERE ${PARENT} IN ${IN}`)
    : undefined;
  const tarsForks = hasColumn(db, "fork_of")
    ? db.query("SELECT id FROM conversations WHERE fork_of = ? AND content_deleted_at IS NULL")
    : undefined;
  const live =
    pi &&
    db.query(
      `SELECT EXISTS (SELECT 1 FROM pi_tasks WHERE status != 'terminal' AND conversation_id IN ${IN})
       OR EXISTS (SELECT 1 FROM pi_submissions WHERE status IN ('queued', 'placed')
         AND conversation_id IN ${IN}) AS n`,
    );
  /** fork and pi_live: what this version cannot clear, so named before the knowledge base. */
  const piBlock = (id: string, take: ReadonlySet<string>): DeleteBlock | undefined => {
    const set = own(id);
    if (piForks && set.length > 0) {
      const going = new Set([...take].flatMap(own));
      if ((piForks.all(ids(set)) as { id: number }[]).some((r) => !going.has(r.id))) return "fork";
    }
    if ((tarsForks?.all(id) as { id: string }[] | undefined)?.some((r) => !take.has(r.id)))
      return "fork";
    if (live && set.length > 0 && (live.get(ids(set), ids(set)) as { n: number }).n !== 0)
      return "pi_live";
    return undefined;
  };

  const why = new Map<string, DeleteBlock>();
  for (const { conv } of old) {
    const first =
      archiveBlocker(db, conv.id) ?? (child.get(conv.id) !== null ? "child" : undefined);
    if (first !== undefined) why.set(conv.id, first);
  }
  const take = new Set(old.map((c) => c.conv.id).filter((id) => !why.has(id) && !held.has(id)));
  // Taking one out can block another (its fork source), so until a round takes none out.
  for (let shrank = true; shrank;) {
    shrank = false;
    for (const id of take) {
      const block = piBlock(id, take);
      if (block === undefined) continue;
      take.delete(id);
      why.set(id, block);
      shrank = true;
    }
  }
  for (const [id, w] of held) if (!why.has(id)) why.set(id, piBlock(id, take) ?? w);
  return {
    take: old.filter((c) => take.has(c.conv.id)).map((c) => measure(db, c.conv, own(c.conv.id))),
    skip: old.flatMap(({ conv }) => {
      const w = why.get(conv.id);
      return w === undefined ? [] : [{ conv, why: w }];
    }),
  };
}

/** Every Pi row of the conversations in `set`, the documents of their tasks included. */
function deletePiRows(db: Database, set: readonly number[]): number {
  const s = ids(set);
  db.run(`DELETE FROM pi_document_revisions WHERE document_id IN (${PI_DOCS})`, [s, s]);
  db.run(`DELETE FROM pi_documents WHERE id IN (${PI_DOCS})`, [s, s]);
  db.run(`DELETE FROM pi_entries WHERE conversation_id IN ${IN}`, [s]);
  db.run(`DELETE FROM pi_tasks WHERE conversation_id IN ${IN}`, [s]);
  db.run(`DELETE FROM pi_submissions WHERE conversation_id IN ${IN}`, [s]);
  return db.run(`DELETE FROM pi_conversations WHERE id IN ${IN}`, [s]).changes;
}

/** Before the deletion commits: nothing it leaves points at a Pi conversation that is gone. */
function auditPi(db: Database, deleted: number, expected: number): void {
  const fail = (why: string) => {
    throw new TarsError(`刪除前的檢查沒有通過（${why}），沒有刪除任何內容`);
  };
  if (deleted !== expected) fail(`刪了 ${deleted} 個 Pi 對話，應該是 ${expected} 個`);
  const dangling = db
    .query(
      `SELECT c.id FROM pi_conversations c WHERE
         (${C_PARENT} IS NOT NULL AND NOT EXISTS
           (SELECT 1 FROM pi_conversations p WHERE p.id = ${C_PARENT}))
         OR (c.owner_conversation_id IS NOT NULL AND NOT EXISTS
           (SELECT 1 FROM pi_conversations o WHERE o.id = c.owner_conversation_id))`,
    )
    .all() as { id: number }[];
  if (dangling.length > 0) fail(`Pi 對話 ${dangling.map((d) => d.id).join("、")} 指向已刪的對話`);
  const lost = db
    .query(
      `SELECT c.id FROM conversations c WHERE c.content_deleted_at IS NULL AND (
         (c.pi_conv_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pi_conversations p WHERE p.id = c.pi_conv_id))
         OR (c.fork_of IS NOT NULL AND EXISTS (SELECT 1 FROM conversations f WHERE f.id = c.fork_of
           AND f.pi_conv_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pi_conversations p WHERE p.id = f.pi_conv_id))))`,
    )
    .all() as { id: string }[];
  if (lost.length > 0) fail(`對話 ${lost.map((l) => l.id).join("、")} 的 Pi 資料不在了`);
}

/**
 * Clears what the plan takes and `confirmed` names, in one transaction with the record of it. The
 * plan is made again inside the transaction: one confirmed that can no longer go (a turn started,
 * a continuation opened) stays; one that became deletable after the confirmation (the knowledge
 * base caught up meanwhile) is `late` and stays too, for a run that shows it. A run killed or failing
 * part way leaves every conversation as it was, and the next run plans the same. Kept for the
 * spend and the audit: the conversation, turn and usage rows, and each tool call's and approval's
 * row with its hash, state and times; gone: the messages (items and Pi's rows), the tool input,
 * the approved fields and the title. secure_delete writes zeros over what is freed, so the text
 * does not stay in the file's free pages.
 */
export function deleteArchivedContent(
  db: Database,
  plan: (only?: ReadonlySet<string>) => DeletePlan,
  at: number,
  days: number,
  confirmed: ReadonlySet<string>,
  hooks: DeleteHooks = {},
): DeleteDone {
  db.exec("PRAGMA secure_delete=ON");
  return db
    .transaction((): DeleteDone => {
      const now = plan();
      const mine = plan(confirmed);
      const p = {
        take: mine.take,
        skip: now.skip,
        late: now.take.filter((t) => !confirmed.has(t.conv.id)),
      };
      hooks.afterPlan?.(db);
      if (p.take.length === 0) return p;
      const piSet = [...new Set(p.take.flatMap((t) => t.pi))];
      const piDeleted = piSet.length === 0 ? 0 : deletePiRows(db, piSet);
      hooks.afterPiDelete?.(db);
      for (const { conv } of p.take) {
        db.run("DELETE FROM items WHERE conv_id = ?", [conv.id]);
        db.run(`UPDATE tool_calls SET input = ${CLEARED} WHERE conv_id = ?`, [conv.id]);
        db.run(`UPDATE approvals SET fields = ${CLEARED} WHERE conv_id = ?`, [conv.id]);
        db.run("UPDATE conversations SET title = '', content_deleted_at = ? WHERE id = ?", [
          at,
          conv.id,
        ]);
      }
      const sum = (f: (t: DeleteTarget) => number) => p.take.reduce((n, t) => n + f(t), 0);
      db.run(
        `INSERT INTO deletions (at, days, conv_ids, items, tool_calls, approvals, bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          at,
          days,
          JSON.stringify(p.take.map((t) => t.conv.id)),
          sum((t) => t.items + t.piEntries),
          sum((t) => t.toolCalls),
          sum((t) => t.approvals),
          sum((t) => t.bytes),
        ],
      );
      if (hasPiTables(db)) auditPi(db, piDeleted, piSet.length);
      return p;
    })
    .immediate();
}

/** A full id, or a tail of at least 4 characters that names exactly one conversation. */
export function findConversation(db: Database, idOrSuffix: string): Conversation {
  if (idOrSuffix.length < 4) throw new TarsError("對話編號至少要 4 碼");
  const rows = db
    .query("SELECT * FROM conversations WHERE id = ?1 OR substr(id, -length(?1)) = ?1")
    .all(idOrSuffix) as ConversationRow[];
  if (rows.length === 0) throw new TarsError(`沒有對話 ${idOrSuffix}；列出：tars chat --list`);
  if (rows.length > 1)
    throw new TarsError(
      `${idOrSuffix} 對到 ${rows.length} 個對話，請給更長的編號：\n${rows.map((r) => `  ${r.id}  ${r.title}`).join("\n")}`,
    );
  return usable(rows[0] as ConversationRow);
}

export interface TurnRow {
  readonly id: string;
  readonly convId: string;
  readonly kind: string;
  readonly state: string;
  readonly startedAt: number;
}

const TURN_COLUMNS = "id, conv_id AS convId, kind, state, started_at AS startedAt";

/** The turn a browser's turn.submit started, by the id the browser gave it. */
export const findTurnByRequest = (db: Database, requestId: string): TurnRow | undefined =>
  (db
    .query(`SELECT ${TURN_COLUMNS} FROM turns WHERE request_id = ?`)
    .get(requestId) as TurnRow | null) ?? undefined;

/** Made once by migration 5: a different value means a different database. */
export const readEpoch = (db: Database): string =>
  (db.query("SELECT value FROM meta WHERE key = 'epoch'").get() as { value: string }).value;

/** A full id, or a tail of at least 4 characters that names exactly one turn of `convId`. */
export function findTurn(db: Database, convId: string, idOrSuffix: string): TurnRow {
  if (idOrSuffix.length < 4) throw new TarsError("回合編號至少要 4 碼");
  const rows = db
    .query(
      `SELECT ${TURN_COLUMNS} FROM turns
       WHERE conv_id = ?2 AND (id = ?1 OR substr(id, -length(?1)) = ?1)`,
    )
    .all(idOrSuffix, convId) as TurnRow[];
  if (rows.length === 0) throw new TarsError(`對話 ${shortId(convId)} 沒有回合 ${idOrSuffix}`);
  if (rows.length > 1)
    throw new TarsError(
      `${idOrSuffix} 對到 ${rows.length} 個回合，請給更長的編號：\n${rows.map((r) => `  ${r.id}`).join("\n")}`,
    );
  return rows[0] as TurnRow;
}

export function createConversation(
  db: Database,
  c: {
    id: string;
    text: string;
    provider: Provider;
    model: string;
    effort: Effort;
    now: number;
    parentId?: string;
    /** Contract 10: the source conversation and the Pi entry this one forks at. */
    fork?: { readonly of: string; readonly entry: number };
  },
): void {
  // parent_id and the fork columns are named only when used: test fixtures that build an older
  // schema (versions 1–3) have no such columns and still create conversations through here.
  const extra: [string, string | number][] = [
    ...(c.parentId === undefined ? [] : [["parent_id", c.parentId] as [string, string]]),
    ...(c.fork === undefined
      ? []
      : [
          ["fork_of", c.fork.of] as [string, string],
          ["fork_entry", c.fork.entry] as [string, number],
        ]),
  ];
  db.run(
    `INSERT INTO conversations (id, title, provider, model, effort, created_at, updated_at${extra.map(([k]) => `, ${k}`).join("")})
     VALUES (?, ?, ?, ?, ?, ?, ?${", ?".repeat(extra.length)})`,
    [
      c.id,
      // A skill's message is titled as the owner typed it, not by its instruction to the model.
      [...shownUserText(c.text).trim()].slice(0, TITLE_CHARS).join(""),
      c.provider,
      c.model,
      c.effort,
      c.now,
      c.now,
      ...extra.map(([, v]) => v),
    ],
  );
}

export function setConversationEffort(db: Database, id: string, effort: Effort): void {
  db.run("UPDATE conversations SET effort = ? WHERE id = ?", [effort, id]);
}

/** What the last finalized chat request saw, for the next estimate and cache check. */
export function setRequestState(
  db: Database,
  id: string,
  s: { totalInput: number; at: number | null; prefixKey: string | null },
): void {
  db.run(
    `UPDATE conversations SET last_total_input_tokens = ?, last_request_at = ?, last_prefix_key = ?
     WHERE id = ?`,
    [s.totalInput, s.at, s.prefixKey, id],
  );
}

export function beginTurn(
  db: Database,
  t: {
    id: string;
    convId: string;
    kind: TurnKind;
    effort: Effort | null;
    now: number;
    requestId?: string;
  },
): void {
  db.run(
    "INSERT INTO turns (id, conv_id, kind, state, effort, started_at) VALUES (?, ?, ?, 'running', ?, ?)",
    [t.id, t.convId, t.kind, t.effort, t.now],
  );
  // In the caller's transaction: a request_id already taken throws and nothing is kept.
  if (t.requestId !== undefined)
    db.run("UPDATE turns SET request_id = ? WHERE id = ?", [t.requestId, t.id]);
}

export function addTurnRequest(db: Database, turnId: string): void {
  db.run("UPDATE turns SET requests = requests + 1 WHERE id = ?", [turnId]);
}

export function turnRequests(db: Database, turnId: string): number {
  return (db.query("SELECT requests FROM turns WHERE id = ?").get(turnId) as { requests: number })
    .requests;
}

export function endTurn(
  db: Database,
  t: {
    id: string;
    convId: string;
    state: Exclude<TurnState, "running">;
    reason?: ReasonCode;
    now: number;
  },
): void {
  db.run("UPDATE turns SET state = ?, reason = ?, ended_at = ? WHERE id = ?", [
    t.state,
    t.reason ?? null,
    t.now,
    t.id,
  ]);
  db.run("UPDATE conversations SET updated_at = ? WHERE id = ?", [t.now, t.convId]);
}

/** Appends items with the next seqs. Rows in items are never updated or deleted. */
export function appendItems(
  db: Database,
  convId: string,
  turnId: string,
  items: readonly NewItem[],
  now: number,
): number[] {
  const insert = db.prepare(
    `INSERT INTO items (conv_id, seq, turn_id, step, kind, body, created_at)
     VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM items WHERE conv_id = ?), ?, ?, ?, ?, ?)
     RETURNING seq`,
  );
  return items.map(
    (item) =>
      (
        insert.get(
          convId,
          convId,
          turnId,
          item.step,
          item.kind,
          JSON.stringify(item.body),
          now,
        ) as {
          seq: number;
        }
      ).seq,
  );
}

interface ItemRow {
  seq: number;
  turn_id: string;
  step: number;
  kind: Item["kind"];
  body: string;
}

const toItem = (r: ItemRow) =>
  ({ seq: r.seq, turnId: r.turn_id, step: r.step, kind: r.kind, body: JSON.parse(r.body) }) as Item;

export function readItems(db: Database, convId: string): Item[] {
  return (
    db
      .query("SELECT seq, turn_id, step, kind, body FROM items WHERE conv_id = ? ORDER BY seq")
      .all(convId) as ItemRow[]
  ).map(toItem);
}

/**
 * Up to `limit` items before seq `before` (all of them without it), oldest first; `more` says
 * whether there are earlier ones.
 */
export function readItemsPage(
  db: Database,
  convId: string,
  page: { before?: number; limit: number },
): { items: Item[]; more: boolean } {
  const rows = db
    .query(
      `SELECT seq, turn_id, step, kind, body FROM items WHERE conv_id = ? AND seq < ?
       ORDER BY seq DESC LIMIT ?`,
    )
    .all(convId, page.before ?? Number.MAX_SAFE_INTEGER, page.limit + 1) as ItemRow[];
  return { items: rows.slice(0, page.limit).reverse().map(toItem), more: rows.length > page.limit };
}

/** Whether an owner's message already sent the form of that ui_show call. */
export function uiCallSent(db: Database, convId: string, callId: string): boolean {
  return (
    db
      .query(
        "SELECT 1 FROM items WHERE conv_id = ? AND kind = 'user' AND json_extract(body, '$.uiCall') = ?",
      )
      .get(convId, callId) !== null
  );
}

/** The items a request can need: from the latest compaction's first kept item on. */
export function readActiveItems(db: Database, convId: string): Item[] {
  return (
    db
      .query(
        `SELECT seq, turn_id, step, kind, body FROM items WHERE conv_id = ?1 AND seq >= COALESCE(
           (SELECT json_extract(body, '$.firstKeptSeq') FROM items
            WHERE conv_id = ?1 AND kind = 'compaction' ORDER BY seq DESC LIMIT 1), 0)
         ORDER BY seq`,
      )
      .all(convId) as ItemRow[]
  ).map(toItem);
}

/**
 * The seq of the usage item of the last chat request that finalized: the items after it (its
 * own answer included) are what the next request adds to that request's measured input.
 */
export function lastFinalUsageSeq(db: Database, convId: string): number {
  const row = db
    .query(
      `SELECT i.seq FROM items i
       JOIN usage u ON u.id = json_extract(i.body, '$.usageId')
       JOIN turns t ON t.id = u.turn_id
       WHERE i.conv_id = ? AND i.kind = 'usage' AND u.state = 'final' AND t.kind = 'chat'
       ORDER BY i.seq DESC LIMIT 1`,
    )
    .get(convId) as { seq: number } | null;
  return row?.seq ?? 0;
}

export function recordToolCalls(
  db: Database,
  calls: readonly {
    id: string;
    turnId: string;
    convId: string;
    step: number;
    providerCallId: string;
    name: string;
    input: unknown;
  }[],
): void {
  const insert = db.prepare(
    `INSERT INTO tool_calls (id, turn_id, conv_id, step, provider_call_id, name, input, state)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'received')`,
  );
  for (const c of calls)
    insert.run(c.id, c.turnId, c.convId, c.step, c.providerCallId, c.name, JSON.stringify(c.input));
}

export function setToolCallState(
  db: Database,
  id: string,
  state: ToolCallState,
  extra: { childPid?: number; childStart?: string | null; now?: number } = {},
): void {
  db.run(
    `UPDATE tool_calls SET state = ?,
       child_pid = COALESCE(?, child_pid), child_start = COALESCE(?, child_start),
       started_at = COALESCE(?, started_at)
     WHERE id = ?`,
    [state, extra.childPid ?? null, extra.childStart ?? null, extra.now ?? null, id],
  );
}

/**
 * The tool result item and the call's end state in one transaction, so a crash leaves either
 * both or neither; reconcile relies on that. A call that already has its result is left alone.
 */
export function finishToolCall(
  db: Database,
  call: { id: string; turnId: string; convId: string; step: number },
  result: Omit<ToolResultBody, "callId" | "status"> & { status: ToolCallEndState },
  now: number,
): ToolResultItem | undefined {
  return db.transaction(() => {
    if (hasToolResult(db, call.convId, call.id)) return undefined;
    const body: ToolResultBody = { callId: call.id, ...result };
    const [seq] = appendItems(
      db,
      call.convId,
      call.turnId,
      [{ kind: "tool_result", step: call.step, body }],
      now,
    );
    db.run("UPDATE tool_calls SET state = ?, ended_at = ?, child_pid = NULL WHERE id = ?", [
      result.status,
      now,
      call.id,
    ]);
    return {
      seq: seq as number,
      turnId: call.turnId,
      step: call.step,
      kind: "tool_result" as const,
      body,
    };
  })();
}

export function hasToolResult(db: Database, convId: string, callId: string): boolean {
  return (
    db
      .query(
        "SELECT 1 FROM items WHERE conv_id = ? AND kind = 'tool_result' AND json_extract(body, '$.callId') = ?",
      )
      .get(convId, callId) !== null
  );
}

interface ToolCallDbRow {
  id: string;
  turn_id: string;
  conv_id: string;
  step: number;
  provider_call_id: string;
  name: string;
  input: string;
  state: ToolCallState;
  child_pid: number | null;
  child_start: string | null;
}

export function unfinishedToolCalls(db: Database): ToolCallRow[] {
  return (
    db
      .query(
        "SELECT * FROM tool_calls WHERE state IN ('received', 'pending_approval', 'approved', 'running') ORDER BY rowid",
      )
      .all() as ToolCallDbRow[]
  ).map((r) => ({
    id: r.id,
    turnId: r.turn_id,
    convId: r.conv_id,
    step: r.step,
    providerCallId: r.provider_call_id,
    name: r.name,
    input: JSON.parse(r.input),
    state: r.state,
    childPid: r.child_pid,
    childStart: r.child_start,
  }));
}

/**
 * Step 8 of a compaction, in one transaction: the summary item, the conversation's request
 * state reset (the old cache cannot serve a shorter prompt that starts with a summary), and the
 * turn completed. The caller finalizes the usage row inside the same transaction.
 */
export function finishCompaction(
  db: Database,
  c: { convId: string; turnId: string; body: CompactionBody; now: number },
): number {
  const [seq] = appendItems(
    db,
    c.convId,
    c.turnId,
    [{ kind: "compaction", step: 1, body: c.body }],
    c.now,
  );
  setRequestState(db, c.convId, { totalInput: 0, at: null, prefixKey: null });
  endTurn(db, { id: c.turnId, convId: c.convId, state: "completed", now: c.now });
  return seq as number;
}

// --- The Pi engine's rows (contracts 2, 3, 6, 12).

/** The tars conversation linked to a Pi conversation, while its content is kept. */
export function convByPi(db: Database, piConvId: number): string | undefined {
  const r = db
    .query("SELECT id FROM conversations WHERE pi_conv_id = ? AND content_deleted_at IS NULL")
    .get(piConvId) as { id: string } | null;
  return r?.id;
}

/** Every conversation start() reads: linked to Pi, content kept. */
export function piConversations(db: Database): { id: string; piConvId: number }[] {
  return db
    .query(
      `SELECT id, pi_conv_id AS piConvId FROM conversations
       WHERE content_deleted_at IS NULL AND pi_conv_id IS NOT NULL ORDER BY created_at, id`,
    )
    .all() as { id: string; piConvId: number }[];
}

/** Up Pi's owner links to the conversation no task owns: the one tars's input reaches. */
export function piRoot(db: Database, piConvId: number): number {
  let id = piConvId;
  for (const seen = new Set<number>(); !seen.has(id);) {
    seen.add(id);
    const r = db
      .query("SELECT owner_conversation_id AS owner FROM pi_conversations WHERE id = ?")
      .get(id) as { owner: number | null } | null;
    if (r === null || r.owner === null) return id;
    id = r.owner;
  }
  return id;
}

/** B2: the link, and the projection cursor where the conversation's own entries start. */
export function linkPi(db: Database, convId: string, piConvId: number): void {
  db.transaction(() =>
    db.run(
      `UPDATE conversations SET pi_conv_id = ?, pi_projected = COALESCE(fork_entry, 0)
       WHERE id = ? AND pi_conv_id IS NULL`,
      [piConvId, convId],
    ),
  ).immediate();
}

export function setThinkingKey(db: Database, convId: string, key: string): void {
  db.run("UPDATE conversations SET thinking_key = ? WHERE id = ?", [key, convId]);
}

export function runningTurnId(db: Database, convId: string): string | undefined {
  const r = db
    .query("SELECT id FROM turns WHERE conv_id = ? AND state = 'running'")
    .get(convId) as { id: string } | null;
  return r?.id;
}

export function turnByRequest(
  db: Database,
  requestId: string,
): { id: string; convId: string } | undefined {
  const r = db
    .query("SELECT id, conv_id AS convId FROM turns WHERE request_id = ?")
    .get(requestId) as { id: string; convId: string } | null;
  return r ?? undefined;
}

export function turnRow(db: Database, id: string): { state: TurnState; reason: string | null } {
  return db.query("SELECT state, reason FROM turns WHERE id = ?").get(id) as {
    state: TurnState;
    reason: string | null;
  };
}

export const turnState = (db: Database, id: string) => turnRow(db, id).state;

/** The turn's model requests so far: its usage rows of a first attempt. */
export function requestSteps(db: Database, turnId: string): number {
  return (
    db.query("SELECT COUNT(*) AS n FROM usage WHERE turn_id = ? AND attempt = 1").get(turnId) as {
      n: number;
    }
  ).n;
}

/** The sum over the turn's finalized requests. */
export function turnUsage(db: Database, turnId: string) {
  const r = db
    .query(
      `SELECT COALESCE(SUM(uncached_input_tokens), 0) AS u, COALESCE(SUM(cache_read_tokens), 0) AS r,
         COALESCE(SUM(cache_write_tokens), 0) AS w, COALESCE(SUM(output_tokens), 0) AS o,
         COALESCE(SUM(thinking_tokens), 0) AS t
       FROM usage WHERE turn_id = ? AND state = 'final'`,
    )
    .get(turnId) as { u: number; r: number; w: number; o: number; t: number };
  return {
    uncachedInputTokens: r.u,
    cacheReadTokens: r.r,
    cacheWriteTokens: r.w,
    outputTokens: r.o,
    thinkingTokens: r.t,
  };
}

/** B4, or a compaction's summary: the entry the turn starts at, written once. */
export function setEntryStart(db: Database, turnId: string, entry: number): void {
  db.run("UPDATE turns SET pi_entry_start = ? WHERE id = ? AND pi_entry_start IS NULL", [
    entry,
    turnId,
  ]);
}

export function setTurnCompaction(db: Database, turnId: string, info: object): void {
  db.run("UPDATE turns SET compaction = ? WHERE id = ?", [JSON.stringify(info), turnId]);
}

export function turnPiTask(db: Database, turnId: string): number | null {
  return (
    db.query("SELECT pi_task_id AS t FROM turns WHERE id = ?").get(turnId) as { t: number | null }
  ).t;
}

/** Running turns whose start entry was not recorded: start() looks them up by requestId. */
export function unplacedTurns(
  db: Database,
): { id: string; kind: TurnKind; piTaskId: number | null; piConvId: number }[] {
  return db
    .query(
      `SELECT t.id, t.kind, t.pi_task_id AS piTaskId, c.pi_conv_id AS piConvId
       FROM turns t JOIN conversations c ON c.id = t.conv_id
       WHERE t.state = 'running' AND t.pi_entry_start IS NULL
         AND c.pi_conv_id IS NOT NULL AND c.content_deleted_at IS NULL`,
    )
    .all() as { id: string; kind: TurnKind; piTaskId: number | null; piConvId: number }[];
}

/**
 * Contract 12, in beforeCompact: the conversation's one running compaction turn takes Pi's task,
 * before Pi writes the summary. A rerun after a restart writes the same value.
 */
export function bindCompaction(
  db: Database,
  piConvId: number,
  taskId: number,
  info: { replacedCount: number; replacedTokens: number },
): boolean {
  return db
    .transaction(() => {
      const turns = db
        .query(
          `SELECT t.id, t.compaction FROM turns t JOIN conversations c ON c.id = t.conv_id
           WHERE c.pi_conv_id = ? AND c.content_deleted_at IS NULL
             AND t.state = 'running' AND t.kind = 'compaction'`,
        )
        .all(piConvId) as { id: string; compaction: string | null }[];
      const turn = turns[0];
      if (turns.length !== 1 || turn === undefined) return false;
      const before = JSON.parse(turn.compaction ?? "{}") as { tokensBefore?: number };
      const merged = {
        ...before,
        replacedCount: info.replacedCount,
        keptTokens: Math.max(0, (before.tokensBefore ?? 0) - info.replacedTokens),
      };
      return (
        db.run(
          `UPDATE turns SET pi_task_id = ?, compaction = ?
           WHERE id = ? AND (pi_task_id IS NULL OR pi_task_id = ?)`,
          [taskId, JSON.stringify(merged), turn.id, taskId],
        ).changes === 1
      );
    })
    .immediate();
}

/** The compaction row a turn's projection wrote. */
export function compactionItem(db: Database, turnId: string): Item | undefined {
  const r = db
    .query(
      "SELECT seq, turn_id, step, kind, body FROM items WHERE turn_id = ? AND kind = 'compaction' AND sub = 0",
    )
    .get(turnId) as {
    seq: number;
    turn_id: string;
    step: number;
    kind: string;
    body: string;
  } | null;
  return r === null
    ? undefined
    : ({
        seq: r.seq,
        turnId: r.turn_id,
        step: r.step,
        kind: r.kind,
        body: JSON.parse(r.body),
      } as Item);
}

/** engine.abort's first step: the running turn ends aborted. */
export function abortRunning(db: Database, convId: string, now: number): string | undefined {
  const id = runningTurnId(db, convId);
  if (id === undefined) return undefined;
  db.run("UPDATE turns SET state = 'aborted', ended_at = ? WHERE id = ? AND state = 'running'", [
    now,
    id,
  ]);
  db.run("UPDATE conversations SET updated_at = ? WHERE id = ?", [now, convId]);
  return id;
}

/** An error row: written only by finishTurn and writeMissingTurnErrors (contract 3). */
export function insertErrorItem(
  db: Database,
  e: { convId: string; turnId: string; step: number; body: ErrorBody; now: number },
): number {
  return (
    db
      .query(
        `INSERT INTO items (conv_id, seq, turn_id, step, kind, body, created_at)
         VALUES (?1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM items WHERE conv_id = ?1), ?2, ?3, 'error', ?4, ?5)
         RETURNING seq`,
      )
      .get(e.convId, e.turnId, e.step, JSON.stringify(e.body), e.now) as { seq: number }
  ).seq;
}

/** Contract 10, condition 3: the source shows this entry as a reply of a completed turn. */
export function forkable(db: Database, convId: string, at: number): boolean {
  return (
    db
      .query(
        `SELECT 1 FROM items i JOIN turns t ON t.id = i.turn_id
         WHERE i.conv_id = ? AND i.pi_entry = ? AND i.sub = 0 AND i.kind = 'assistant' AND t.state = 'completed'`,
      )
      .get(convId, at) !== null
  );
}

/**
 * A turn's end, once: the error row only when this call moved it off running, so a second
 * call writes nothing. A completed compaction also resets the request state (finishCompaction).
 */
export function finishTurn(
  db: Database,
  t: {
    id: string;
    convId: string;
    state: Exclude<TurnState, "running">;
    reason?: ReasonCode;
    error?: ErrorBody;
    now: number;
  },
): boolean {
  return db
    .transaction(() => {
      const changed =
        db.run(
          "UPDATE turns SET state = ?, reason = ?, ended_at = ? WHERE id = ? AND state = 'running'",
          [t.state, t.reason ?? null, t.now, t.id],
        ).changes === 1;
      if (!changed) return false;
      db.run("UPDATE conversations SET updated_at = ? WHERE id = ?", [t.now, t.convId]);
      if (t.error !== undefined) {
        const step = (
          db
            .query("SELECT COALESCE(MAX(step), 0) AS step FROM items WHERE turn_id = ?")
            .get(t.id) as { step: number }
        ).step;
        insertErrorItem(db, { convId: t.convId, turnId: t.id, step, body: t.error, now: t.now });
      }
      const kind = (db.query("SELECT kind FROM turns WHERE id = ?").get(t.id) as { kind: string })
        .kind;
      if (kind === "compaction" && t.state === "completed")
        setRequestState(db, t.convId, { totalInput: 0, at: null, prefixKey: null });
      return true;
    })
    .immediate();
}

/** The gate's first write: the call's row, once, before any approval row points at it. */
export function receiveToolCall(
  db: Database,
  c: {
    id: string;
    turnId: string;
    convId: string;
    step: number;
    providerCallId: string;
    name: string;
    input: unknown;
    piTaskId: number;
    now: number;
  },
): void {
  db.run(
    `INSERT INTO tool_calls (id, turn_id, conv_id, step, provider_call_id, name, input, state, pi_task_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'received', ?) ON CONFLICT (id) DO NOTHING`,
    [
      c.id,
      c.turnId,
      c.convId,
      c.step,
      c.providerCallId,
      c.name,
      JSON.stringify(c.input ?? {}),
      c.piTaskId,
    ],
  );
}

const OPEN_STATES = "('received', 'pending_approval', 'approved', 'running')";

/** A call's end, unless it already has one. */
export function settleToolCall(
  db: Database,
  id: string,
  state: ToolCallEndState,
  now: number,
): void {
  db.run(
    `UPDATE tool_calls SET state = ?, ended_at = COALESCE(ended_at, ?), child_pid = NULL
     WHERE id = ? AND state IN ${OPEN_STATES}`,
    [state, now, id],
  );
}

/** Contract 6: the end afterTool writes, only from the state it read. */
export function settleToolCallFrom(
  db: Database,
  id: string,
  from: ToolCallState,
  to: ToolCallEndState,
  now: number,
): void {
  db.run(
    `UPDATE tool_calls SET state = ?, ended_at = COALESCE(ended_at, ?), child_pid = NULL
     WHERE id = ? AND state = ?`,
    [to, now, id, from],
  );
}

export function toolCallRow(db: Database, id: string): { state: ToolCallState } | undefined {
  return (
    (db.query("SELECT state FROM tool_calls WHERE id = ?").get(id) as {
      state: ToolCallState;
    } | null) ?? undefined
  );
}

/** The run key already written on the call, if any. */
export function toolCallKey(
  db: Database,
  id: string,
): { key: string; reused: boolean } | undefined {
  const r = db
    .query("SELECT idempotency_key AS key, key_reuse AS reuse FROM tool_calls WHERE id = ?")
    .get(id) as { key: string | null; reuse: string | null } | null;
  return r === null || r.key === null ? undefined : { key: r.key, reused: r.reuse === "reused" };
}

/**
 * Whether a call before this one, of the same answer, was not let run: the rest of the step is
 * skipped, as engine.ts's runCalls did.
 */
export function haltedBefore(db: Database, id: string): boolean {
  const entry = id.slice(0, id.indexOf(":") + 1);
  return (
    db
      .query(
        `SELECT 1 FROM tool_calls WHERE substr(id, 1, ?) = ? AND id != ?
           AND rowid < (SELECT rowid FROM tool_calls WHERE id = ?)
           AND state IN ('denied', 'expired', 'cancelled', 'interrupted', 'skipped')`,
      )
      .get(entry.length, entry, id, id) !== null
  );
}
