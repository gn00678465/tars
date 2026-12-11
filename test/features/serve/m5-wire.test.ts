// M5's tool_result fields from the local end's rows: autoAction (C5), unknownWrite (M5-D7) and
// approved (T120(a), T126(g)).
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { wireItem } from "@tars/protocol";
import type { Item } from "../../../src/features/agent/types.ts";
import { toWire, wireLookup } from "../../../src/features/serve/wire.ts";
import { agentDb, seedTurn } from "../agent/db-fixture.ts";

const SCRIPT = {
  action: "run_script",
  script: "push",
  version: "0123456789abcdef",
  summary: "推播",
  effects: "external-write",
  domains: ["api.example.com"],
  secret: null,
  argv: ["script", "run", "push", "--", "--city", "Taipei"],
};
const MCP = {
  action: "mcp_call",
  serverId: "s1",
  generation: 1,
  server: "search",
  serverUrl: "https://mcp.example.com/mcp",
  tool: "post",
  description: "Post.",
  arguments: "{}",
  reasons: ["not_read_only"],
  toolsSha256: "a",
  pinnedSha256: "a",
};

interface Call {
  readonly status: string;
  /** The approvals row's fields and how it was decided; none for a call that needed no card. */
  readonly card?: { fields: unknown; via: string; basis?: string; state?: string };
}

/** One tool call per case, its row and card as the gate leaves them, as wire items. */
async function wired(calls: Record<string, Call>) {
  const { db } = await agentDb();
  const { convId, turnId } = seedTurn(db);
  let n = 0;
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, c] of Object.entries(calls)) {
    const id = `1:${name}`;
    insertCall(db, { id, turnId, convId, state: c.status });
    if (c.card !== undefined)
      db.run(
        `INSERT INTO approvals (id, tool_call_id, conv_id, hash, fields, state, created_at,
           expires_at, decided_at, decided_via, auto_basis)
         VALUES (?, ?, ?, 'h', ?, ?, 1, 2, 1, ?, ?)`,
        [
          `a${++n}`,
          id,
          convId,
          JSON.stringify(c.card.fields),
          c.card.state ?? "approved",
          c.card.via,
          c.card.basis ?? null,
        ],
      );
    const item = {
      seq: n + 1,
      turnId,
      step: 1,
      kind: "tool_result",
      body: { callId: id, status: c.status, text: "x", truncated: false },
    } as Item;
    const w = toWire(item, wireLookup(db), convId);
    expect(wireItem.safeParse(w).success).toBe(true);
    out[name] = w as Record<string, unknown>;
  }
  return out;
}

function insertCall(
  db: Database,
  c: { id: string; turnId: string; convId: string; state: string },
) {
  db.run(
    `INSERT INTO tool_calls (id, turn_id, conv_id, step, provider_call_id, name, input, state)
     VALUES (?, ?, ?, 1, ?, 'tars', '{}', ?)`,
    [c.id, c.turnId, c.convId, c.id, c.state],
  );
}

describe("T120(a) autoAction", () => {
  test("T120(a) auto 的列：腳本是 actionText，沒有時是 summary；MCP 是 server/tool；'{}' 時不帶", async () => {
    const w = await wired({
      line: {
        status: "done",
        card: {
          fields: { ...SCRIPT, actionText: "推播到 Taipei" },
          via: "auto",
          basis: "full_access",
        },
      },
      summary: { status: "done", card: { fields: SCRIPT, via: "auto", basis: "conversation:a9" } },
      mcp: { status: "done", card: { fields: MCP, via: "auto", basis: "conversation:a9" } },
      deleted: { status: "done", card: { fields: {}, via: "auto", basis: "full_access" } },
      owner: {
        status: "done",
        card: { fields: { ...SCRIPT, actionText: "人核准" }, via: "remote" },
      },
      free: { status: "done" },
    });
    expect(w.line).toMatchObject({ autoAction: "推播到 Taipei", autoBasis: "full_access" });
    expect(w.summary).toMatchObject({ autoAction: "推播", autoBasis: "conversation:a9" });
    expect(w.mcp).toMatchObject({ autoAction: "search/post" });
    expect(w.deleted?.autoAction).toBeUndefined();
    expect(w.owner?.autoAction).toBeUndefined();
    expect(w.free?.autoAction).toBeUndefined();
  });
});

describe("T126(g) unknownWrite", () => {
  test("T126(g) interrupted 的 external-write 腳本與有核准列的 MCP 帶 true；其他都不帶", async () => {
    const w = await wired({
      write: { status: "interrupted", card: { fields: SCRIPT, via: "remote" } },
      autoWrite: {
        status: "interrupted",
        card: { fields: SCRIPT, via: "auto", basis: "full_access" },
      },
      mcp: { status: "interrupted", card: { fields: MCP, via: "remote" } },
      local: {
        status: "interrupted",
        card: { fields: { ...SCRIPT, effects: "local-write" }, via: "remote" },
      },
      readOnly: { status: "interrupted" },
      deleted: { status: "interrupted", card: { fields: {}, via: "remote" } },
      done: { status: "done", card: { fields: SCRIPT, via: "remote" } },
      failed: { status: "failed", card: { fields: MCP, via: "remote" } },
    });
    for (const name of ["write", "autoWrite", "mcp"])
      expect([name, w[name]?.unknownWrite]).toEqual([name, true]);
    for (const name of ["local", "readOnly", "deleted", "done", "failed"])
      expect([name, w[name]?.unknownWrite]).toEqual([name, undefined]);
  });
});

describe("approved", () => {
  test("a card the owner approved, on the page or the terminal, carries it; Auto, a denial, a timeout and no card do not", async () => {
    const w = await wired({
      page: { status: "done", card: { fields: MCP, via: "remote" } },
      tty: { status: "failed", card: { fields: SCRIPT, via: "tty" } },
      deleted: { status: "done", card: { fields: {}, via: "remote" } },
      auto: { status: "done", card: { fields: MCP, via: "auto", basis: "full_access" } },
      denied: { status: "denied", card: { fields: MCP, via: "remote", state: "denied" } },
      expired: { status: "expired", card: { fields: MCP, via: "timeout", state: "expired" } },
      free: { status: "done" },
    });
    for (const name of ["page", "tty", "deleted"])
      expect([name, w[name]?.approved]).toEqual([name, true]);
    for (const name of ["auto", "denied", "expired", "free"])
      expect([name, w[name]?.approved]).toEqual([name, undefined]);
  });
});
