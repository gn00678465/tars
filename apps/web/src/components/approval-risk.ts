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
  // only does not say it reads, or that the owner set to always ask, is medium.
  if ("reasons" in a)
    return a.reasons.some((r) => r === "destructive" || r === "changed") ? "high" : "medium";
  const open = a.domains.some((d) => !FIXED_HOST.test(d));
  if (a.effects === "external-write" || a.secret !== null || open) return "high";
  if (a.effects === "local-write") return "medium";
  if (a.effects === "read-only") return "low";
  return "high";
}

/** A script's declared effect, as its card says it. */
export const EFFECTS: Readonly<Record<string, string>> = {
  "read-only": "只讀",
  "local-write": "寫本機",
  "external-write": "寫外部",
};

/** Why an MCP call asks (M4 D7), one line each. */
export const MCP_REASONS: Record<McpRisk["reasons"][number], string> = {
  destructive: "工具標示會刪改資料",
  not_read_only: "工具沒有標示唯讀",
  changed: "工具定義和連線時釘選的不同",
  owner_asks: "你設定這個工具一律詢問",
};

// Everything that prints as nothing or as something else: control and format characters
// (zero-width, bidi overrides), line and paragraph separators, every space but U+0020, the
// general-purpose combining marks (e + U+0301 looks like é) and variation selectors. Not all of
// \p{M}: scripts such as Thai and the Indic ones need theirs to be read at all.
const UNSEEN_CLASS = /^[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]$/u;
const UNSEEN_RANGES: readonly (readonly [number, number])[] = [
  [0x00a0, 0x00a0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0x0300, 0x036f],
  [0x1ab0, 0x1aff],
  [0x1dc0, 0x1dff],
  [0x20d0, 0x20ff],
  [0xfe20, 0xfe2f],
  [0xfe00, 0xfe0f],
  [0xe0100, 0xe01ef],
];

function unseen(c: string, n: number): boolean {
  return UNSEEN_CLASS.test(c) || UNSEEN_RANGES.some(([lo, hi]) => n >= lo && n <= hi);
}

/** Anything unseen written as its \u code (A13: the card shows what it is). */
export function seen(text: string): string {
  return Array.from(text, (c) => {
    const n = c.codePointAt(0) as number;
    if (!unseen(c, n)) return c;
    return n > 0xffff ? `\\u{${n.toString(16)}}` : `\\u${n.toString(16).padStart(4, "0")}`;
  }).join("");
}

/** The wildcard host, as the card names it: anyone's host, never a name to skim past. */
export const ANY_HOST = "任意主機（*）";

/**
 * Where a call goes, as the card's 目標 says it: a script's declared hosts, an MCP call's server
 * host. Empty: a script that connects nowhere. Only declared fields, never the model's argv.
 */
export function targetsOf(
  a: ScriptRisk | (McpRisk & Pick<Extract<WireApproval, { action: "mcp_call" }>, "serverUrl">),
): string[] {
  if ("reasons" in a) {
    try {
      return [seen(new URL(a.serverUrl).host)];
    } catch {
      return [seen(a.serverUrl)];
    }
  }
  return a.domains.map((d) => (d === "*" ? ANY_HOST : seen(d)));
}
