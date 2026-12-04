import type { McpCallback } from "./plugin/state.ts";

export const CALLBACK_PATH = "/mcp/oauth/callback";

/**
 * The authorization server's redirect back to this page. Its code and state leave the address
 * bar before anything else runs, so neither history, a bookmark nor a later script sees them; they
 * stay in memory until mcp.signin.complete takes them, never in storage or the console.
 */
export function takeMcpCallback(
  loc: Pick<Location, "pathname" | "search">,
  history: Pick<History, "replaceState">,
): McpCallback | undefined {
  if (loc.pathname !== CALLBACK_PATH) return undefined;
  const q = new URLSearchParams(loc.search);
  history.replaceState(null, "", "/");
  const state = q.get("state") ?? "";
  const code = q.get("code");
  const iss = q.get("iss");
  const error = q.get("error");
  // The server's error wins: a response carries one or the other.
  return {
    state,
    ...(error !== null ? { error } : code === null ? {} : { code }),
    ...(iss === null ? {} : { iss }),
  };
}
