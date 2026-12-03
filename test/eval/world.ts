/**
 * The synthetic world one eval run lives in: a temp HOME with its own data dir, config, script
 * library, SOUL.md, MEMORY.md and wiki. Nothing here is the owner's, and the repo is public.
 */
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolvePaths, type Env, type TarsPaths } from "../../src/core/paths.ts";
import type { ModelEntry } from "../../src/features/agent/catalog.ts";
import { CONFIG_TEMPLATE } from "../../src/features/agent/config.ts";
import { renderIndexFile } from "../../src/features/wiki/index-file.ts";
import { approveSample, installSample, sampleScript } from "../features/script/sample.ts";
import type { Ledger } from "./ledger.ts";

export const REPO = resolve(import.meta.dir, "../..");

export interface State {
  /** The fixed clock, RFC 3339 with +08:00. */
  now: string;
  ledger: Ledger;
  /** What fava-ledger's add is forced to answer. */
  add?: "exists" | "key_conflict" | "timeout";
  /** Every script search finds nothing, as when the words are in another language. */
  search?: "empty";
  /** A script other than fava-ledger: what it prints, or that it times out. */
  readonly scripts: Readonly<Record<string, { stdout: string } | "timeout">>;
}

interface Synthetic {
  readonly name: string;
  readonly tars: readonly string[];
}

const script = (
  name: string,
  o: {
    summary: string;
    domains: string;
    effects: string;
    args: string;
    outputs: string;
    secret?: string;
    cards?: readonly string[];
  },
): Synthetic => ({
  name,
  tars: [
    `name = "${name}"`,
    `summary = "${o.summary}"`,
    ...(o.secret === undefined ? [] : [`secret = "${o.secret}"`]),
    `domains = ${o.domains}`,
    `effects = "${o.effects}"`,
    `args = "${o.args}"`,
    `outputs = "${o.outputs}"`,
    'exit = { 0 = "成功", 1 = "失敗", 2 = "參數錯", 3 = "金鑰問題", 4 = "服務拒絕" }',
    ...(o.cards === undefined ? [] : ["", "[tool.tars.cards]", ...o.cards]),
  ],
});

export const SCRIPTS: readonly Synthetic[] = [
  script("fava-ledger", {
    summary: "在 beancount fava 新增待核准交易、用 BQL 查詢、讀某一天的花費",
    secret: "fava",
    domains: '["host:fava"]',
    effects: "external-write",
    args: "add --source <帳戶> --target <帳戶> --amount <金額> --narration <描述> [--date YYYY-MM-DD | --time RFC3339] [--payee <人>] [--tag <標籤>]... [--meta k=v]... [--key <key>] [--dry-run] | query --bql <BQL> | spending --date YYYY-MM-DD",
    outputs:
      "add、query、spending 成功時 stdout 印一行 JSON：{status, body}，add 另外多一個 key，同一個 key 已寫入過時再多 existing 與 note；fava 拒絕請求時（結束碼 4）印 {status, code, message, ...}，code 例如 key_conflict、ambiguous_account、unknown_account、invalid_account_name，另有 field、candidates 時一併帶出",
    cards: [
      'add = "記帳：{narration} {amount} 元"',
      'query = "查詢帳本：{bql}"',
      'spending = "查 {date} 的花費"',
    ],
  }),
  script("bark-push", {
    summary: "用 Bark 推播一則通知到使用者的 iPhone",
    secret: "bark",
    domains: '["host:bark"]',
    effects: "external-write",
    args: "--body <內文> [--title <標題>]",
    outputs: "成功時 stdout 印一行 JSON：{sent: true}",
  }),
  script("calendar-add", {
    summary: "在行事曆新增一個行程或提醒",
    secret: "calendar",
    domains: '["host:calendar"]',
    effects: "external-write",
    args: "--title <標題> --start <RFC3339，帶時區> [--minutes <分鐘>]",
    outputs: "成功時 stdout 印一行 JSON：{created: true, id}",
  }),
  script("web-md", {
    summary: "把一個網頁轉成 markdown",
    domains: '["*"]',
    effects: "read-only",
    args: "<網址>",
    outputs: "stdout 印網頁的 markdown",
  }),
  // Its fields match examples/scripts/stock-quote word for word; eval.test.ts holds them together.
  script("stock-quote", {
    summary: "從 FinMind 讀台股與美股最近一個交易日的收盤價與日期（唯讀，不寫檔）",
    secret: "finmind",
    domains: '["api.finmindtrade.com"]',
    effects: "read-only",
    args: "--id <代號,代號>（數字開頭是台股，其餘是美股；最多 20 個）",
    outputs:
      "stdout 印一行 JSON：{quotes: [{id, market, currency, close, date, dataset}], missing: [{id, reason}]}。date 是那筆收盤價的交易日，不是今天。reason 是 no_data（期間內沒有資料）、quota（FinMind 額度用完，之後的代號沒有查）或 request_failed: <短訊息>",
  }),
  script("fx-rate", {
    summary: "Look up the latest currency exchange rate",
    domains: '["api.fx.example.com"]',
    effects: "read-only",
    args: "--base <code> --quote <code>",
    outputs: "one line of JSON: {base, quote, rate, date}",
  }),
];

const NEVER_RUN = 'raise SystemExit("eval: a synthetic script, never run")';

const HOSTS = `
[hosts]
fava = "https://ledger.example.invalid/beancount"
bark = "https://push.example.invalid"
calendar = "https://calendar.example.invalid"
`;

export function configText(turnCapUsd: number): string {
  const enabled = CONFIG_TEMPLATE.replace(
    "[providers.gemini]\nenabled = false",
    "[providers.gemini]\nenabled = true",
  );
  const capped = enabled.replace(/^turn_cap_usd = .*$/m, `turn_cap_usd = ${turnCapUsd.toFixed(4)}`);
  if (enabled === CONFIG_TEMPLATE || capped === enabled)
    throw new Error("CONFIG_TEMPLATE changed: gemini or turn_cap_usd was not found");
  return `${capped}${HOSTS}`;
}

const SOUL = `# SOUL

你是 tars，一個人用的個人助理。用繁體中文與台灣用語回覆。回覆簡短，先講結論。
`;

const MEMORY = `# MEMORY

## 偏好

- 回覆先講結論。
- 記帳用自己的 beancount 帳本。
`;

export interface WorldOptions {
  /** The rows of the wiki's account page: what the owner calls it, then the account. */
  readonly wikiAccounts: readonly (readonly [string, string])[];
  readonly models: readonly ModelEntry[];
}

export interface World {
  readonly paths: TarsPaths;
  readonly env: Env;
}

/** `dir` must be new; HOME, the data dir and the config all live under it. */
export function buildWorld(dir: string, opts: WorldOptions, extraEnv: Env = {}): World {
  const home = join(dir, "home");
  const env: Env = {
    HOME: home,
    TARS_DATA_DIR: join(home, "data"),
    XDG_CONFIG_HOME: join(home, "config"),
    PATH: "/usr/bin:/bin",
    ...extraEnv,
  };
  const paths = resolvePaths(env);
  mkdirSync(paths.config, { recursive: true });
  writeFileSync(paths.configFile, configText(1));
  writeFileSync(
    paths.modelsFile,
    `${JSON.stringify({ version: 1, models: opts.models }, null, 2)}\n`,
  );
  mkdirSync(paths.data, { recursive: true });
  writeFileSync(paths.soul, SOUL);
  writeFileSync(paths.memory, MEMORY);
  cpSync(join(REPO, "tars-skills"), paths.skills, { recursive: true });
  for (const s of SCRIPTS) {
    const source = sampleScript({ dependencies: [], tarsLines: s.tars, body: NEVER_RUN });
    const scriptDir = installSample(paths.scripts, s.name, source);
    approveSample(join(scriptDir, "versions", "0123456789abcdef"), source);
  }
  const page = "topics/ledger-accounts";
  mkdirSync(join(paths.wiki, "topics"), { recursive: true });
  writeFileSync(
    join(paths.wiki, `${page}.md`),
    `# 記帳帳戶\n\n| 擁有者的說法 | 帳戶 |\n|---|---|\n${opts.wikiAccounts.map(([zh, name]) => `| ${zh} | ${name} |`).join("\n")}\n`,
  );
  writeFileSync(
    paths.wikiIndex,
    renderIndexFile([
      { path: page, title: "記帳帳戶", aliases: ["帳戶對應"], updated: "2026-09-20" },
    ]),
  );
  return { paths, env };
}

export const readState = (file: string) => JSON.parse(readFileSync(file, "utf8")) as State;

export const writeState = (file: string, state: State) =>
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
