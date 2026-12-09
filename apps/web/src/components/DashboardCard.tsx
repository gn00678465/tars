import type { WireItem } from "@tars/protocol";
import {
  type Dashboard,
  DASHBOARD_WORDS as W,
  readDashboard,
  signedPercent,
  stockFigures,
} from "@tars/protocol/dashboard";
import { lazy, type ReactNode, Suspense, useMemo } from "react";
import type { DashboardView } from "./dashboard/view.ts";

type ToolCall = Extract<WireItem, { kind: "tool_call" }>;

const DashboardSurface = lazy(() => import("./dashboard/DashboardSurface.tsx"));

const CURRENCY = { TW: "TWD", US: "USD" } as const;

export function readCall(text: string, truncated: boolean): Dashboard | undefined {
  if (truncated) return undefined;
  try {
    const read = readDashboard(JSON.parse(text), { kind: "accepted" });
    return read.ok ? read.dashboard : undefined;
  } catch {
    return undefined;
  }
}

export function viewOf(d: Dashboard): DashboardView {
  const stocks = d.stocks.map((s) => {
    const f = stockFigures(s);
    return {
      symbol: s.symbol,
      name: s.name,
      market: s.market,
      marketWord: W.market[s.market],
      kind: s.kind,
      kindWord: W.kind[s.kind],
      relationWord: W.relation[s.relation],
      currency: CURRENCY[s.market],
      price: f.price,
      asOf: f.asOf,
      change1d: f.change1d,
      change1m: f.change1m,
      change1dText: signedPercent(f.change1d),
      change1mText: signedPercent(f.change1m),
      points: s.dates.map((date, i) => ({ d: date, c: s.closes[i] as number })),
      ...(s.range52w === undefined ? {} : { range52w: s.range52w }),
      ...(s.holding === undefined ? {} : { holding: s.holding }),
      news: s.news.map((n) => ({ ...n, host: new URL(n.url).hostname.replace(/^www\./, "") })),
      events: s.events.map((e) => ({ ...e, symbol: s.symbol, kind: W.event[e.kind] })),
    };
  });
  const dates = stocks.map((s) => s.asOf).toSorted();
  const asOf = dates.at(-1) ?? "";
  return {
    title: d.title,
    asOf,
    asOfFrom: dates[0] ?? asOf,
    stocks,
    upcoming: stocks
      .flatMap((s) => s.events)
      .filter((e) => e.date >= asOf)
      .toSorted((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
  };
}

export default function DashboardCard({ call, step }: { call: ToolCall; step: ReactNode }) {
  const view = useMemo(() => {
    const d = readCall(call.input, call.truncated);
    return d === undefined ? undefined : viewOf(d);
  }, [call.input, call.truncated]);
  const fallback = (
    <>
      <p className="ui-form-fallback">儀表板內容不完整或格式不對，無法顯示。</p>
      {step}
    </>
  );
  if (view === undefined) return fallback;
  return (
    <Suspense fallback={null}>
      <DashboardSurface callId={call.callId} view={view} invalid={fallback} />
    </Suspense>
  );
}
