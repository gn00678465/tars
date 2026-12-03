import type { Tool } from "@earendil-works/pi-mcp";

export type McpReason = "destructive" | "not_read_only" | "changed";

/**
 * Why calling `tool` needs the owner's approval; [] lets it run without a card. Only a tool marked
 * read-only, not marked destructive, from a tools/list identical to the pinned one runs unasked.
 */
export function mcpReasons(tool: Tool, liveSha256: string, pinnedSha256: string): McpReason[] {
  const reasons: McpReason[] = [];
  if (tool.annotations?.destructiveHint === true) reasons.push("destructive");
  if (tool.annotations?.readOnlyHint !== true) reasons.push("not_read_only");
  if (liveSha256 !== pinnedSha256) reasons.push("changed");
  return reasons;
}
