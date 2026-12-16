import { expect, test } from "vite-plus/test";
import { riskOf, RISK_TEXT, type Risk, targetsOf } from "./approval-risk.ts";

const EFFECTS = ["read-only", "local-write", "external-write"] as const;
const SECRETS = [null, "fava"] as const;
/** Each host set and whether it is open (not only fixed hosts), decided here by hand. */
const DOMAINS: Record<string, readonly [readonly string[], boolean]> = {
  none: [[], false],
  one: [["api.example.com"], false],
  "one with a port": [["api.example.com:8443"], false],
  ipv4: [["192.0.2.10:8080"], false],
  many: [["api.example.com", "cdn.example.com"], false],
  "a host: name with a path": [["192.168.1.10:5230/base", "fava.example.org/beancount"], false],
  "a path with a star": [["fava.example.org/*"], true],
  any: [["*"], true],
  "many and any": [["api.example.com", "*"], true],
  "wildcard subdomain": [["*.example.com"], true],
  "wildcard top-level": [["*.com"], true],
  "wildcard with a port": [["*.workers.dev:443"], true],
  "a star inside": [["api.*.example.com"], true],
  "fixed and wildcard": [["api.example.com", "*.example.com"], true],
  "secret:url": [["secret:url"], true],
  "unknown form (capitals)": [["API.Example.com"], true],
  "unknown form (IPv6)": [["[2001:db8::1]:443"], true],
  "unknown form (empty)": [[""], true],
};

/** The rule, written out once more by hand: every combination of the three fields. */
function expected(effects: string, secret: string | null, open: boolean): Risk {
  if (effects === "external-write" || secret !== null || open) return "high";
  return effects === "local-write" ? "medium" : "low";
}

const rows = EFFECTS.flatMap((effects) =>
  SECRETS.flatMap((secret) =>
    Object.entries(DOMAINS).map(([hosts, [domains, open]]) => ({
      effects,
      secret,
      hosts,
      domains,
      open,
    })),
  ),
);

test("the table has every combination: 3 effects × 2 secrets × 18 host sets", () => {
  expect(rows).toHaveLength(108);
});

test.each(rows)("$effects, secret $secret, hosts $hosts", ({ effects, secret, domains, open }) => {
  expect(riskOf({ effects, secret, domains: [...domains] })).toBe(expected(effects, secret, open));
});

test("a wildcard subdomain is as open as any host: read-only and local-write both read high", () => {
  for (const domains of [["*.com"], ["*.workers.dev"], ["*.example.com"]]) {
    expect(riskOf({ effects: "read-only", secret: null, domains })).toBe("high");
    expect(riskOf({ effects: "local-write", secret: null, domains })).toBe("high");
  }
});

test("named cases: each condition alone makes a read-only script high", () => {
  const base = { effects: "read-only", secret: null, domains: ["api.example.com"] };
  expect(riskOf(base)).toBe("low");
  expect(riskOf({ ...base, secret: "fava" })).toBe("high");
  expect(riskOf({ ...base, domains: ["*"] })).toBe("high");
  expect(riskOf({ ...base, effects: "external-write" })).toBe("high");
  expect(riskOf({ ...base, effects: "local-write" })).toBe("medium");
  expect(riskOf({ ...base, effects: "local-write", domains: ["a.example", "*"] })).toBe("high");
});

test("an effect this page does not know is high, never understated", () => {
  expect(riskOf({ effects: "network-write", secret: null, domains: [] })).toBe("high");
  expect(riskOf({ effects: "", secret: null, domains: [] })).toBe("high");
});

test("each level has its words: the badge is never colour alone", () => {
  expect(RISK_TEXT).toEqual({ low: "低風險", medium: "中風險", high: "高風險" });
});

test("M4 D10.7: an MCP card is high when the tool deletes or left its pin, medium when it only does not say it reads", () => {
  const of = (reasons: ("destructive" | "not_read_only" | "changed")[]) => riskOf({ reasons });
  expect(of(["not_read_only"])).toBe("medium");
  expect(of(["destructive"])).toBe("high");
  expect(of(["changed"])).toBe("high");
  expect(of(["not_read_only", "changed"])).toBe("high");
  expect(of(["destructive", "not_read_only"])).toBe("high");
});

test("the card's 目標: a script's declared hosts, the wildcard named; an MCP call's server host", () => {
  expect(targetsOf({ effects: "read-only", secret: null, domains: [] })).toEqual([]);
  expect(
    targetsOf({
      effects: "external-write",
      secret: null,
      domains: ["api.example.com", "*", "x\u200b.example.com"],
    }),
  ).toEqual(["api.example.com", "任意主機（*）", "x\\u200b.example.com"]);
  expect(
    targetsOf({ reasons: ["not_read_only"], serverUrl: "https://mcp.example.com:8443/mcp" }),
  ).toEqual(["mcp.example.com:8443"]);
  // Not a URL this page can read: shown as it came.
  expect(targetsOf({ reasons: ["not_read_only"], serverUrl: "not a url" })).toEqual(["not a url"]);
});
