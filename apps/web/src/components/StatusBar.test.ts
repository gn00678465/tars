// @vitest-environment node
import type { WireStatus } from "@tars/protocol";
import { expect, test } from "vite-plus/test";
import { monthSpendText, providerSpend, reach, spendFigure } from "./StatusBar.tsx";

type Provider = WireStatus["providers"][number];

const p = (extra: Partial<Provider>): Provider => ({
  name: "anthropic",
  spentUsd: 12.4,
  quotaUsd: 100,
  warnUsd: 80,
  stopUsd: 95,
  stopped: false,
  ...extra,
});

test("A3: the period as status says it; 估 unless status says the figure is not an estimate", () => {
  expect(spendFigure(p({ period: "month", estimated: true }))).toBe("本月 12.40 / 100 USD 估");
  expect(spendFigure(p({ period: "cumulative", estimated: false }))).toBe("累計 12.40 / 100 USD");
  // A local end older than both fields.
  expect(spendFigure(p({}))).toBe("本期 12.40 / 100 USD 估");
  const status = { providers: [p({ period: "month", estimated: false })] } as WireStatus;
  expect(providerSpend(status, "anthropic")).toEqual({
    text: "本月 12.40 / 100 USD",
    stopped: false,
  });
});

test("the sidebar's month: the monthly providers summed; none monthly, no line", () => {
  const status = (providers: Provider[]) => ({ providers }) as WireStatus;
  expect(
    monthSpendText(
      status([
        p({ period: "month", spentUsd: 3 }),
        p({ period: "month", spentUsd: 1.234, quotaUsd: 5.5 }),
      ]),
    ),
  ).toBe("本月花費 $4.23 ／ 預算 $105.50");
  // A cumulative figure, or one whose period is not said, is not this month's.
  expect(monthSpendText(status([p({ period: "month" }), p({ period: "cumulative" })]))).toBe(
    "本月花費 $12.40 ／ 預算 $100",
  );
  expect(monthSpendText(status([p({ period: "cumulative" }), p({})]))).toBeUndefined();
  expect(monthSpendText(undefined)).toBeUndefined();
});

test("reach: online only with the local end there; the first connect is not offline yet", () => {
  const online = { connection: "open", relay: { online: true } } as const;
  expect(reach(online)).toBe("online");
  expect(reach({ ...online, relay: { online: false } })).toBe("offline");
  expect(reach({ connection: "connecting", relay: { online: false } })).toBe("connecting");
  expect(reach({ connection: "connecting", reconnect: 1, relay: { online: false } })).toBe(
    "offline",
  );
  expect(reach({ connection: "auth_expired", relay: { online: true } })).toBe("offline");
});
