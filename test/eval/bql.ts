/**
 * The part of BQL the eval's fake ledger answers. A model writes its own queries, so anything
 * outside this part throws Unsupported: the run is then marked as a gap in the fake, never
 * answered with a guess.
 */

export class Unsupported extends Error {}

export interface Amount {
  readonly number: number;
  readonly currency: string;
}

export interface Position {
  readonly units: Amount;
  readonly cost?: Amount & { readonly date: string };
}

export type Inventory = { readonly inventory: readonly Position[] };

export type Value =
  | null
  | boolean
  | number
  | string
  | readonly string[]
  | Amount
  | Position
  | Inventory;

export interface Row {
  readonly date: string;
  readonly flag: string;
  readonly payee: string | null;
  readonly narration: string;
  readonly links: readonly string[];
  readonly tags: readonly string[];
  readonly account: string;
  readonly position: Position;
}

export interface AccountInfo {
  readonly name: string;
  readonly zh?: string;
  readonly open: string;
  readonly close?: string;
}

export interface QueryContext {
  readonly today: string;
  readonly accounts: readonly AccountInfo[];
}

type Expr =
  | { readonly op: "lit"; readonly value: Value }
  | { readonly op: "col"; readonly name: string }
  | { readonly op: "call"; readonly name: string; readonly args: readonly Expr[] }
  | { readonly op: "bin"; readonly name: string; readonly left: Expr; readonly right: Expr }
  | { readonly op: "not"; readonly arg: Expr }
  | { readonly op: "null"; readonly arg: Expr; readonly negated: boolean }
  | { readonly op: "in"; readonly arg: Expr; readonly list: readonly Expr[] };

interface Target {
  readonly expr: Expr;
  readonly name: string;
}

interface Token {
  readonly kind: "str" | "date" | "num" | "word" | "op";
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

const TOKEN =
  /\s*(?:('(?:[^'])*'|"(?:[^"])*")|(\d{4}-\d{2}-\d{2})|(\d+(?:\.\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|(!=|<=|>=|[=<>~(),*;+-]))/y;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  const source = text.trimEnd();
  while (at < source.length) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(source);
    if (m === null) throw new Unsupported(`cannot read the query at ${source.slice(at, at + 20)}`);
    const [all, str, date, num, word, op] = m;
    const value = str ?? date ?? num ?? word ?? op ?? "";
    const kind = str ? "str" : date ? "date" : num ? "num" : word ? "word" : "op";
    at += all.length;
    tokens.push({ kind, text: value, start: at - value.length, end: at });
  }
  return tokens;
}

class Parser {
  private i = 0;
  constructor(
    private readonly source: string,
    private readonly tokens: readonly Token[],
  ) {}

  private peek() {
    return this.tokens[this.i];
  }

  private is(word: string, offset = 0) {
    const t = this.tokens[this.i + offset];
    return t !== undefined && t.kind !== "str" && t.text.toUpperCase() === word;
  }

  take(word: string): boolean {
    if (!this.is(word)) return false;
    this.i++;
    return true;
  }

  expect(word: string): void {
    if (!this.take(word)) throw new Unsupported(`expected ${word}`);
  }

  next(): Token {
    const t = this.tokens[this.i++];
    if (t === undefined) throw new Unsupported("the query ends too soon");
    return t;
  }

  done(): void {
    this.take(";");
    const left = this.peek();
    if (left !== undefined) throw new Unsupported(`unsupported clause at ${left.text}`);
  }

  list(): Expr[] {
    const out = [this.expr()];
    while (this.take(",")) out.push(this.expr());
    return out;
  }

  targets(): Target[] {
    if (this.take("*"))
      return ["date", "flag", "payee", "narration", "account", "position"].map((name) => ({
        expr: { op: "col", name },
        name,
      }));
    const out: Target[] = [];
    do {
      const from = this.peek()?.start ?? 0;
      const expr = this.expr();
      const to = this.tokens[this.i - 1]?.end ?? from;
      const name = this.take("AS") ? this.next().text : this.source.slice(from, to);
      out.push({ expr, name });
    } while (this.take(","));
    return out;
  }

  expr(): Expr {
    let left = this.and();
    while (this.take("OR")) left = { op: "bin", name: "OR", left, right: this.and() };
    return left;
  }

  private and(): Expr {
    let left = this.unary();
    while (this.take("AND")) left = { op: "bin", name: "AND", left, right: this.unary() };
    return left;
  }

  private unary(): Expr {
    if (this.take("NOT")) return { op: "not", arg: this.unary() };
    return this.comparison();
  }

  private comparison(): Expr {
    const left = this.sum();
    if (this.take("IS")) {
      const negated = this.take("NOT");
      this.expect("NULL");
      return { op: "null", arg: left, negated };
    }
    if (this.is("NOT") && this.is("IN", 1)) {
      this.i += 2;
      return { op: "not", arg: this.inList(left) };
    }
    if (this.take("IN")) return this.inList(left);
    for (const name of ["!=", "<=", ">=", "=", "<", ">", "~"])
      if (this.take(name)) return { op: "bin", name, left, right: this.sum() };
    return left;
  }

  private inList(arg: Expr): Expr {
    if (!this.take("(")) return { op: "in", arg, list: [this.sum()] };
    const list = this.list();
    this.expect(")");
    return { op: "in", arg, list };
  }

  private sum(): Expr {
    let left = this.primary();
    for (;;) {
      const name = this.take("+") ? "+" : this.take("-") ? "-" : undefined;
      if (name === undefined) return left;
      left = { op: "bin", name, left, right: this.primary() };
    }
  }

  private primary(): Expr {
    const t = this.next();
    if (t.kind === "str") return { op: "lit", value: t.text.slice(1, -1) };
    if (t.kind === "date") return { op: "lit", value: t.text };
    if (t.kind === "num") return { op: "lit", value: Number(t.text) };
    if (t.text === "-") {
      const arg = this.primary();
      if (arg.op !== "lit" || typeof arg.value !== "number")
        throw new Unsupported("unary minus on something else than a number");
      return { op: "lit", value: -arg.value };
    }
    if (t.text === "(") {
      const inner = this.expr();
      this.expect(")");
      return inner;
    }
    if (t.kind !== "word") throw new Unsupported(`unexpected ${t.text}`);
    const upper = t.text.toUpperCase();
    if (upper === "NULL") return { op: "lit", value: null };
    if (upper === "TRUE" || upper === "FALSE") return { op: "lit", value: upper === "TRUE" };
    if (!this.take("(")) return { op: "col", name: t.text.toLowerCase() };
    if (this.take("*")) {
      this.expect(")");
      return { op: "call", name: t.text.toLowerCase(), args: [] };
    }
    if (this.take(")")) return { op: "call", name: t.text.toLowerCase(), args: [] };
    const args = this.list();
    this.expect(")");
    return { op: "call", name: t.text.toLowerCase(), args };
  }
}

const AGGREGATES = new Set(["sum", "count", "first", "last", "min", "max"]);

const hasAggregate = (e: Expr): boolean =>
  e.op === "call"
    ? AGGREGATES.has(e.name) || e.args.some(hasAggregate)
    : e.op === "bin"
      ? hasAggregate(e.left) || hasAggregate(e.right)
      : false;

const isPosition = (v: Value): v is Position => typeof v === "object" && v !== null && "units" in v;
const isInventory = (v: Value): v is Inventory =>
  typeof v === "object" && v !== null && "inventory" in v;
const isAmount = (v: Value): v is Amount =>
  typeof v === "object" && v !== null && "number" in v && "currency" in v;

const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** Lots with the same units currency and cost are one position, as beancount adds them. */
function inventory(positions: readonly Position[]): Inventory {
  const lots = new Map<string, Position>();
  for (const p of positions) {
    const key = JSON.stringify([p.units.currency, p.cost ?? null]);
    const held = lots.get(key);
    lots.set(key, {
      ...p,
      units: {
        currency: p.units.currency,
        number: round((held?.units.number ?? 0) + p.units.number),
      },
    });
  }
  return { inventory: [...lots.values()].filter((p) => p.units.number !== 0) };
}

const costOf = (p: Position): Amount =>
  p.cost === undefined
    ? p.units
    : { number: round(p.units.number * p.cost.number), currency: p.cost.currency };

function toPositions(v: Value): Position[] {
  if (isInventory(v)) return [...v.inventory];
  if (isPosition(v)) return [v];
  if (isAmount(v)) return [{ units: v }];
  throw new Unsupported("not a position or an amount");
}

function convert(v: Value, one: (p: Position) => Amount): Value {
  if (isInventory(v)) return inventory(v.inventory.map((p) => ({ units: one(p) })));
  if (isPosition(v)) return one(v);
  if (isAmount(v)) return v;
  throw new Unsupported("not a position");
}

function column(row: Row, name: string): Value {
  switch (name) {
    case "date":
      return row.date;
    case "year":
      return Number(row.date.slice(0, 4));
    case "month":
      return Number(row.date.slice(5, 7));
    case "day":
      return Number(row.date.slice(8, 10));
    case "flag":
      return row.flag;
    case "payee":
      return row.payee;
    case "narration":
      return row.narration;
    case "description":
      return [row.payee, row.narration].filter(Boolean).join(" | ");
    case "links":
      return row.links;
    case "tags":
      return row.tags;
    case "account":
      return row.account;
    case "position":
      return row.position;
    case "number":
      return row.position.units.number;
    case "currency":
      return row.position.units.currency;
    case "cost_number":
      return row.position.cost?.number ?? null;
    case "cost_currency":
      return row.position.cost?.currency ?? null;
    case "cost_date":
      return row.position.cost?.date ?? null;
    default:
      throw new Unsupported(`column ${name}`);
  }
}

function compare(a: Value, b: Value): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  const x = typeof a === "string" ? a : JSON.stringify(a);
  const y = typeof b === "string" ? b : JSON.stringify(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

function evaluate(e: Expr, group: readonly Row[], ctx: QueryContext): Value {
  const row = group[0];
  const go = (x: Expr) => evaluate(x, group, ctx);
  switch (e.op) {
    case "lit":
      return e.value;
    case "col":
      if (row === undefined) return null;
      return column(row, e.name);
    case "not":
      return go(e.arg) !== true;
    case "null":
      return (go(e.arg) === null) !== e.negated;
    case "in": {
      const value = go(e.arg);
      const options = e.list.flatMap((x) => {
        const v = go(x);
        return Array.isArray(v) ? (v as string[]) : [v];
      });
      return options.some((o) => o === value);
    }
    case "bin": {
      if (e.name === "AND") return go(e.left) === true && go(e.right) === true;
      if (e.name === "OR") return go(e.left) === true || go(e.right) === true;
      const a = go(e.left);
      const b = go(e.right);
      if (a === null || b === null) return false;
      if (e.name === "~") return new RegExp(String(b), "i").test(String(a));
      if (e.name === "+" || e.name === "-") {
        if (typeof a !== "number" || typeof b !== "number")
          throw new Unsupported("arithmetic on something else than numbers");
        return e.name === "+" ? a + b : a - b;
      }
      const c = compare(a, b);
      if (e.name === "=") return c === 0;
      if (e.name === "!=") return c !== 0;
      if (e.name === "<") return c < 0;
      if (e.name === "<=") return c <= 0;
      if (e.name === ">") return c > 0;
      return c >= 0;
    }
    case "call":
      return call(e.name, e.args, group, ctx);
  }
}

function call(
  name: string,
  args: readonly Expr[],
  group: readonly Row[],
  ctx: QueryContext,
): Value {
  const each = () => {
    const arg = args[0];
    if (arg === undefined) throw new Unsupported(`${name} without an argument`);
    return group.map((r) => evaluate(arg, [r], ctx));
  };
  if (name === "count") return group.length;
  if (name === "sum") {
    const values = each();
    return values.every((v) => typeof v === "number")
      ? round(values.reduce<number>((n, v) => n + (v as number), 0))
      : inventory(values.flatMap(toPositions));
  }
  if (name === "first") return each()[0] ?? null;
  if (name === "last") return each().at(-1) ?? null;
  if (name === "min") return each().toSorted(compare)[0] ?? null;
  if (name === "max") return each().toSorted(compare).at(-1) ?? null;

  const values = args.map((a) => evaluate(a, group, ctx));
  const [first, second] = values;
  const account = () => ctx.accounts.find((a) => a.name === first);
  switch (name) {
    case "today":
      return ctx.today;
    case "year":
      return Number(String(first).slice(0, 4));
    case "month":
      return Number(String(first).slice(5, 7));
    case "day":
      return Number(String(first).slice(8, 10));
    case "open_date":
      return account()?.open ?? null;
    case "close_date":
      return account()?.close ?? null;
    case "open_meta":
      if (second === undefined) {
        const zh = account()?.zh;
        return zh === undefined ? "" : `name-zh: ${zh}`;
      }
      if (second !== "name-zh") return null;
      return account()?.zh ?? null;
    case "units":
      return convert(first ?? null, (p) => p.units);
    case "cost":
      return convert(first ?? null, costOf);
    // The fake ledger has no price directives; beancount then leaves the units as they are.
    case "value":
      return convert(first ?? null, (p) => p.units);
    case "root":
      return String(first)
        .split(":")
        .slice(0, Number(second ?? 1))
        .join(":");
    case "leaf":
      return String(first).split(":").at(-1) ?? "";
    case "str":
      return typeof first === "string" ? first : JSON.stringify(first);
    case "lower":
      return String(first).toLowerCase();
    case "upper":
      return String(first).toUpperCase();
    case "abs":
      return Math.abs(Number(first));
    case "neg":
      return -Number(first);
    default:
      throw new Unsupported(`function ${name}`);
  }
}

export interface Table {
  readonly t: "table";
  readonly types: readonly { readonly name: string; readonly dtype: string }[];
  readonly rows: readonly (readonly unknown[])[];
}

const lotText = (p: Position) =>
  p.cost === undefined
    ? p.units.currency
    : `${p.units.currency} {${p.cost.number} ${p.cost.currency}, ${p.cost.date}}`;

function serialise(v: Value): unknown {
  if (isInventory(v))
    return Object.fromEntries(v.inventory.map((p) => [lotText(p), p.units.number]));
  return v;
}

function dtype(v: Value): string {
  if (typeof v === "number") return "Decimal";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "string") return /^\d{4}-\d{2}-\d{2}$/.test(v) ? "date" : "str";
  if (Array.isArray(v)) return "set";
  if (v !== null && isInventory(v)) return "Inventory";
  if (v !== null && isPosition(v)) return "Position";
  if (v !== null && isAmount(v)) return "Amount";
  return "object";
}

export function runQuery(bql: string, rows: readonly Row[], ctx: QueryContext): Table {
  const p = new Parser(bql, tokenize(bql));
  let targets: Target[];
  let distinct = false;
  let balances = false;
  if (p.take("BALANCES")) {
    balances = true;
    const atCost = p.take("AT");
    if (atCost) p.expect("COST");
    const position: Expr = { op: "call", name: "sum", args: [{ op: "col", name: "position" }] };
    targets = [
      { expr: { op: "col", name: "account" }, name: "account" },
      {
        expr: atCost ? { op: "call", name: "cost", args: [position] } : position,
        name: "balance",
      },
    ];
  } else {
    p.expect("SELECT");
    distinct = p.take("DISTINCT");
    targets = p.targets();
  }
  const where = p.take("WHERE") ? p.expr() : undefined;
  let groupBy: Expr[] | undefined;
  if (p.take("GROUP")) {
    p.expect("BY");
    groupBy = p.list();
  }
  const order: { readonly expr: Expr; readonly desc: boolean }[] = [];
  if (p.take("ORDER")) {
    p.expect("BY");
    do {
      const expr = p.expr();
      const desc = p.take("DESC");
      if (!desc) p.take("ASC");
      order.push({ expr, desc });
    } while (p.take(","));
  }
  let limit: number | undefined;
  if (p.take("LIMIT")) limit = Number(p.next().text);
  p.done();

  /** A bare name or a number in GROUP BY and ORDER BY may point at a target. */
  const resolve = (e: Expr): Expr => {
    if (e.op === "col") return targets.find((t) => t.name === e.name)?.expr ?? e;
    if (e.op === "lit" && typeof e.value === "number") return targets[e.value - 1]?.expr ?? e;
    return e;
  };

  const matched = rows.filter((r) => where === undefined || evaluate(where, [r], ctx) === true);
  let groups: Row[][];
  const aggregated = targets.some((t) => hasAggregate(t.expr)) || groupBy !== undefined;
  if (aggregated) {
    const keys =
      groupBy?.map(resolve) ?? targets.filter((t) => !hasAggregate(t.expr)).map((t) => t.expr);
    const byKey = new Map<string, Row[]>();
    for (const r of matched) {
      const key = JSON.stringify(keys.map((k) => evaluate(k, [r], ctx)));
      byKey.set(key, [...(byKey.get(key) ?? []), r]);
    }
    groups = [...byKey.values()];
  } else groups = matched.map((r) => [r]);
  if (balances) order.push({ expr: { op: "col", name: "account" }, desc: false });

  let out = groups.map((group) => ({
    values: targets.map((t) => evaluate(t.expr, group, ctx)),
    keys: order.map((o) => evaluate(resolve(o.expr), group, ctx)),
  }));
  out = out.toSorted((a, b) => {
    for (const [i, o] of order.entries()) {
      const c = compare(a.keys[i] ?? null, b.keys[i] ?? null);
      if (c !== 0) return o.desc ? -c : c;
    }
    return 0;
  });
  if (distinct) {
    const seen = new Set<string>();
    out = out.filter((r) => {
      const key = JSON.stringify(r.values);
      return !seen.has(key) && seen.add(key) !== undefined;
    });
  }
  const limited = limit === undefined ? out : out.slice(0, limit);
  return {
    t: "table",
    types: targets.map((t, i) => ({
      name: t.name,
      dtype: dtype(limited.find((r) => r.values[i] !== null)?.values[i] ?? null),
    })),
    rows: limited.map((r) => r.values.map(serialise)),
  };
}
