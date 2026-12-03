import type { WireApproval } from "@tars/protocol";

export type Risk = "low" | "medium" | "high";

export const RISK_TEXT: Record<Risk, string> = {
  low: "低風險",
  medium: "中風險",
  high: "高風險",
};

const LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
/**
 * One fixed host: a lowercase name or IPv4 address, a port if any, and the path a host: name's
 * address carries (the card shows it; the sandbox still lets through only the host). No wildcard.
 */
const FIXED_HOST = new RegExp(`^(?:${LABEL}\\.)*${LABEL}(?::\\d{1,5})?(?:/[^\\s?#*]*)?$`);

type ScriptRisk = Pick<
  Extract<WireApproval, { action: "run_script" }>,
  "effects" | "secret" | "domains"
>;
type McpRisk = Pick<Extract<WireApproval, { action: "mcp_call" }>, "reasons">;

/**
 * The card's risk badge from what the script declared when it went in, never from the model:
 * the highest that applies. Writing outside, a secret (it may spend money) or a host that is not
 * one fixed host is high; writing here is medium; reading only is low. A wildcard anywhere
 * (`*`, `*.example.com`, `*.com`) reaches anyone's host, as the local end treats it (tars-tool's
 * free rule); `secret:url` and any form this page does not know are high too, as an unknown
 * effect is, so a newer local end's words are never understated.
 */
export function riskOf(a: ScriptRisk | McpRisk): Risk {
  // M4 D10.7: a tool that says it deletes, or whose definition left the pin, is high; one that
  // only does not say it reads is medium. A free call never gets a card.
  if ("reasons" in a) return a.reasons.some((r) => r !== "not_read_only") ? "high" : "medium";
  const open = a.domains.some((d) => !FIXED_HOST.test(d));
  if (a.effects === "external-write" || a.secret !== null || open) return "high";
  if (a.effects === "local-write") return "medium";
  if (a.effects === "read-only") return "low";
  return "high";
}
