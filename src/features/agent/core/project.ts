// Contract 3: Pi's entries are the model context; items is their projection for every reader.
// The only writer of items' Pi content rows.
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { BlockRole, TarsUserData } from "../layers.ts";
import type { Log } from "../log.ts";
import type { TarsDb } from "../store.ts";
import type {
  AssistantState,
  CompactionBody,
  Item,
  ToolCallEndState,
  ToolResultBody,
  TurnKind,
} from "../types.ts";

const SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SUMMARY_SUFFIX = "\n</summary>";
/** Above this a sub would reach the usage rows' range. */
const MAX_CALLS = 999;
const USAGE_SUB = 1000;

const END_STATES = new Set<string>([
  "done",
  "failed",
  "denied",
  "expired",
  "cancelled",
  "skipped",
  "refused",
  "interrupted",
]);

/** A tool result Pi wrote itself, by its diagnostic code, when tars has no ended row. */
const BY_DIAGNOSTIC: Readonly<
  Record<string, { status: ToolCallEndState; refusal?: "not_offered" }>
> = {
  tool_unavailable: { status: "refused", refusal: "not_offered" },
  invalid_arguments: { status: "failed" },
  interrupted: { status: "skipped" },
  aborted: { status: "skipped" },
  abandoned: { status: "skipped" },
  restart_limit: { status: "skipped" },
};

const STATE_OF: Readonly<Record<string, AssistantState>> = {
  stop: "complete",
  toolUse: "complete",
  length: "truncated",
  aborted: "aborted",
};

type Block = { type: string; text?: string; id?: string; name?: string; arguments?: unknown };
interface Msg {
  role?: string;
  content?: string | Block[];
  stopReason?: string;
  toolCallId?: string;
  isError?: boolean;
  details?: {
    truncated?: boolean;
    exit?: number;
    refusal?: ToolResultBody["refusal"];
    toolDone?: boolean;
    viewText?: string;
  };
}

const first = (e: EntryRecord) => (e.model?.[0] ?? {}) as Msg;
const blocks = (m: Msg): Block[] =>
  typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content ?? []);
const texts = (bs: readonly Block[]) =>
  bs.filter((b) => b.type === "text").map((b) => b.text ?? "");

/** The key of a tool call: the assistant entry it came in and the model's own call id (contract 3). */
export const callKey = (entry: number, providerCallId: string) => `${entry}:${providerCallId}`;

export function stripSummary(text: string): string {
  return text.startsWith(SUMMARY_PREFIX) && text.endsWith(SUMMARY_SUFFIX)
    ? text.slice(SUMMARY_PREFIX.length, text.length - SUMMARY_SUFFIX.length)
    : text;
}

interface TurnStart {
  readonly id: string;
  readonly start: number;
  readonly kind: TurnKind;
  readonly compaction: string | null;
}

export interface ProjectionHooks {
  /** T28(c): after the n-th row of a projection transaction. */
  afterRow?(n: number): void;
}

/**
 * Contract 10: the child's items start as the source's up to the fork entry, in order, seq from 1;
 * a copied compaction's firstKeptSeq points at the child's own row. Run inside step A's transaction.
 */
export function copyForkHistory(
  db: TarsDb,
  f: { source: string; child: string; at: number },
): number {
  const last = db
    .query("SELECT MAX(seq) AS s FROM items WHERE conv_id = ? AND pi_entry = ?")
    .get(f.source, f.at) as { s: number | null };
  if (last.s === null) throw new Error(`entry ${f.at} has no row in ${f.source}`);
  const rows = db
    .query(
      `SELECT seq, turn_id, step, kind, body, created_at, pi_entry, sub, COALESCE(from_conv, conv_id) AS origin
       FROM items WHERE conv_id = ? AND seq <= ? ORDER BY seq`,
    )
    .all(f.source, last.s) as {
    seq: number;
    turn_id: string;
    step: number;
    kind: string;
    body: string;
    created_at: number;
    pi_entry: number | null;
    sub: number | null;
    origin: string;
  }[];
  const seqOf = new Map(rows.map((r, i) => [r.seq, i + 1]));
  const insert = db.query(
    `INSERT INTO items (conv_id, seq, turn_id, step, kind, body, created_at, pi_entry, sub, from_conv)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  rows.forEach((r, i) => {
    let body = r.body;
    if (r.kind === "compaction") {
      const b = JSON.parse(r.body) as { firstKeptSeq: number };
      body = JSON.stringify({ ...b, firstKeptSeq: seqOf.get(b.firstKeptSeq) ?? 0 });
    }
    insert.run(
      f.child,
      i + 1,
      r.turn_id,
      r.step,
      r.kind,
      body,
      r.created_at,
      r.pi_entry,
      r.sub,
      r.origin,
    );
  });
  return rows.length;
}

/**
 * One projection transaction over entries already read from Pi (step 4 of contract 3). Returns
 * the rows it wrote; a rerun over the same entries writes none.
 */
export function applyEntries(
  db: TarsDb,
  convId: string,
  piConvId: number,
  entries: readonly EntryRecord[],
  now: number,
  log: Log,
  hooks: ProjectionHooks = {},
): Item[] {
  return db
    .transaction(() => {
      const conv = db
        .query("SELECT pi_projected FROM conversations WHERE id = ? AND pi_conv_id = ?")
        .get(convId, piConvId) as { pi_projected: number | null } | null;
      if (conv === null) return [];
      let cursor = conv.pi_projected ?? 0;
      const turns = db
        .query(
          `SELECT id, pi_entry_start AS start, kind, compaction FROM turns
           WHERE conv_id = ? AND pi_entry_start IS NOT NULL ORDER BY pi_entry_start`,
        )
        .all(convId) as TurnStart[];
      const insert = db.query(
        `INSERT INTO items (conv_id, seq, turn_id, step, kind, body, created_at, pi_entry, sub)
         VALUES (?1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM items WHERE conv_id = ?1), ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT (conv_id, pi_entry, sub) WHERE pi_entry IS NOT NULL DO NOTHING
         RETURNING seq`,
      );
      const written: Item[] = [];
      const row = (
        turnId: string,
        step: number,
        entry: number,
        sub: number,
        it: Omit<Item, "seq" | "turnId" | "step">,
      ) => {
        const r = insert.get(
          convId,
          turnId,
          step,
          it.kind,
          JSON.stringify(it.body),
          now,
          entry,
          sub,
        ) as {
          seq: number;
        } | null;
        if (r === null) return;
        written.push({ ...it, seq: r.seq, turnId, step } as Item);
        hooks.afterRow?.(written.length);
      };
      const usageRows = (turnId: string, step: number, entry: number, usageStep = step) => {
        const usage = db
          .query("SELECT id, attempt FROM usage WHERE turn_id = ? AND step = ? ORDER BY attempt")
          .all(turnId, usageStep) as { id: number; attempt: number }[];
        for (const u of usage)
          row(turnId, step, entry, USAGE_SUB + u.attempt, {
            kind: "usage",
            body: { usageId: u.id },
          });
      };

      for (const e of entries) {
        const id = Number(e.id);
        if (id <= cursor) continue;
        // /compact's summary starts its own turn; Pi's automatic one is inside the chat turn
        // whose request it came before.
        const manual = (e.data as { reason?: string } | undefined)?.reason === "manual";
        const turn =
          e.kind === "tars.user" || (e.kind === "pi.compaction" && manual)
            ? turns.find((t) => t.start === id)
            : turns.findLast((t) => t.start <= id);
        if (turn === undefined) {
          log.log("projection_unattributed", { conv: convId, entry: id, entryKind: e.kind });
          break;
        }
        const m = first(e);
        const d = (e.data ?? {}) as Partial<TarsUserData> & { diagnostics?: { code: string }[] };
        if (e.kind === "tars.user") {
          const bs = blocks(m);
          // M3 names each block's role; an M2 entry is [index?, text].
          const at = (role: BlockRole, m2: Block | undefined) =>
            d.blocks === undefined ? m2?.text : bs[d.blocks.indexOf(role)]?.text;
          if (d.wikiIndex !== undefined)
            row(turn.id, 0, id, 0, {
              kind: "wiki_index",
              body: { text: at("wiki", bs[0]) ?? "", ...d.wikiIndex },
            });
          row(turn.id, 0, id, 1, {
            kind: "user",
            body: {
              text: d.ownerText ?? at("owner", bs.at(-1)) ?? "",
              ...(d.uiCall === undefined ? {} : { uiCall: d.uiCall }),
            },
          });
        } else if (e.kind === "pi.user") {
          row(turn.id, 0, id, 1, { kind: "user", body: { text: texts(blocks(m)).join("\n") } });
        } else if (e.kind === "pi.assistant") {
          const step =
            (
              db
                .query(
                  `SELECT COUNT(*) AS n FROM items
                   WHERE conv_id = ? AND turn_id = ? AND kind = 'assistant' AND sub = 0 AND pi_entry < ?`,
                )
                .get(convId, turn.id, id) as { n: number }
            ).n + 1;
          const bs = blocks(m);
          row(turn.id, step, id, 0, {
            kind: "assistant",
            body: {
              text: texts(bs).join(""),
              state: STATE_OF[m.stopReason ?? ""] ?? "incomplete",
              native: null,
            },
          });
          const calls = bs.filter((b) => b.type === "toolCall");
          if (calls.length > MAX_CALLS)
            throw new Error(`entry ${id} has ${calls.length} tool calls, above ${MAX_CALLS}`);
          calls.forEach((b, k) =>
            row(turn.id, step, id, k + 1, {
              kind: "tool_call",
              body: {
                callId: callKey(id, b.id ?? ""),
                providerCallId: b.id ?? "",
                name: b.name ?? "",
                input: b.arguments ?? {},
              },
            }),
          );
          usageRows(turn.id, step, id);
        } else if (e.kind === "pi.tool-result") {
          const call = db
            .query(
              `SELECT step, json_extract(body, '$.callId') AS callId FROM items
               WHERE conv_id = ? AND kind = 'tool_call' AND pi_entry < ?
                 AND json_extract(body, '$.providerCallId') = ?
               ORDER BY pi_entry DESC LIMIT 1`,
            )
            .get(convId, id, m.toolCallId ?? "") as { step: number; callId: string } | null;
          const key = call?.callId ?? m.toolCallId ?? "";
          const diagnostics = d.diagnostics ?? [];
          const details = m.details ?? {};
          // Pi's <harness> block, then afterTool's time block: by place and the stored mark only,
          // so an M2 result whose own text looks like a time block keeps it.
          const own = blocks(m).slice(0, diagnostics.length > 0 ? -1 : undefined);
          const kept = details.toolDone === true ? own.slice(0, -1) : own;
          const text = details.viewText ?? texts(kept).join("\n");
          const tars = db.query("SELECT state FROM tool_calls WHERE id = ?").get(key) as {
            state: string;
          } | null;
          const byCode = diagnostics.map((g) => BY_DIAGNOSTIC[g.code]).find((x) => x !== undefined);
          const status: ToolCallEndState =
            tars !== null && END_STATES.has(tars.state)
              ? (tars.state as ToolCallEndState)
              : (byCode?.status ?? (m.isError === true ? "failed" : "done"));
          const refusal = details.refusal ?? (status === "refused" ? byCode?.refusal : undefined);
          row(turn.id, call?.step ?? 0, id, 0, {
            kind: "tool_result",
            body: {
              callId: key,
              status,
              text,
              truncated: details.truncated ?? false,
              ...(details.exit === undefined ? {} : { exit: details.exit }),
              ...(refusal === undefined ? {} : { refusal }),
            },
          });
        } else if (e.kind === "pi.compaction") {
          const head = Number(e.head ?? id);
          const kept = db
            .query("SELECT MIN(seq) AS seq FROM items WHERE conv_id = ? AND pi_entry >= ?")
            .get(convId, head) as { seq: number | null };
          // In a chat turn: the k-th summary is the k-th in the turn's list, its request step -k
          // (store.summarySteps), shown after the answer it follows.
          const inChat = turn.kind === "chat";
          const nth = inChat
            ? (
                db
                  .query(
                    "SELECT COUNT(*) AS n FROM items WHERE turn_id = ? AND kind = 'compaction' AND sub = 0",
                  )
                  .get(turn.id) as { n: number }
              ).n
            : 0;
          const info = (
            inChat
              ? ((JSON.parse(turn.compaction ?? "[]") as Partial<CompactionBody>[])[nth] ?? {})
              : JSON.parse(turn.compaction ?? "{}")
          ) as Partial<CompactionBody>;
          const step = inChat
            ? (
                db
                  .query(
                    "SELECT COALESCE(MAX(step), 0) AS s FROM items WHERE turn_id = ? AND kind = 'assistant'",
                  )
                  .get(turn.id) as { s: number }
              ).s
            : 1;
          const usageStep = inChat ? -(nth + 1) : 1;
          const last = db
            .query(
              "SELECT id FROM usage WHERE turn_id = ? AND step = ? ORDER BY attempt DESC LIMIT 1",
            )
            .get(turn.id, usageStep) as { id: number } | null;
          row(turn.id, step, id, 0, {
            kind: "compaction",
            body: {
              firstKeptSeq: kept.seq ?? 0,
              summary: stripSummary(texts(blocks(m))[0] ?? ""),
              tokensBefore: info.tokensBefore ?? 0,
              replacedCount: info.replacedCount ?? 0,
              trigger: info.trigger ?? "manual",
              usageId: last?.id ?? 0,
              ...(info.keptTokens === undefined ? {} : { keptTokens: info.keptTokens }),
            },
          });
          usageRows(turn.id, step, id, usageStep);
        }
        cursor = id;
      }
      db.run("UPDATE conversations SET pi_projected = ? WHERE id = ?", [cursor, convId]);
      return written;
    })
    .immediate();
}

export interface ProjectorDeps {
  readonly db: TarsDb;
  readonly log: Log;
  now(): number;
  /** Every entry of the Pi conversation after minEntryId, ascending, its own only. */
  entries(piConvId: number, minEntryId: number): Promise<EntryRecord[]>;
  /** The rows a projection wrote, for the running turn's frontend. */
  onItems?(convId: string, items: readonly Item[]): void;
  readonly hooks?: ProjectionHooks;
}

export interface Projector {
  /** Queued behind this conversation's earlier projections; resolves with the rows it wrote. */
  project(convId: string): Promise<Item[]>;
  /** The barrier a turn passes before it ends: everything queued, then one more run. */
  flush(convId: string): Promise<Item[]>;
}

export function createProjector(p: ProjectorDeps): Projector {
  const chains = new Map<string, Promise<unknown>>();

  async function once(convId: string): Promise<Item[]> {
    const conv = p.db
      .query(
        `SELECT pi_conv_id, pi_projected FROM conversations
         WHERE id = ? AND content_deleted_at IS NULL AND pi_conv_id IS NOT NULL`,
      )
      .get(convId) as { pi_conv_id: number; pi_projected: number | null } | null;
    if (conv === null) return [];
    const unplaced = p.db
      .query(
        "SELECT 1 FROM turns WHERE conv_id = ? AND state = 'running' AND pi_entry_start IS NULL",
      )
      .get(convId);
    if (unplaced !== null) return [];
    const entries = await p.entries(conv.pi_conv_id, (conv.pi_projected ?? 0) + 1);
    const own = entries.filter((e) => Number(e.conversationId) === conv.pi_conv_id);
    if (own.length === 0) return [];
    const items = applyEntries(p.db, convId, conv.pi_conv_id, own, p.now(), p.log, p.hooks);
    if (items.length > 0) p.onItems?.(convId, items);
    return items;
  }

  function project(convId: string): Promise<Item[]> {
    const prev = chains.get(convId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => once(convId));
    chains.set(convId, next);
    const done = () => {
      if (chains.get(convId) === next) chains.delete(convId);
    };
    next.then(done, done);
    return next;
  }

  return { project, flush: project };
}
