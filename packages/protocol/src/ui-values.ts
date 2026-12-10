/**
 * The derived numbers a ui_show screen may show and how its numbers read. No zod here: the page's
 * A2UI chunk imports this, and A2UI brings its own zod 3, which must not meet the page's zod 4.
 */

export const UI_CALCS = [
  "last",
  "first",
  "count",
  "min",
  "max",
  "sum",
  "average",
  "change",
  "changePercent",
] as const;
export type UiCalc = (typeof UI_CALCS)[number];

/** A change by `days` takes the value whose date is this close to `days` before the last one. */
export const UI_DAYS_BEFORE = 2;
export const UI_DAYS_AFTER = 5;

export interface CalcArgs {
  readonly back?: number;
  readonly days?: number;
  /** For `days` and `maxGapDays`: the dates, YYYY-MM-DD, one to a value. */
  readonly dates?: readonly unknown[];
  /** A change whose base is dated more than this many days before the last value has none. */
  readonly maxGapDays?: number;
}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const daysBetween = (from: string, to: string) =>
  (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;

/** The index `days` back from the last, within [days − UI_DAYS_BEFORE, days + UI_DAYS_AFTER]. */
function baseByDays(values: readonly unknown[], dates: readonly unknown[], days: number) {
  const last = dates[values.length - 1];
  if (typeof last !== "string") return undefined;
  let base: number | undefined;
  let off = Infinity;
  for (let i = 0; i < values.length - 1; i++) {
    const d = dates[i];
    if (typeof d !== "string") continue;
    const back = daysBetween(d, last);
    if (back < days - UI_DAYS_BEFORE || back > days + UI_DAYS_AFTER) continue;
    if (Math.abs(back - days) < off) {
      off = Math.abs(back - days);
      base = i;
    }
  }
  return base;
}

/**
 * One whitelisted calculation over a list. null when the list cannot give it: too short, not
 * numbers where numbers are needed, a change from 0. Strings compare as strings, so min and max
 * of YYYY-MM-DD dates are the earliest and latest.
 */
export function calc(op: UiCalc, values: readonly unknown[], args: CalcArgs = {}): unknown {
  const present = values.filter((v) => v !== null && v !== undefined);
  switch (op) {
    case "last":
      return present.at(-1) ?? null;
    case "first":
      return present[0] ?? null;
    case "count":
      return present.length;
    case "min":
    case "max": {
      const nums = present.every(isNumber);
      const strs = present.every((v) => typeof v === "string");
      if (present.length === 0 || (!nums && !strs)) return null;
      return present.reduce((m, v) =>
        (op === "min" ? (v as number) < (m as number) : (v as number) > (m as number)) ? v : m,
      );
    }
    case "sum":
    case "average": {
      if (present.length === 0 || !present.every(isNumber)) return null;
      const sum = present.reduce((s, v) => s + v, 0);
      return op === "sum" ? sum : sum / present.length;
    }
    case "change":
    case "changePercent": {
      const now = values.at(-1);
      const at =
        args.days !== undefined && args.dates !== undefined
          ? baseByDays(values, args.dates, args.days)
          : values.length - 1 - (args.back ?? 1);
      if (at === undefined || at < 0) return null;
      if (args.maxGapDays !== undefined) {
        const from = args.dates?.[at];
        const to = args.dates?.[values.length - 1];
        if (typeof from !== "string" || typeof to !== "string") return null;
        if (!(daysBetween(from, to) <= args.maxGapDays)) return null;
      }
      const base = values[at];
      if (!isNumber(now) || !isNumber(base)) return null;
      if (op === "change") return now - base;
      return base === 0 ? null : ((now - base) / Math.abs(base)) * 100;
    }
  }
}

export type Trend = "up" | "down" | "flat" | "none";

/** The one flat test: a change is flat when it shows as 0.00, so color, sign and ranks agree. */
export function trendOf(v: unknown): Trend {
  if (!isNumber(v)) return "none";
  if (Math.abs(v).toFixed(2) === "0.00") return "flat";
  return v > 0 ? "up" : "down";
}

/** raw writes a number as it came, no grouping: a year, a code, a range as the result gave it. */
export const UI_FORMATS = [
  "text",
  "number",
  "raw",
  "signed",
  "percent",
  "date",
  "monthDay",
] as const;
export type UiFormat = (typeof UI_FORMATS)[number];

const plain = (v: number) => v.toLocaleString("zh-TW", { maximumFractionDigits: 4 });

/**
 * A value as the screen writes it. A signed or percent number always carries + or −, so a rise
 * and a fall differ without their color; what is not a number shows as —.
 */
export function formatValue(v: unknown, format: UiFormat = "text"): string {
  if (v === null || v === undefined) return "—";
  if (format === "monthDay")
    return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v.slice(5) : formatValue(v);
  if (format === "text" || format === "date") return isNumber(v) ? plain(v) : String(v);
  if (!isNumber(v)) return "—";
  if (format === "number") return plain(v);
  if (format === "raw") return String(v);
  const t = trendOf(v);
  const digits = format === "percent" ? Math.abs(v).toFixed(2) : plain(Math.abs(v));
  const unit = format === "percent" ? "%" : "";
  return t === "flat" ? `${digits}${unit}` : `${t === "up" ? "+" : "−"}${digits}${unit}`;
}

/** The value at a path below an item: "a/b" reads item.a.b; "" is the item itself. */
export function fieldOf(item: unknown, field: string): unknown {
  let v: unknown = item;
  for (const key of field === "" ? [] : field.split("/")) {
    if (typeof v !== "object" || v === null || !Object.hasOwn(v, key)) return undefined;
    if (Array.isArray(v) && !/^\d+$/.test(key)) return undefined;
    v = (v as Record<string, unknown>)[key];
  }
  return v;
}

/** Sort order for any two values: numbers, then strings, then nothing. */
export function compareValues(a: unknown, b: unknown): number {
  const rank = (v: unknown) => (isNumber(v) ? 0 : typeof v === "string" ? 1 : 2);
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 0) return (a as number) - (b as number);
  if (ra === 1) return (a as string).localeCompare(b as string, "en");
  return 0;
}

export function dayAt(now: Date, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    ...(timeZone === undefined ? {} : { timeZone }),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export const UI_URL_CHARS = 500;

/** The URL as the browser will open it, or undefined unless it is plain https. */
export function canonicalUrl(url: string): string | undefined {
  if (url.length > UI_URL_CHARS) return undefined;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "") return undefined;
  if (!u.hostname.includes(".")) return undefined;
  return u.href;
}
