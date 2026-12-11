import { z } from "zod";

// Built-in plugins and the owner's MCP servers: their names and limits live here (M4 D8).

/** A server's name: what the model writes in mcp_call, and the key of the Plugin page's rows. */
export const MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const MCP_URL_CHARS = 2048;
export const MCP_DESCRIPTION_CHARS = 500;
export const MCP_SUMMARY_CHARS = 200;
export const MCP_MESSAGE_CHARS = 500;
export const MCP_CODE_CHARS = 4096;
export const MCP_STATE_CHARS = 512;
export const MCP_ERROR_CHARS = 256;
/** A pre-registered OAuth client's id and secret, for servers without DCR. */
export const MCP_CLIENT_ID_CHARS = 512;
export const MCP_CLIENT_SECRET_CHARS = 512;
export const MCP_SERVERS = 32;
/** The pinned tools one server's page lists; a server with more shows the first ones. */
export const MCP_TOOLS = 256;
export const MCP_TOOL_NAME_CHARS = 128;
export const MCP_TOOL_TEXT_CHARS = 1000;
export const PLUGINS = 8;
/** A card's tool description: 1000 characters and the "…" a longer one ends with, with room. */
export const MCP_CARD_DESCRIPTION_CHARS = 1100;
/** A card's arguments are shown whole: past this, no card is made at all. */
export const MCP_ARGUMENTS_CHARS = 65_536;

/** owner_asks: the owner set the tool to always ask, whatever its definition says. */
export const MCP_REASONS = ["destructive", "not_read_only", "changed", "owner_asks"] as const;
export const mcpName = z.string().regex(MCP_NAME);
export const mcpReasons = z
  .array(z.enum(MCP_REASONS))
  .min(1)
  .max(MCP_REASONS.length)
  .refine((r) => new Set(r).size === r.length, "duplicate reason");

/** A built-in plugin as tars lists it (M4 D2); never installed, never off. */
export const wirePlugin = z.strictObject({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(64),
  package: z.string().min(1).max(214),
  version: z.string().min(1).max(64),
  description: z.string().max(MCP_DESCRIPTION_CHARS),
  tools: z.array(z.string().min(1).max(128)).max(16),
});

export const MCP_PRESETS = ["cloudflare-browser-run"] as const;

/** One MCP server as the Plugin page shows it (M4 D6's McpServerView). */
export const wireMcpServer = z.strictObject({
  id: z.string().min(1).max(64),
  name: mcpName,
  url: z.string().max(MCP_URL_CHARS),
  description: z.string().max(MCP_DESCRIPTION_CHARS),
  preset: z.enum(MCP_PRESETS).optional(),
  status: z.enum(["needs_auth", "active"]),
  signInPending: z.boolean(),
  tools: z.number().int().nonnegative().optional(),
  readOnlyTools: z.number().int().nonnegative().optional(),
  toolsSha256: z.string().length(64).optional(),
  pinnedAt: z.number().optional(),
  lastError: z.string().max(MCP_MESSAGE_CHARS).optional(),
  updatedAt: z.number(),
});

export const MCP_FAILURES = [
  "invalid",
  "duplicate",
  "limit",
  "not_found",
  "auth",
  "unreachable",
  "blocked",
  "denied",
  "expired",
  "state",
  "stale",
  "keyring",
  "config",
] as const;

/**
 * What an mcp.* operation came to. redirect: the browser goes to authorizationUrl next. ok with
 * changed: reconnected, but the server's definitions are not the pinned ones.
 */
export const mcpOutcome = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("ok"),
    server: mcpName.optional(),
    changed: z.literal(true).optional(),
  }),
  z.strictObject({
    kind: z.literal("redirect"),
    server: mcpName,
    authorizationUrl: z.string().max(MCP_URL_CHARS),
  }),
  z.strictObject({
    kind: z.literal("failed"),
    server: mcpName.optional(),
    code: z.enum(MCP_FAILURES),
    message: z.string().max(MCP_MESSAGE_CHARS),
  }),
]);

/**
 * mcp.add: exactly one of url and preset, and the owner's trust said in so many words. There is
 * no redirect URI: the local end makes the web one from its own [link] app_url. clientId names a
 * client the owner registered with the server's provider, in place of DCR; a secret needs it.
 */
export const mcpAdd = z
  .strictObject({
    name: mcpName,
    url: z.string().max(MCP_URL_CHARS).optional(),
    preset: z.enum(MCP_PRESETS).optional(),
    description: z.string().max(MCP_DESCRIPTION_CHARS).optional(),
    clientId: z.string().min(1).max(MCP_CLIENT_ID_CHARS).optional(),
    clientSecret: z.string().min(1).max(MCP_CLIENT_SECRET_CHARS).optional(),
    trusted: z.literal(true),
  })
  .refine((a) => (a.url === undefined) !== (a.preset === undefined), "url or preset, not both")
  .refine((a) => a.clientSecret === undefined || a.clientId !== undefined, "secret without id");

/** The authorization response the callback page read: a code, or the server's error. */
export const mcpSignInComplete = z
  .strictObject({
    state: z.string().min(1).max(MCP_STATE_CHARS),
    code: z.string().min(1).max(MCP_CODE_CHARS).optional(),
    iss: z.string().max(MCP_URL_CHARS).optional(),
    error: z.string().min(1).max(MCP_ERROR_CHARS).optional(),
  })
  .refine((r) => (r.code === undefined) !== (r.error === undefined), "code or error, not both");

/** The operations on one server: mcp.signin.start, reconnect, refresh, unlink, remove. */
export const mcpServerRequest = z.strictObject({ server: mcpName });

export const pluginListResult = z.strictObject({ plugins: z.array(wirePlugin).max(PLUGINS) });
export const mcpListResult = z.strictObject({
  servers: z.array(wireMcpServer).max(MCP_SERVERS),
});
export const mcpResult = z.strictObject({
  servers: z.array(wireMcpServer).max(MCP_SERVERS),
  outcome: mcpOutcome,
});

/**
 * One tool's setting: default keeps M4-D7 (read-only runs, the rest asks); ask always asks; allow
 * runs a write without a card. A destructive tool takes no allow, and a definition that left the
 * pin asks whatever the setting.
 */
export const MCP_TOOL_POLICIES = ["default", "ask", "allow"] as const;

/** A pinned tool as the server's page shows it, with the owner's setting. */
export const wireMcpTool = z.strictObject({
  name: z.string().min(1).max(MCP_TOOL_NAME_CHARS),
  title: z.string().max(MCP_TOOL_NAME_CHARS).optional(),
  description: z.string().max(MCP_TOOL_TEXT_CHARS),
  readOnly: z.boolean(),
  destructive: z.boolean(),
  policy: z.enum(MCP_TOOL_POLICIES),
});

/** mcp.tool.policy: one setting for one tool or a whole group of them. */
export const mcpToolPolicy = z.strictObject({
  server: mcpName,
  tools: z
    .array(z.string().min(1).max(MCP_TOOL_NAME_CHARS))
    .min(1)
    .max(MCP_TOOLS)
    .refine((t) => new Set(t).size === t.length, "duplicate tool"),
  policy: z.enum(MCP_TOOL_POLICIES),
});

/**
 * One server's pinned tools; ownClient: it signs in with a client the owner registered, not DCR.
 * outcome: only the answer to mcp.tool.policy has one.
 */
export const mcpToolsResult = z.strictObject({
  server: mcpName,
  tools: z.array(wireMcpTool).max(MCP_TOOLS),
  ownClient: z.boolean(),
  outcome: mcpOutcome.optional(),
});

export type WirePlugin = z.infer<typeof wirePlugin>;
export type WireMcpTool = z.infer<typeof wireMcpTool>;
export type McpToolPolicy = (typeof MCP_TOOL_POLICIES)[number];
export type WireMcpServer = z.infer<typeof wireMcpServer>;
export type McpWireOutcome = z.infer<typeof mcpOutcome>;
