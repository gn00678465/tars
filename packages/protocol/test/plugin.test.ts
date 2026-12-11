// T86: the Plugin page's messages and the MCP approval card.
import { describe, expect, test } from "bun:test";
import {
  approvalProblem,
  MCP_ARGUMENTS_CHARS,
  MCP_CARD_DESCRIPTION_CHARS,
  MCP_SERVERS,
  parseClient,
  parseServer,
  wireApproval,
  type Parsed,
} from "../src/index.ts";
import { HASH, ID, msg } from "./fixtures.ts";

const reason = (r: Parsed<unknown>) => (r.ok ? "ok" : r.reason);
const client = (kind: string, p: object) => reason(parseClient(JSON.stringify(msg(kind, p))));
const server = (kind: string, p: object) =>
  reason(parseServer(JSON.stringify(msg(kind, p, { re: ID }))));

const SERVER_ROW = {
  id: ID,
  name: "search",
  url: "https://mcp.example.com/mcp",
  description: "網路搜尋",
  status: "active",
  signInPending: false,
  tools: 2,
  readOnlyTools: 1,
  toolsSha256: HASH,
  pinnedAt: 1_800_000_000_000,
  lastError: "無法連線：timeout",
  updatedAt: 1_800_000_000_000,
};

const CLIENT: Record<string, object> = {
  "plugin.list": {},
  "mcp.list": {},
  "mcp.add": { name: "search", url: "https://mcp.example.com/mcp", trusted: true },
  "mcp.signin.start": { server: "search" },
  "mcp.signin.complete": { state: "s", code: "c", iss: "https://auth.example.com" },
  "mcp.reconnect": { server: "search" },
  "mcp.refresh": { server: "search" },
  "mcp.unlink": { server: "search" },
  "mcp.remove": { server: "search" },
};

const SERVER: Record<string, object> = {
  "plugin.list.result": {
    plugins: [
      {
        id: "mcp",
        name: "MCP",
        package: "@earendil-works/pi-mcp",
        version: "1.7.0",
        description: "d",
        tools: ["mcp_list", "mcp_describe", "mcp_call"],
      },
    ],
  },
  "mcp.list.result": { servers: [SERVER_ROW] },
  "mcp.result": {
    servers: [SERVER_ROW],
    outcome: { kind: "redirect", server: "search", authorizationUrl: "https://a.example/x" },
  },
};

const MCP_CARD = {
  approvalId: ID,
  conv: ID,
  hash: HASH,
  action: "mcp_call",
  server: "search",
  serverUrl: "https://mcp.example.com/mcp",
  tool: "post_message",
  description: "Post a message.",
  arguments: '{"text":"hi"}',
  reasons: ["not_read_only"],
  toolsSha256: HASH,
  pinnedSha256: HASH,
  expiresAt: 1_800_000_000_000,
};

describe("T86 the Plugin page's messages", () => {
  for (const [kind, p] of Object.entries(CLIENT))
    test(`${kind}: valid; an unknown key refused`, () => {
      expect(client(kind, p)).toBe("ok");
      expect(client(kind, { ...p, extra: 1 })).toBe("bad_message");
    });
  for (const [kind, p] of Object.entries(SERVER))
    test(`${kind}: valid; an unknown key refused`, () => {
      expect(server(kind, p)).toBe("ok");
      expect(server(kind, { ...p, extra: 1 })).toBe("bad_message");
    });

  test("mcp.add: one of url and preset, trusted true, a valid name, within the limits, no redirectUrl", () => {
    const add = CLIENT["mcp.add"] as Record<string, unknown>;
    expect(client("mcp.add", { name: "b", preset: "cloudflare-browser-run", trusted: true })).toBe(
      "ok",
    );
    expect(client("mcp.add", { ...add, preset: "cloudflare-browser-run" })).toBe("bad_message");
    expect(client("mcp.add", { name: "b", trusted: true })).toBe("bad_message");
    expect(client("mcp.add", { ...add, trusted: false })).toBe("bad_message");
    expect(client("mcp.add", { ...add, name: "has space" })).toBe("bad_message");
    expect(client("mcp.add", { ...add, name: "a".repeat(65) })).toBe("bad_message");
    expect(client("mcp.add", { ...add, description: "說".repeat(501) })).toBe("bad_message");
    expect(client("mcp.add", { ...add, url: `https://a.example/${"x".repeat(2048)}` })).toBe(
      "bad_message",
    );
    expect(client("mcp.add", { ...add, redirectUrl: "https://app.example/cb" })).toBe(
      "bad_message",
    );
    expect(client("mcp.add", { ...add, preset: "other" as string, url: undefined })).toBe(
      "bad_message",
    );
  });

  test("mcp.add: the owner's client, an id and an optional secret, each 1 to 512 characters", () => {
    const add = CLIENT["mcp.add"] as Record<string, unknown>;
    expect(client("mcp.add", { ...add, clientId: "id" })).toBe("ok");
    expect(client("mcp.add", { ...add, clientId: "id", clientSecret: "s" })).toBe("ok");
    expect(client("mcp.add", { ...add, clientSecret: "s" })).toBe("bad_message");
    expect(client("mcp.add", { ...add, clientId: "" })).toBe("bad_message");
    expect(client("mcp.add", { ...add, clientId: "x".repeat(513) })).toBe("bad_message");
    expect(client("mcp.add", { ...add, clientId: "id", clientSecret: "" })).toBe("bad_message");
    expect(client("mcp.add", { ...add, clientId: "id", clientSecret: "x".repeat(513) })).toBe(
      "bad_message",
    );
  });

  test("mcp.signin.start takes no redirectUrl; complete has a code or an error, not both", () => {
    expect(
      client("mcp.signin.start", { server: "search", redirectUrl: "http://127.0.0.1:1/callback" }),
    ).toBe("bad_message");
    expect(client("mcp.signin.complete", { state: "s", error: "access_denied" })).toBe("ok");
    expect(client("mcp.signin.complete", { state: "s", code: "c", error: "access_denied" })).toBe(
      "bad_message",
    );
    expect(client("mcp.signin.complete", { state: "s" })).toBe("bad_message");
    expect(client("mcp.signin.complete", { state: "s", code: "c".repeat(4097) })).toBe(
      "bad_message",
    );
    expect(client("mcp.signin.complete", { state: "s".repeat(513), code: "c" })).toBe(
      "bad_message",
    );
    expect(client("mcp.signin.complete", { state: "s", error: "e".repeat(257) })).toBe(
      "bad_message",
    );
  });

  test("mcp.list.result holds at most 32 servers; mcp.result's outcomes", () => {
    const many = Array.from({ length: MCP_SERVERS + 1 }, () => SERVER_ROW);
    expect(server("mcp.list.result", { servers: many })).toBe("bad_message");
    for (const outcome of [
      { kind: "ok" },
      { kind: "ok", server: "search", changed: true },
      { kind: "failed", code: "config", message: "沒有 app_url" },
    ])
      expect(server("mcp.result", { servers: [], outcome })).toBe("ok");
    expect(
      server("mcp.result", {
        servers: [],
        outcome: { kind: "failed", code: "other", message: "" },
      }),
    ).toBe("bad_message");
    expect(
      server("mcp.result", {
        servers: [],
        outcome: { kind: "failed", code: "auth", message: "m".repeat(501) },
      }),
    ).toBe("bad_message");
  });
});

describe("T86 wireApproval", () => {
  test("both cards parse; an MCP card takes no argv; its reasons are 1–3, none twice", () => {
    expect(wireApproval.safeParse(MCP_CARD).success).toBe(true);
    expect(wireApproval.safeParse({ ...MCP_CARD, title: "發訊息" }).success).toBe(true);
    expect(wireApproval.safeParse({ ...MCP_CARD, argv: [] }).success).toBe(false);
    expect(wireApproval.safeParse({ ...MCP_CARD, reasons: [] }).success).toBe(false);
    expect(wireApproval.safeParse({ ...MCP_CARD, reasons: ["changed", "changed"] }).success).toBe(
      false,
    );
    expect(server("approval.request", { approval: MCP_CARD })).toBe("ok");
  });

  test("approvalProblem measures the MCP card's description and arguments", () => {
    const { approvalId: _a, conv: _c, hash: _h, expiresAt: _e, ...fields } = MCP_CARD;
    const f = fields as Parameters<typeof approvalProblem>[0];
    expect(approvalProblem(f)).toBeUndefined();
    expect(
      approvalProblem({
        ...f,
        description: "d".repeat(MCP_CARD_DESCRIPTION_CHARS + 1),
      } as typeof f),
    ).toBe("description");
    expect(
      approvalProblem({ ...f, arguments: "a".repeat(MCP_ARGUMENTS_CHARS + 1) } as typeof f),
    ).toBe("arguments");
  });
});
