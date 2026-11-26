import { expect, test } from "vite-plus/test";
import { riskOf, RISK_TEXT, type Risk } from "./approval-risk.ts";

const EFFECTS = ["read-only", "local-write", "external-write"] as const;
const SECRETS = [null, "fava"] as const;
const DOMAINS = {
  none: [],
  one: ["api.example.com"],
  many: ["api.example.com", "cdn.example.com"],
  any: ["*"],
  "many and any": ["api.example.com", "*"],
} as const;

/** The rule, written out once more by hand: every combination of the three fields. */
function expected(effects: string, secret: string | null, any: boolean): Risk {
  if (effects === "external-write" || secret !== null || any) return "high";
  return effects === "local-write" ? "medium" : "low";
}

const rows = EFFECTS.flatMap((effects) =>
  SECRETS.flatMap((secret) =>
    Object.entries(DOMAINS).map(([hosts, domains]) => ({ effects, secret, hosts, domains })),
  ),
);

test("the table has every combination: 3 effects × 2 secrets × 5 host sets", () => {
  expect(rows).toHaveLength(30);
});

test.each(rows)("$effects, secret $secret, hosts $hosts", ({ effects, secret, domains }) => {
  expect(riskOf({ effects, secret, domains: [...domains] })).toBe(
    expected(effects, secret, (domains as readonly string[]).includes("*")),
  );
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
