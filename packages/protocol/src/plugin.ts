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
export const MCP_SERVERS = 32;
export const PLUGINS = 8;
/** A card's tool description: 1000 characters and the "…" a longer one ends with, with room. */
export const MCP_CARD_DESCRIPTION_CHARS = 1100;
/** A card's arguments are shown whole: past this, no card is made at all. */
export const MCP_ARGUMENTS_CHARS = 65_536;

export const MCP_REASONS = ["destructive", "not_read_only", "changed"] as const;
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
 * no redirect URI: the local end makes the web one from its own [link] app_url.
 */
export const mcpAdd = z
  .strictObject({
    name: mcpName,
    url: z.string().max(MCP_URL_CHARS).optional(),
    preset: z.enum(MCP_PRESETS).optional(),
    description: z.string().max(MCP_DESCRIPTION_CHARS).optional(),
    trusted: z.literal(true),
  })
  .refine((a) => (a.url === undefined) !== (a.preset === undefined), "url or preset, not both");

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

export type WirePlugin = z.infer<typeof wirePlugin>;
export type WireMcpServer = z.infer<typeof wireMcpServer>;
export type McpWireOutcome = z.infer<typeof mcpOutcome>;
