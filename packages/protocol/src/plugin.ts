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
