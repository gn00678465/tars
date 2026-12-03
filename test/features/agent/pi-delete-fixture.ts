// T31's world: agent.db with tars's rows and real Pi 1.7.0 rows made against the fake API.
//   A  root conversation: a tool call, a compaction, then a reply; marker ALPHA
//   B  another root conversation; marker BRAVO
//   C  forked from A's last reply; marker CHARLIE
// All three archived 40 days before TEST_NOW, so --delete-archived with 30 days takes them.
import { Database } from "bun:sqlite";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import {
  type ConversationId,
  createRegistry,
  type EntryId,
  defineExtension,
  defineTool,
  Harness,
  section,
} from "@earendil-works/pi-durable";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolvePaths, type TarsPaths } from "../../../src/core/paths.ts";
import { CONFIG_TEMPLATE } from "../../../src/features/agent/config.ts";
import { openPiStorage } from "../../../src/features/agent/core/harness.ts";
import { openDb } from "../../../src/features/agent/db.ts";
import { recordPiVersion } from "../../../src/features/agent/pi-version.ts";
import { startFakeAnthropic, text, toolUse, type FakeAnthropic } from "../../fakes/anthropic.ts";
import { tempHome, TEST_NOW } from "../../helpers.ts";

export const DAY = 86_400_000;
export const MARKERS = ["ALPHA", "BRAVO", "CHARLIE"] as const;
const MODEL = { provider: "anthropic", modelId: "claude-sonnet-4-5" } as const;
const ON = CONFIG_TEMPLATE.replace(
  /^# delete_archived_after_days = 90 .*$/m,
  "delete_archived_after_days = 30",
);

/** Pi's tables a deletion touches, and pi_record_ids, which it leaves. */
export const PI_TABLES = [
  "pi_conversations",
  "pi_entries",
  "pi_tasks",
  "pi_submissions",
  "pi_documents",
  "pi_document_revisions",
  "pi_record_ids",
] as const;

export interface PiWorld {
  readonly env: Record<string, string>;
  readonly paths: TarsPaths;
  readonly fake: FakeAnthropic;
  /** tars conversation ids. */
  readonly A: string;
  readonly B: string;
  readonly C: string;
  /** Pi conversation ids. */
  readonly pi: { readonly A: number; readonly B: number; readonly C: number };
  /** The entry of A that C forks from. */
  readonly forkEntry: number;
}

/** Pi's harness on agent.db, its model pointed at the fake API. */
export async function openPi(paths: TarsPaths, url: string) {
  const base = anthropicProvider();
  const models = createModels({
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  models.setProvider(
    createProvider({
      id: "anthropic",
      baseUrl: url,
      models: base.getModels().map((m) => ({ ...m, baseUrl: url })),
      auth: {
        apiKey: {
          name: "keyring",
          resolve: async () => ({ auth: { apiKey: "sk-test" }, source: "keyring" }),
        },
      },
      api: anthropicMessagesApi(),
    }),
  );
  const tool = defineTool({
    name: "write_external",
    description: "Create one thing",
    // A plain JSON schema: pi-schema is not a direct dependency.
    parameters: {
      type: "object",
      properties: { what: { type: "string" } },
      required: ["what"],
    } as const,
    execute: async (args: { what: string }) => ({
      output: [{ type: "text" as const, text: `made ${args.what}` }],
    }),
  });
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "tars",
      tools: [tool],
      sections: [section("preamble", () => "PREAMBLE", { tag: false })],
    }),
  );
  const reports: string[] = [];
  const storage = await openPiStorage(paths.agentDb);
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      onReport: (r: { kind: string; error?: unknown }) =>
        reports.push(`${r.kind}: ${String((r.error as Error)?.message ?? r.error ?? "")}`),
      settings: {
        retry: { enabled: false },
        stream: { cacheRetention: "short", maxRetries: 0 },
        // Small, so a manual compaction in a short conversation has something to summarize.
        compaction: { keepRecentTokens: 1 },
      },
    },
    ctx,
  );
  return {
    harness,
    reports,
    close: async () => {
      await harness.close(ctx);
      await storage.close(ctx);
    },
  };
}

type Pi = Awaited<ReturnType<typeof openPi>>;
type Conv = Awaited<ReturnType<Pi["harness"]["createConversation"]>>;

/** One message to a Pi conversation, settled. */
export async function ask(pi: Pi, conv: Conv, content: string, requestId: string) {
  const sub = await conv.submit({ type: "input", content, requestId, whenBusy: "reject" }, ctx);
  const handle = await pi.harness.submission(sub.id, ctx);
  if (handle === undefined) throw new Error(`submission ${sub.id} is gone`);
  return (await handle.wait(ctx)).status;
}

/** Pi's ids are branded numbers; tars stores the plain number. */
export const piId = (id: number) => id as unknown as ConversationId;

export const newConversation = (pi: Pi) =>
  pi.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: MODEL } }, ctx);

export async function piDeleteWorld(): Promise<PiWorld> {
  const home = tempHome();
  const fake = startFakeAnthropic();
  const env = {
    HOME: home,
    TARS_DATA_DIR: join(home, "data"),
    XDG_CONFIG_HOME: join(home, "config"),
  };
  const paths = resolvePaths(env);
  mkdirSync(paths.config, { recursive: true });
  writeFileSync(paths.configFile, ON);
  const db = await openDb(paths);
  const pi = await openPi(paths, fake.url);
  recordPiVersion(db);

  const A = await newConversation(pi);
  fake.reply(
    toolUse("toolu_a1", "write_external", { what: "ALPHA-tool-input" }),
    text("REPLY ALPHA one"),
  );
  await ask(pi, A, "ALPHA please", "a1");
  fake.reply(text("SUMMARY ALPHA compacted"));
  await pi.harness.waitForTask(await A.compact("ALPHA focus", ctx), ctx);
  fake.reply(text("REPLY ALPHA two"));
  await ask(pi, A, "ALPHA again", "a2");

  const B = await newConversation(pi);
  fake.reply(text("REPLY BRAVO"));
  await ask(pi, B, "BRAVO hello", "b1");

  const page = await A.entries({ order: "descending" }, 50, undefined, ctx);
  const last = page.items.find((e: { kind: string }) => e.kind === "pi.assistant") as {
    id: EntryId;
  };
  const C = await A.fork(
    last.id,
    { ownership: { kind: "ownerless" }, agent: { model: MODEL } },
    ctx,
  );
  fake.reply(text("REPLY CHARLIE"));
  await ask(pi, C, "CHARLIE in the fork", "c1");
  await pi.harness.waitForIdle(ctx);
  if (pi.reports.length > 0) throw new Error(`Pi reported: ${pi.reports.join("; ")}`);
  await pi.close();

  const archived = TEST_NOW - 40 * DAY;
  const conv = (
    id: string,
    marker: string,
    piId: number,
    forkOf: string | null,
    at: number | null,
  ) => {
    db.run(
      `INSERT INTO conversations (id, title, provider, model, effort, created_at, updated_at,
         archived_at, pi_conv_id, fork_of, fork_entry, pi_projected)
       VALUES (?, ?, 'anthropic', 'claude-sonnet-4-5', 'low', 0, 0, ?, ?, ?, ?, 1)`,
      [id, `${marker} title`, archived, piId, forkOf, at],
    );
    db.run(
      "INSERT INTO turns (id, conv_id, kind, state, started_at, ended_at) VALUES (?, ?, 'chat', 'done', 0, 1)",
      [`turn-${id}`, id],
    );
    db.run(
      `INSERT INTO items (conv_id, seq, turn_id, step, kind, body, created_at, pi_entry, sub)
       VALUES (?, 1, ?, 1, 'user', ?, 0, 1, 0)`,
      [id, `turn-${id}`, JSON.stringify({ text: `${marker} projected` })],
    );
  };
  const w = {
    env,
    paths,
    fake,
    A: "conv-alpha-0001",
    B: "conv-bravo-0002",
    C: "conv-charlie-0003",
    pi: { A: Number(A.id), B: Number(B.id), C: Number(C.id) },
    forkEntry: Number(last.id),
  };
  conv(w.A, "ALPHA", w.pi.A, null, null);
  conv(w.B, "BRAVO", w.pi.B, null, null);
  conv(w.C, "CHARLIE", w.pi.C, w.A, w.forkEntry);
  // No stale copies in free pages or the WAL: a run that deletes nothing leaves the markers' counts.
  db.exec("VACUUM");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  return w;
}

/** A connection of the test's own to agent.db. */
export function withDb<T>(w: PiWorld, work: (db: Database) => T): T {
  const db = new Database(w.paths.agentDb);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

/** Row counts of Pi's tables and tars's items. */
export const rows = (w: PiWorld) =>
  withDb(w, (db) =>
    Object.fromEntries(
      [...PI_TABLES, "items"].map((t) => [
        t,
        (db.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n,
      ]),
    ),
  );

const CONTENT: Record<string, string> = { pi_document_revisions: "content" };
/** Bytes of content in each Pi table. */
export const piBytes = (w: PiWorld) =>
  withDb(w, (db) =>
    Object.fromEntries(
      PI_TABLES.filter((t) => t !== "pi_record_ids").map((t) => [
        t,
        (
          db
            .query(
              `SELECT COALESCE(SUM(length(CAST(${CONTENT[t] ?? "record"} AS BLOB))), 0) AS n FROM ${t}`,
            )
            .get() as { n: number }
        ).n,
      ]),
    ),
  );

/** How often each marker occurs in agent.db and its WAL. */
export function markers(w: PiWorld, names: readonly string[] = MARKERS) {
  const read = (f: string) => {
    try {
      return readFileSync(f).toString("latin1");
    } catch {
      return "";
    }
  };
  const files = [read(w.paths.agentDb), read(`${w.paths.agentDb}-wal`)];
  return Object.fromEntries(
    names.map((m) => [m, files.reduce((n, f) => n + f.split(m).length - 1, 0)]),
  );
}

/** Opens Pi and sends one message to each conversation left; each must finish without a report. */
export async function reopen(w: PiWorld, ids: readonly number[]): Promise<string[]> {
  const pi = await openPi(w.paths, w.fake.url);
  const statuses: string[] = [];
  try {
    for (const [i, id] of ids.entries()) {
      const conv = await pi.harness.conversation(piId(id), ctx);
      if (conv === undefined) throw new Error(`Pi conversation ${id} is gone`);
      w.fake.reply(text(`REPLY reopen ${i}`));
      statuses.push(await ask(pi, conv, `reopen ${i}`, `reopen-${i}-${Date.now()}`));
    }
    await pi.harness.waitForIdle(ctx);
    if (pi.reports.length > 0) throw new Error(`Pi reported: ${pi.reports.join("; ")}`);
  } finally {
    await pi.close();
  }
  return statuses;
}
