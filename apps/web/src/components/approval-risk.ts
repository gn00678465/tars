import type { WireApproval } from "@tars/protocol";

export type Risk = "low" | "medium" | "high";

export const RISK_TEXT: Record<Risk, string> = {
  low: "低風險",
  medium: "中風險",
  high: "高風險",
};

/**
 * The card's risk badge from what the script declared when it went in, never from the model:
 * the highest that applies. Writing outside, a secret (it may spend money) or any host (*) is
 * high; writing here is medium; reading only is low. An effect this page does not know is high,
 * so a newer local end's label is never understated.
 */
export function riskOf(a: Pick<WireApproval, "effects" | "secret" | "domains">): Risk {
  if (a.effects === "external-write" || a.secret !== null || a.domains.includes("*")) return "high";
  if (a.effects === "local-write") return "medium";
  if (a.effects === "read-only") return "low";
  return "high";
}
