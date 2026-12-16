/**
 * chart_show and dashboard_show calls from before ui_show drew screens. Their own renderers are
 * gone; what they showed is put as tables, read loosely, so an old conversation still shows its
 * data and never breaks.
 */
import type { WireItem } from "@tars/protocol";
import { formatValue } from "@tars/protocol/ui-values";
import type { ReactNode } from "react";
import type { DrawnText } from "../../drawn/state.ts";

type ToolCall = Extract<WireItem, { kind: "tool_call" }>;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown) =>
  typeof v === "string" ? v : typeof v === "number" ? formatValue(v, "number") : "";

function Table({ caption, head, rows }: { caption: string; head: string[]; rows: string[][] }) {
  return (
    <div className="ui-table-wrap">
      <table className="ui-table">
        <caption>{caption}</caption>
        <thead>
          <tr>
            {head.map((h) => (
              <th scope="col" key={h}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (
                <td key={j}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function chartTable(v: Record<string, unknown>): ReactNode {
  const series = list(v.series).filter(isObject);
  const unit = text(v.unit);
  return (
    <Table
      caption={`${text(v.title)}${unit === "" ? "" : `（單位：${unit}）`}`}
      head={["項目", ...series.map((s) => text(s.name))]}
      rows={list(v.labels).map((l, i) => [
        text(l),
        ...series.map((s) => text(list(s.values)[i]) || "無資料"),
      ])}
    />
  );
}

function dashboardTable(v: Record<string, unknown>): ReactNode {
  const stocks = list(v.stocks).filter(isObject);
  const news = stocks.flatMap((s) =>
    list(s.news)
      .filter(isObject)
      .map(
        (n) =>
          `${text(s.symbol)} ${text(n.date)} ${text(n.title)}（${text(n.source)}）${text(n.url)}`,
      ),
  );
  return (
    <>
      <Table
        caption={text(v.title)}
        head={["代號", "名稱", "市場", "最新收盤", "資料日期", "筆數"]}
        rows={stocks.map((s) => [
          text(s.symbol),
          text(s.name),
          text(s.market),
          text(list(s.closes).at(-1)),
          text(list(s.dates).at(-1)),
          String(list(s.closes).length),
        ])}
      />
      {news.length === 0 ? null : (
        <ul className="ui-legacy-news">
          {news.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
    </>
  );
}

export default function LegacyCard({
  call,
  input,
  step,
}: {
  call: ToolCall;
  input: DrawnText;
  step: ReactNode;
}) {
  let value: unknown;
  try {
    value = input.kind === "text" ? JSON.parse(input.text) : undefined;
  } catch {
    value = undefined;
  }
  if (input.kind === "loading")
    return (
      <>
        <p className="ui-form-fallback">正在向本機端讀取這份舊資料…</p>
        {step}
      </>
    );
  if (!isObject(value))
    return (
      <>
        <p className="ui-form-fallback">這是舊版的圖表或儀表板，資料讀不到，無法顯示。</p>
        {step}
      </>
    );
  return (
    <section className="ui-view ui-legacy" aria-label="舊版畫面的資料（由 TARS 產生）">
      <header className="ui-view-head">
        {call.name === "chart_show" ? "舊版圖表" : "舊版儀表板"}的資料（由 TARS 產生）
      </header>
      {call.name === "chart_show" ? chartTable(value) : dashboardTable(value)}
    </section>
  );
}
