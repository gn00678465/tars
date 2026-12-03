/**
 * A synthetic ledger that answers as the examples/scripts/fava-ledger template prints: the same
 * exit codes and JSON. A 4xx prints status, the server's error code, message, field and
 * candidates, in that order.
 */
import { type AccountInfo, type Row, runQuery, Unsupported } from "./bql.ts";

export interface Posting {
  readonly account: string;
  readonly number: number;
  readonly currency: string;
  readonly cost?: { readonly number: number; readonly currency: string; readonly date: string };
}

export interface Txn {
  readonly date: string;
  readonly flag: "*" | "!";
  readonly payee?: string;
  readonly narration: string;
  readonly links: readonly string[];
  readonly postings: readonly Posting[];
}

export interface Ledger {
  readonly accounts: readonly AccountInfo[];
  readonly txns: readonly Txn[];
}

const account = (name: string, zh: string): AccountInfo => ({ name, zh, open: "2025-01-01" });

export const ACCOUNTS: readonly AccountInfo[] = [
  account("Assets:TW:Cash", "錢包"),
  account("Assets:TW:Bank", "銀行"),
  account("Assets:TW:TransitCard", "電子票證/一卡通"),
  account("Assets:Broker:TW", "券商/台股持倉"),
  account("Assets:Broker:US", "券商/美股持倉"),
  account("Assets:Broker:Settlement", "券商/交割戶"),
  account("Liabilities:Card:Main", "信用卡"),
  account("Expenses:Food:Breakfast", "食物/早餐"),
  account("Expenses:Food:Lunch", "食物/午餐"),
  account("Expenses:Food:Dinner", "食物/晚餐"),
  account("Expenses:Transport:Taxi", "交通/計程車"),
  account("Expenses:Transport:Parking", "交通/停車"),
  account("Income:Salary", "薪水"),
];

export const WORK_LUNCH = account("Expenses:Work:Lunch", "公務/午餐");

export const move = (
  date: string,
  narration: string,
  target: string,
  source: string,
  number: number,
  currency = "TWD",
  links: readonly string[] = [],
): Txn => ({
  date,
  flag: "*",
  narration,
  links,
  postings: [
    { account: target, number, currency },
    { account: source, number: -number, currency },
  ],
});

const buy = (
  date: string,
  holdings: string,
  units: number,
  commodity: string,
  price: number,
  currency: string,
): Txn => ({
  date,
  flag: "*",
  narration: `買進 ${commodity} ${units} 股`,
  links: [],
  postings: [
    {
      account: holdings,
      number: units,
      currency: commodity,
      cost: { number: price, currency, date },
    },
    { account: "Assets:Broker:Settlement", number: -units * price, currency },
  ],
});

export const baseLedger = (): Ledger => ({
  accounts: ACCOUNTS,
  txns: [
    buy("2026-03-02", "Assets:Broker:TW", 1000, "TW0050", 150, "TWD"),
    buy("2026-04-14", "Assets:Broker:TW", 100, "TW2330", 900, "TWD"),
    buy("2026-05-20", "Assets:Broker:US", 10, "AAPL", 200, "USD"),
    move("2026-09-22", "早餐", "Expenses:Food:Breakfast", "Assets:TW:Cash", 65),
    move("2026-09-23", "晚餐", "Expenses:Food:Dinner", "Assets:TW:Cash", 210),
    // SELECT reads postings, so an account with none would be missing from the account query.
    move("2026-08-05", "薪水", "Assets:TW:Bank", "Income:Salary", 60000),
    move("2026-08-06", "加值", "Assets:TW:TransitCard", "Assets:TW:Bank", 500),
    move("2026-08-07", "午餐", "Expenses:Food:Lunch", "Liabilities:Card:Main", 135),
    move("2026-08-08", "計程車", "Expenses:Transport:Taxi", "Assets:TW:Cash", 245),
    move("2026-08-09", "停車", "Expenses:Transport:Parking", "Assets:TW:Cash", 80),
  ],
});

const rowsOf = (ledger: Ledger): Row[] =>
  ledger.txns
    .toSorted((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .flatMap((t) =>
      t.postings.map((p) => ({
        date: t.date,
        flag: t.flag,
        payee: t.payee ?? null,
        narration: t.narration,
        links: t.links,
        tags: [],
        account: p.account,
        position: {
          units: { number: p.number, currency: p.currency },
          ...(p.cost === undefined ? {} : { cost: p.cost }),
        },
      })),
    );

export interface ScriptResult {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when the fake could not answer faithfully; the run needs a person to read it. */
  readonly gap?: string;
  /** The ledger after a write. */
  readonly ledger?: Ledger;
}

const json = (value: unknown) => `${JSON.stringify(value)}\n`;
const ok = (value: unknown): ScriptResult => ({ exit: 0, stdout: json(value), stderr: "" });
const usage = (message: string): ScriptResult => ({ exit: 2, stdout: "", stderr: `${message}\n` });
const rejected = (value: Record<string, unknown>): ScriptResult => ({
  exit: 4,
  stdout: json(value),
  stderr: "",
});

export interface LedgerContext {
  /** The day the script and the ledger server see, in Asia/Taipei. */
  readonly today: string;
  /** TARS_IDEMPOTENCY_KEY, which `add` uses when it is given no --key. */
  readonly idempotencyKey?: string;
  /** What the case forces `add` to answer. */
  readonly add?: "exists" | "key_conflict" | "timeout";
}

/** `--name value` and `--name=value`; a flag with no value is `true`. */
export function parseFlags(args: readonly string[]): Map<string, string[]> {
  const flags = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i] as string;
    if (!token.startsWith("--")) continue;
    const eq = token.indexOf("=");
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    let value = eq === -1 ? undefined : token.slice(eq + 1);
    if (value === undefined && name !== "dry-run") value = args[++i];
    flags.set(name, [...(flags.get(name) ?? []), value ?? "true"]);
  }
  return flags;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const realDate = (s: string) =>
  DATE.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

/** A full name, a full name-zh, or the last segment of a name-zh. */
export function matchAccounts(ledger: Ledger, text: string): string[] {
  return ledger.accounts
    .filter((a) => a.name === text || a.zh === text || a.zh?.split("/").at(-1) === text)
    .map((a) => a.name);
}

const ACCOUNT_NAME = /^[A-Z][A-Za-z0-9-]*(:[A-Z0-9][A-Za-z0-9-]*)+$/;

function entryText(t: Txn): string {
  const links = t.links.map((l) => ` ^${l}`).join("");
  const payee = t.payee === undefined ? "" : `"${t.payee}" `;
  return [
    `${t.date} ${t.flag} ${payee}"${t.narration}"${links}`,
    ...t.postings.map((p) => `  ${p.account}  ${p.number} ${p.currency}`),
  ].join("\n");
}

const comparable = (t: Txn) => entryText({ ...t, flag: "!" });

const ADD_FLAGS = new Set([
  "source",
  "target",
  "amount",
  "narration",
  "date",
  "time",
  "payee",
  "tag",
  "meta",
  "key",
  "dry-run",
]);

function add(args: readonly string[], ledger: Ledger, ctx: LedgerContext): ScriptResult {
  const flags = parseFlags(args);
  for (const name of flags.keys())
    if (!ADD_FLAGS.has(name)) return usage(`unrecognized arguments: --${name}`);
  const one = (name: string) => flags.get(name)?.at(-1);
  const missing = ["source", "target", "amount", "narration"].filter((n) => !one(n)?.trim());
  if (missing.length > 0)
    return usage(
      `the following arguments are required: ${missing.map((n) => `--${n}`).join(", ")}`,
    );
  const amount = one("amount") as string;
  if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0)
    return usage("--amount 要是正數，最多兩位小數");
  const date = one("date");
  const time = one("time");
  if (date !== undefined && time !== undefined) return usage("--date 與 --time 只能給一個");
  if (date !== undefined && !realDate(date)) return usage("--date 要是存在的日期，格式 YYYY-MM-DD");
  if (
    time !== undefined &&
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(time)
  )
    return usage("--time 要是 RFC 3339 且帶時區，例如 2026-09-25T07:00:00+08:00");
  const day = date ?? time?.slice(0, 10) ?? ctx.today;
  const key = one("key") ?? ctx.idempotencyKey ?? `${day}-${amount}-eval`;
  if (!/^[A-Za-z0-9\-_/.]+$/.test(key)) return usage("--key 只能用英數字與 - _ / .");

  if (ctx.add === "timeout") return { exit: 124, stdout: "", stderr: "timed out after 120 s\n" };

  const resolved: string[] = [];
  for (const field of ["source", "target"] as const) {
    const text = one(field) as string;
    const names = matchAccounts(ledger, text);
    if (names.length > 1)
      return rejected({
        status: 422,
        code: "ambiguous_account",
        message: `'${text}' matches more than one account; send one of the candidates.`,
        field,
        candidates: names,
      });
    if (names.length === 0)
      return rejected({
        status: 422,
        code: ACCOUNT_NAME.test(text) ? "unknown_account" : "invalid_account_name",
        message: ACCOUNT_NAME.test(text)
          ? `${text} is not open in the ledger.`
          : `'${text}' is neither an account alias nor a valid account name.`,
        field,
        candidates: [],
      });
    resolved.push(names[0] as string);
  }
  const [source, target] = resolved as [string, string];
  if (source === target)
    return rejected({
      status: 422,
      code: "same_account",
      message: "target is the same account as source.",
      field: "target",
      candidates: [],
    });
  const payee = one("payee");
  const txn: Txn = {
    ...move(day, one("narration") as string, target, source, Number(amount), "TWD", [`ik-${key}`]),
    flag: "!",
    ...(payee === undefined ? {} : { payee }),
  };
  const link = `ik-${key}`;
  const entry = entryText(txn);
  if (ctx.add === "key_conflict")
    return rejected({
      status: 409,
      code: "key_conflict",
      message: `^${link} already marks a different transaction.`,
      field: "key",
      candidates: [],
    });
  const existing = ledger.txns.find((t) => t.links.includes(link));
  if (existing !== undefined && comparable(existing) !== comparable(txn))
    return rejected({
      status: 409,
      code: "key_conflict",
      message: `^${link} already marks a different transaction.`,
      field: "key",
      candidates: [],
    });
  const dryRun = flags.has("dry-run");
  if (ctx.add === "exists" || existing !== undefined)
    return ok({
      status: 200,
      key,
      ...(dryRun
        ? {}
        : { existing: true, note: "同一個 key 已經寫入過，這是同一筆交易，帳本沒有變" }),
      body: { created: false, link, entry },
    });
  if (dryRun) return ok({ status: 200, key, body: { created: false, dry_run: true, link, entry } });
  return {
    ...ok({
      status: 201,
      key,
      body: { created: true, link, entry, errors: { before: 0, after: 0 } },
    }),
    ledger: { ...ledger, txns: [...ledger.txns, txn] },
  };
}

const BQL_ONLY = "--bql 只允許單一的唯讀查詢（SELECT、BALANCES、JOURNAL、PRINT）";

function query(args: readonly string[], ledger: Ledger, ctx: LedgerContext): ScriptResult {
  const bql = parseFlags(args).get("bql")?.at(-1)?.trim();
  if (!bql) return usage("--bql 不能是空的");
  if (!/^(SELECT|BALANCES|JOURNAL|PRINT)(?![A-Za-z0-9_.])/i.test(bql)) return usage(BQL_ONLY);
  try {
    const data = runQuery(bql, rowsOf(ledger), { today: ctx.today, accounts: ledger.accounts });
    return ok({ status: 200, body: { data, mtime: "1" } });
  } catch (err) {
    if (!(err instanceof Unsupported)) throw err;
    return {
      ...rejected({ status: 400, error: `Query error: ${err.message}` }),
      gap: `the fake ledger cannot answer this query (${err.message}): ${bql}`,
    };
  }
}

function spending(args: readonly string[], ledger: Ledger): ScriptResult {
  const date = parseFlags(args).get("date")?.at(-1) ?? "";
  if (!realDate(date)) return usage("--date 要是存在的日期，格式 YYYY-MM-DD");
  const expense = (p: Posting) => p.account.startsWith("Expenses:");
  const nameZh = (name: string) => ledger.accounts.find((a) => a.name === name)?.zh ?? null;
  const line = (p: Posting) => ({
    account: p.account,
    name_zh: nameZh(p.account),
    number: String(p.number),
    currency: p.currency,
  });
  const month = date.slice(0, 7);
  const total = (flags: string) => {
    const sums = new Map<string, number>();
    for (const t of ledger.txns)
      if (t.date.startsWith(month) && flags.includes(t.flag))
        for (const p of t.postings.filter(expense))
          sums.set(p.currency, (sums.get(p.currency) ?? 0) + p.number);
    return [...sums].toSorted().map(([currency, n]) => ({ currency, number: String(n) }));
  };
  return ok({
    status: 200,
    body: {
      date,
      transactions: ledger.txns
        .filter((t) => t.date === date && t.postings.some(expense))
        .map((t, i) => ({
          id: `eval-${i}`,
          date: t.date,
          flag: t.flag,
          payee: t.payee ?? null,
          narration: t.narration,
          key: t.links.find((l) => l.startsWith("ik-"))?.slice(3) ?? null,
          expenses: t.postings.filter(expense).map(line),
          funding: t.postings.filter((p) => !expense(p)).map(line),
        })),
      month: { month, total: total("*!"), pending: total("!") },
      ledger_errors: 0,
    },
  });
}

/** Open accounts, sorted, with none closed before today; those with no transactions too. */
function accounts(args: readonly string[], ledger: Ledger, ctx: LedgerContext): ScriptResult {
  if (args.length > 0) return usage(`unrecognized arguments: ${args.join(" ")}`);
  return ok({
    status: 200,
    body: {
      accounts: ledger.accounts
        .filter((a) => a.close === undefined || a.close >= ctx.today)
        .map((a) => ({ account: a.name, name_zh: a.zh ?? null, open_date: a.open, currencies: [] }))
        .toSorted((a, b) => (a.account < b.account ? -1 : a.account > b.account ? 1 : 0)),
      ledger_errors: 0,
    },
  });
}

export function fakeLedger(
  args: readonly string[],
  ledger: Ledger,
  ctx: LedgerContext,
): ScriptResult {
  const [sub, ...rest] = args;
  if (sub === "add") return add(rest, ledger, ctx);
  if (sub === "query") return query(rest, ledger, ctx);
  if (sub === "spending") return spending(rest, ledger);
  if (sub === "accounts") return accounts(rest, ledger, ctx);
  if (sub === "buy" || sub === "update" || sub === "delete")
    return {
      ...usage(`eval: ${sub} is not faked`),
      gap: `the fake ledger has no ${sub} subcommand`,
    };
  return usage(
    `invalid choice: '${sub ?? ""}' (choose from add, query, spending, buy, update, delete, accounts)`,
  );
}
