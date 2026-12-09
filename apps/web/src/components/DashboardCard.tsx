import type { WireItem } from "@tars/protocol";
import {
  type Dashboard,
  DASHBOARD_WORDS as W,
  dayAt,
  eventsFrom,
  percentTrend,
  readDashboard,
  signedPercent,
  stockFigures,
} from "@tars/protocol/dashboard";
import { lazy, type ReactNode, Suspense, useMemo, useSyncExternalStore } from "react";
import type { DrawnText } from "../drawn/state.ts";
import type { DashboardView } from "./dashboard/view.ts";

type ToolCall = Extract<WireItem, { kind: "tool_call" }>;

const DashboardSurface = lazy(() => import("./dashboard/DashboardSurface.tsx"));

const CURRENCY = { TW: "TWD", US: "USD" } as const;

export function readCall(text: string): Dashboard | undefined {
  try {
    const read = readDashboard(JSON.parse(text), { kind: "accepted" });
    return read.ok ? read.dashboard : undefined;
  } catch {
    return undefined;
  }
}

const OWNER_ZONE = "Asia/Taipei";

export function viewOf(d: Dashboard, today: string): DashboardView {
  const stocks = d.stocks.map((s) => {
    const f = stockFigures(s);
    const events = eventsFrom(s.events, today);
    return {
      symbol: s.symbol,
      name: s.name,
      market: s.market,
      marketWord: W.market[s.market],
      kind: s.kind,
      kindWord: W.kind[s.kind],
      relation: s.relation,
      relationWord: W.relation[s.relation],
      currency: CURRENCY[s.market],
      price: f.price,
      asOf: f.asOf,
      change1d: f.change1d,
      change1m: f.change1m,
      change1dText: signedPercent(f.change1d),
      change1mText: signedPercent(f.change1m),
      change1dTrend: percentTrend(f.change1d),
      change1mTrend: percentTrend(f.change1m),
      points: s.dates.map((date, i) => ({ d: date, c: s.closes[i] as number })),
      ...(s.range52w === undefined ? {} : { range52w: s.range52w }),
      ...(s.holding === undefined ? {} : { holding: s.holding }),
      news: s.news.map((n) => ({ ...n, host: new URL(n.url).hostname.replace(/^www\./, "") })),
      events: [
        ...events.past.map((e) => ({ ...e, past: true })),
        ...events.upcoming.map((e) => ({ ...e, past: false })),
      ].map((e) => ({ ...e, symbol: s.symbol, kind: W.event[e.kind] })),
    };
  });
  const dates = stocks.map((s) => s.asOf).toSorted();
  const asOf = dates.at(-1) ?? "";
  return {
    title: d.title,
    asOf,
    asOfFrom: dates[0] ?? asOf,
    stocks,
    upcoming: eventsFrom(
      stocks.flatMap((s) => s.events),
      today,
    ).upcoming,
  };
}

const ownerToday = () => dayAt(new Date(), OWNER_ZONE);

// A timer set for midnight can fire hours late after the computer sleeps, so check each minute;
// a background tab's timers are throttled, so check again when it is shown.
function watchDay(changed: () => void) {
  const timer = setInterval(changed, 60_000);
  document.addEventListener("visibilitychange", changed);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", changed);
  };
}

export default function DashboardCard({
  call,
  input,
  step,
}: {
  call: ToolCall;
  input: DrawnText;
  step: ReactNode;
}) {
  const text = input.kind === "text" ? input.text : undefined;
  const dashboard = useMemo(() => (text === undefined ? undefined : readCall(text)), [text]);
  const today = useSyncExternalStore(watchDay, ownerToday);
  const view = useMemo(
    () => (dashboard === undefined ? undefined : viewOf(dashboard, today)),
    [dashboard, today],
  );
  const fallback = (
    <>
      <p className="ui-form-fallback">儀表板內容不完整或格式不對，無法顯示。</p>
      {step}
    </>
  );
  if (input.kind === "loading")
    return (
      <>
        <p className="ui-form-fallback">儀表板資料較大，正在向本機端讀取完整內容…</p>
        {step}
      </>
    );
  if (view === undefined) return fallback;
  return (
    <Suspense fallback={null}>
      <DashboardSurface key={call.callId} callId={call.callId} view={view} invalid={fallback} />
    </Suspense>
  );
}
