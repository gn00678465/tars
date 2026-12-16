import type { Database } from "bun:sqlite";
import type { Tool } from "@earendil-works/pi-mcp";
import {
  createMcpService,
  type McpService,
  type McpServiceDeps,
} from "../../../src/features/mcp/service.ts";
import { memoryTokens, type MemoryTokens } from "../../../src/features/mcp/tokens.ts";
import * as store from "../../../src/features/mcp/store.ts";
import { agentDb } from "../agent/db-fixture.ts";
import { authorize, startFakeMcp, type FakeMcp } from "../../fakes/mcp.ts";

export const APP = "https://app.example.test";
export const CALLBACK = `${APP}/mcp/oauth/callback`;
export const T0 = Date.parse("2026-12-01T00:00:00Z");

export const READ_TOOL: Tool = {
  name: "web_search",
  description: "Search the web.\nSecond line.",
  inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
  annotations: { readOnlyHint: true },
};

export const WRITE_TOOL: Tool = {
  name: "post_message",
  description: "Post a message.",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
};

export interface McpWorld {
  readonly db: Database;
  readonly fake: FakeMcp;
  readonly tokens: MemoryTokens;
  readonly clock: { now: number };
  readonly changes: { n: number };
  service: McpService;
  /** A fresh service over the same database and keyring, as after tars serve restarts. */
  restart(over?: Partial<McpServiceDeps>): McpService;
  deps(over?: Partial<McpServiceDeps>): McpServiceDeps;
}

export async function mcpWorld(
  o: { tools?: Tool[]; appUrl?: string | null; over?: Partial<McpServiceDeps>; db?: Database } = {},
): Promise<McpWorld> {
  const db = o.db ?? (await agentDb()).db;
  const fake = await startFakeMcp({ tools: o.tools ?? [READ_TOOL, WRITE_TOOL] });
  const tokens = memoryTokens();
  const clock = { now: T0 };
  const changes = { n: 0 };
  const deps = (over: Partial<McpServiceDeps> = {}): McpServiceDeps => ({
    db,
    tokens,
    env: { TARS_E2E_MCP_ORIGIN: fake.origin },
    config: () => (o.appUrl === null ? {} : { app_url: o.appUrl ?? APP }),
    now: () => clock.now,
    onChange: () => void changes.n++,
    ...o.over,
    ...over,
  });
  const w: McpWorld = {
    db,
    fake,
    tokens,
    clock,
    changes,
    service: createMcpService(deps()),
    restart: (over) => (w.service = createMcpService(deps(over))),
    deps,
  };
  return w;
}

export const rowOf = (w: McpWorld, name = "search") => store.byName(w.db, name);

/** Adds `name` over the web and completes its sign-in. */
export async function addActive(w: McpWorld, name = "search", url = w.fake.url) {
  const out = await w.service.add({ name, url, via: { kind: "web" } });
  if (out.kind !== "redirect") throw new Error(`add: ${JSON.stringify(out)}`);
  const r = await authorize(out.authorizationUrl);
  const done = await w.service.signInComplete({ code: r.code, state: r.state, iss: r.iss });
  if (done.kind !== "ok") throw new Error(`complete: ${JSON.stringify(done)}`);
  return rowOf(w, name) as store.McpServerRow;
}
