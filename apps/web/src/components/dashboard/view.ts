export type Market = "TW" | "US";
export type Kind = "stock" | "etf";
export type Trend = "up" | "down" | "flat" | "none";

export interface NewsView {
  readonly title: string;
  readonly url: string;
  readonly host: string;
  readonly source: string;
  readonly date: string;
}

export interface EventView {
  readonly symbol: string;
  readonly kind: string;
  readonly date: string;
  readonly label: string;
  readonly past: boolean;
}

export interface StockView {
  readonly symbol: string;
  readonly name: string;
  readonly market: Market;
  readonly marketWord: string;
  readonly kind: Kind;
  readonly kindWord: string;
  readonly relation: "held" | "watched";
  readonly relationWord: string;
  readonly currency: string;
  readonly price: number;
  readonly asOf: string;
  readonly change1d: number | null;
  readonly change1m: number | null;
  readonly change1dText: string;
  readonly change1mText: string;
  readonly change1dTrend: Trend;
  readonly change1mTrend: Trend;
  readonly points: readonly { readonly d: string; readonly c: number }[];
  readonly range52w?: { readonly low: number; readonly high: number };
  readonly holding?: { readonly shares: number; readonly avgCost?: number; readonly note?: string };
  readonly news: readonly NewsView[];
  readonly events: readonly EventView[];
}

export interface DashboardView {
  readonly title: string;
  readonly asOf: string;
  readonly asOfFrom: string;
  readonly stocks: readonly StockView[];
  readonly upcoming: readonly EventView[];
}
