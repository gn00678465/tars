import {
  approvalProblem,
  CHART_LABEL_CHARS,
  CHART_NAME_CHARS,
  CHART_POINTS,
  CHART_SERIES,
  CHART_TITLE_CHARS,
  CHART_TYPES,
  CHART_UNIT_CHARS,
  CHART_VALUE_ABS,
  CHART_VALUE_MIN,
} from "@tars/protocol";
import {
  DASHBOARD_EVENT_CHARS,
  DASHBOARD_EVENT_KINDS,
  DASHBOARD_EVENTS,
  DASHBOARD_KINDS,
  DASHBOARD_MARKETS,
  DASHBOARD_NAME_CHARS,
  DASHBOARD_NEWS,
  DASHBOARD_NEWS_TITLE_CHARS,
  DASHBOARD_NOTE_CHARS,
  DASHBOARD_POINTS,
  DASHBOARD_RELATIONS,
  DASHBOARD_SOURCE_CHARS,
  DASHBOARD_STOCKS,
  DASHBOARD_SYMBOL_CHARS,
  DASHBOARD_TITLE_CHARS,
} from "@tars/protocol/dashboard";
import { mkdir } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import {
  EXIT_TIMEOUT,
  processStartTime,
  spawnAndWait,
  type SandboxResult,
} from "../../core/spawn.ts";
import {
  DATA_DIR_VAR,
  IDEMPOTENCY_KEY_VAR,
  IN_SESSION_VAR,
  LAUNCH_DIR_VAR,
  type Env,
  type TarsPaths,
} from "../../core/paths.ts";
import { loadApprovedScript } from "../script/approved.ts";
import { actionText } from "../script/cards.ts";
import { registeredNames, resolveRegistered, type HostRegistry } from "../script/hosts.ts";
import {
  CATEGORIES,
  okTerm,
  parseDay,
  parseLimit,
  parsePagePath,
  SEARCH,
  SOURCE_ARG,
  type Category,
} from "../wiki/page.ts";
import { domainText, OUTPUT_LIMIT, SLUG } from "../script/metadata.ts";
import {
  OUT_ROOT_ONLY_VAR,
  realpathOfExistingAncestorPlusRest,
  refuseLinkedWorkspace,
  within,
} from "../script/out-dir.ts";
import { cutUtf8 } from "./bytes.ts";
import type { ToolOutcome } from "./tools.ts";
import type { ScriptApprovalFields, ToolSpec } from "./types.ts";

/** The approval card's fields that come from the script; the approval adds its id and expiry. */
export type ScriptFields = Omit<ScriptApprovalFields, "approvalId" | "expiresAt">;

export type Classified =
  | { readonly kind: "allow"; readonly canonicalArgv: string[]; readonly timeoutMs: number }
  | {
      readonly kind: "approve";
      readonly canonicalArgv: string[];
      readonly timeoutMs: number;
      readonly fields: ScriptFields;
    }
  | { readonly kind: "refuse"; readonly reason: string };

export interface ClassifyContext {
  readonly paths: TarsPaths;
  /** config.toml's [hosts], read with the rest of it at the start of the turn. */
  readonly hosts: HostRegistry;
  approveCommand(name: string): string;
}

export const REFUSAL_TEXT = "tars chat 不執行這個指令，沒有任何動作發生。";

const READ_TIMEOUT_MS = 30_000;
const RUN_DEFAULT_S = 120;
const RUN_MAX_S = 300;
const RUN_EXTRA_MS = 30_000;

const refuse = (reason: string): Classified => ({ kind: "refuse", reason });
const allow = (canonicalArgv: string[]): Classified => ({
  kind: "allow",
  canonicalArgv,
  timeoutMs: READ_TIMEOUT_MS,
});

/** One token stream, eaten from the front; only `--name value` options as two elements. */
class Tokens {
  private i = 0;
  constructor(private readonly items: readonly string[]) {}
  get done() {
    return this.i >= this.items.length;
  }
  next(): string | undefined {
    return this.items[this.i++];
  }
  rest(): string[] {
    const r = this.items.slice(this.i);
    this.i = this.items.length;
    return r;
  }
}

export interface Subcommand {
  /** argv 開頭的字，例如 "script search"；cost 只有一個字。 */
  readonly head: string;
  /** 給模型看的用法，一行。 */
  readonly usage: string;
  classify(rest: readonly string[], ctx: ClassifyContext): Classified | Promise<Classified>;
}

/** The allowlist: classify looks a call up here, and the tars tool's description lists it. */
export const SUBCOMMANDS: readonly Subcommand[] = [
  {
    head: "script search",
    usage: "script search <字>… [--json]",
    classify: (rest) => search(rest),
  },
  {
    head: "script list",
    usage: "script list [--json]",
    classify: (rest) => jsonOnly(["script", "list"], rest),
  },
  {
    head: "script show",
    usage: "script show <名稱> [--json]",
    classify: (rest) => show(rest),
  },
  {
    head: "script run",
    usage: `script run <名稱> [--timeout <秒，1 到 ${RUN_MAX_S}，預設 ${RUN_DEFAULT_S}>] [--out out/<子目錄>] [-- <參數>…]`,
    classify: (rest, ctx) => run(rest, ctx),
  },
  {
    head: "secret list",
    usage: "secret list [--json]",
    classify: (rest) => jsonOnly(["secret", "list"], rest),
  },
  { head: "cost", usage: "cost [--json]", classify: (rest) => jsonOnly(["cost"], rest) },
  {
    head: "models list",
    usage: "models list [--json]",
    classify: (rest) => jsonOnly(["models", "list"], rest),
  },
  {
    head: "wiki search",
    usage:
      "wiki search <查詢> [--also <詞>]… [--since <日期>] [--until <日期>] [--limit <n>] [--json]",
    classify: (rest) => wikiSearch(rest),
  },
  {
    head: "wiki list",
    usage: "wiki list [<分類>] [--json]",
    classify: (rest) => wikiOne(rest, "list", (v) => CATEGORIES.includes(v as Category), true),
  },
  {
    head: "wiki show",
    usage: "wiki show <分類>/<名稱> [--json]",
    classify: (rest) => wikiOne(rest, "show", (v) => parsePagePath(v) === v),
  },
  {
    head: "wiki source",
    usage: "wiki source <對話>/<回合> [--json]",
    classify: (rest) => wikiOne(rest, "source", (v) => SOURCE_ARG.test(v)),
  },
  {
    head: "wiki status",
    usage: "wiki status",
    classify: (rest) =>
      rest.length === 0 ? allow(["wiki", "status"]) : refuse("wiki status 不接受參數"),
  },
];

/** Made once from the allowlist, so the description and classify cannot drift apart. */
const TARS_DESCRIPTION = [
  '執行白名單內的一個 tars 子指令。argv 是 tars 之後的參數，例如 ["script", "search", "天氣"]。可用的子指令：',
  ...SUBCOMMANDS.map((s) => `- ${s.usage}`),
  "選項只接受「--名稱 值」兩個元素的寫法。白名單以外的子指令一律被擋下。",
].join("\n");

const paging = {
  offset: { type: "integer", minimum: 1, description: "第幾行開始，從 1 起；預設 1" },
  limit: { type: "integer", minimum: 1, maximum: 2000, description: "最多幾行；預設 400" },
};

export const TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: "skill_load",
    description: "讀一個 skill 的 SKILL.md。name 是 skills 索引裡的名稱。內容長時分頁。",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, ...paging },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "file_read",
    description:
      "讀 skills 目錄、playbooks 目錄、workspace/out、wiki 目錄底下的一個文字檔。path 是絕對路徑，或相對於 skills 目錄；wiki 的頁面寫 wiki/<分類>/<名稱>.md。內容長時分頁。例如 tars-mode/playbooks/<名稱>.md。",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, ...paging },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "ui_show",
    description:
      "在遠端網頁顯示一張 A2UI 表單。components 是元件的扁平清單，dataModel 是初始值。寫法照 tars-mode/reference/ledger-form.md。只在遠端網頁能用，這次能不能用看最後一個 <tars-status>。",
    inputSchema: {
      type: "object",
      properties: {
        components: { type: "array", items: { type: "object" } },
        dataModel: { type: "object" },
      },
      required: ["components", "dataModel"],
      additionalProperties: false,
    },
  },
  {
    name: "tars",
    description: TARS_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: { argv: { type: "array", items: { type: "string" } } },
      required: ["argv"],
      additionalProperties: false,
    },
  },
  // Frozen with the rest of layer 0 (M5-D15): any change to its bytes is a layer-0 change.
  {
    name: "ask_owner",
    description:
      "在遠端網頁的輸入框上方顯示一張提問卡，問擁有者 1 到 3 題，每題 2 到 4 個選項，可複選、可自填、可略過；擁有者回答後才回傳結果。只在缺少擁有者的偏好或決定、而且無法從對話與資料判斷時使用，不要用它代替動作核准。只在遠端網頁能用，這次能不能用看最後一個 <tars-status>。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "一行說明在問什麼，例如：確認行程偏好" },
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          items: {
            type: "object",
            properties: {
              question: { type: "string" },
              multiple: { type: "boolean", description: "可複選；預設 false" },
              options: {
                type: "array",
                minItems: 2,
                maxItems: 4,
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string" },
                    description: { type: "string" },
                    recommended: { type: "boolean" },
                  },
                  required: ["label"],
                  additionalProperties: false,
                },
              },
            },
            required: ["question", "options"],
            additionalProperties: false,
          },
        },
      },
      required: ["title", "questions"],
      additionalProperties: false,
    },
  },
  {
    name: "chart_show",
    description:
      "在遠端網頁的對話裡畫一張折線圖（line，看走勢）或長條圖（bar，比較各期的量），只顯示、不能互動。數字只能取自這個對話裡工具結果出現過的值，原樣填入，不估算、不補值，缺的填 null；單位寫原始數字的單位（例如元），網頁會自己換成萬或億。只在遠端網頁能用，這次能不能用看最後一個 <tars-status>。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", maxLength: CHART_TITLE_CHARS },
        type: { type: "string", enum: CHART_TYPES },
        labels: {
          type: "array",
          minItems: 1,
          maxItems: CHART_POINTS,
          items: { type: "string", maxLength: CHART_LABEL_CHARS },
          description: "X 軸的標籤，例如日期 12-07",
        },
        series: {
          type: "array",
          minItems: 1,
          maxItems: CHART_SERIES,
          items: {
            type: "object",
            properties: {
              name: { type: "string", maxLength: CHART_NAME_CHARS },
              values: {
                type: "array",
                items: { type: ["number", "null"] },
                description: `和 labels 一一對應，個數相同。不是 0 的值，絕對值在 ${CHART_VALUE_MIN} 到 ${CHART_VALUE_ABS} 之間`,
              },
            },
            required: ["name", "values"],
            additionalProperties: false,
          },
        },
        unit: { type: "string", maxLength: CHART_UNIT_CHARS },
      },
      required: ["title", "type", "labels", "series"],
      additionalProperties: false,
    },
  },
  {
    name: "dashboard_show",
    description:
      "在遠端網頁的對話裡畫一份股票儀表板：頂端摘要、每檔一張卡片（價格、單日與近 1 月漲跌、走勢圖、新聞、事件），擁有者可在網頁上篩選、排序、展開詳情。只給資料，不給圖表規格：價格、漲跌與走勢由網頁從日期與收盤價算出。每檔的收盤價用 prices 引用這個對話裡一次 tars script run、file_read 或 mcp_call 的結果，寫成 { from: 那次工具呼叫的 id, id: 結果裡的代號 }，tars 從那次結果的完整原文取日期與收盤價（有除權息就一併加進 events），不受結果給你時的截斷或分頁影響（file_read 取整份檔案），你不必抄數字。被引用的結果要是一份 JSON：頂層 stocks 陣列，每項有 id、dates（YYYY-MM-DD，由舊到新）、closes（和 dates 一一對應），可以有 name、events、last_date，就是 finmind-market 的 query --dataset price 印出的格式。只有幾個數字、沒有這種結果時，才改給 dates 與 closes，原樣照抄工具結果，不估算、不補值；prices 與 dates、closes 擇一。新聞的 url 只能用這個對話工具結果裡原樣出現過的 https 網址。終端不能畫，會回同樣資料的文字表格，照它回覆。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", maxLength: DASHBOARD_TITLE_CHARS },
        stocks: {
          type: "array",
          minItems: 1,
          maxItems: DASHBOARD_STOCKS,
          items: {
            type: "object",
            properties: {
              symbol: {
                type: "string",
                maxLength: DASHBOARD_SYMBOL_CHARS,
                description: "例如 2330、AAPL",
              },
              name: { type: "string", maxLength: DASHBOARD_NAME_CHARS },
              market: { type: "string", enum: DASHBOARD_MARKETS },
              kind: { type: "string", enum: DASHBOARD_KINDS },
              relation: {
                type: "string",
                enum: DASHBOARD_RELATIONS,
                description: "held：帳本裡持有；watched：關注",
              },
              prices: {
                type: "object",
                properties: {
                  from: {
                    type: "string",
                    description:
                      "取得收盤價的那次 tars script run、file_read 或 mcp_call 的工具呼叫 id",
                  },
                  id: {
                    type: "string",
                    maxLength: DASHBOARD_SYMBOL_CHARS,
                    description: "那次結果 stocks 裡這檔的 id",
                  },
                },
                required: ["from", "id"],
                additionalProperties: false,
                description: "從工具結果取日期與收盤價；給了就不給 dates、closes",
              },
              dates: {
                type: "array",
                minItems: 1,
                maxItems: DASHBOARD_POINTS,
                items: { type: "string", description: "YYYY-MM-DD" },
                description:
                  "沒有 prices 時才給：交易日，由舊到新；近 1 月漲跌要涵蓋一個月前的那天",
              },
              closes: {
                type: "array",
                minItems: 1,
                maxItems: DASHBOARD_POINTS,
                items: { type: "number" },
                description: "沒有 prices 時才給：和 dates 一一對應的收盤價",
              },
              range52w: {
                type: "object",
                properties: { low: { type: "number" }, high: { type: "number" } },
                required: ["low", "high"],
                additionalProperties: false,
                description: "工具結果有 52 週高低時才填",
              },
              holding: {
                type: "object",
                properties: {
                  shares: { type: "number" },
                  avgCost: { type: "number" },
                  note: { type: "string", maxLength: DASHBOARD_NOTE_CHARS },
                },
                required: ["shares"],
                additionalProperties: false,
                description: "帳本裡的持股數與平均成本",
              },
              news: {
                type: "array",
                maxItems: DASHBOARD_NEWS,
                items: {
                  type: "object",
                  properties: {
                    title: { type: "string", maxLength: DASHBOARD_NEWS_TITLE_CHARS },
                    url: { type: "string" },
                    source: { type: "string", maxLength: DASHBOARD_SOURCE_CHARS },
                    date: { type: "string", description: "YYYY-MM-DD" },
                  },
                  required: ["title", "url", "source", "date"],
                  additionalProperties: false,
                },
              },
              events: {
                type: "array",
                maxItems: DASHBOARD_EVENTS,
                items: {
                  type: "object",
                  properties: {
                    kind: { type: "string", enum: DASHBOARD_EVENT_KINDS },
                    date: { type: "string", description: "YYYY-MM-DD" },
                    label: { type: "string", maxLength: DASHBOARD_EVENT_CHARS },
                  },
                  required: ["kind", "date", "label"],
                  additionalProperties: false,
                },
              },
            },
            required: ["symbol", "name", "market", "kind", "relation", "news", "events"],
            additionalProperties: false,
          },
        },
      },
      required: ["title", "stocks"],
      additionalProperties: false,
    },
  },
];

/**
 * Parses argv into a known shape and rebuilds a canonical argv from it; the card, the hash and
 * the child all use that, never the model's own strings, so this parser and commander in the
 * child cannot read one argv two ways. Anything not in the table is refused, including CLI
 * options added later.
 */
export async function classify(argv: unknown, ctx: ClassifyContext): Promise<Classified> {
  if (!Array.isArray(argv) || argv.length === 0) return refuse("argv 是空的");
  if (!argv.every((a): a is string => typeof a === "string" && !a.includes("\0")))
    return refuse("argv 只能是不含 NUL 的字串");
  for (const sub of SUBCOMMANDS) {
    const head = sub.head.split(" ");
    if (head.every((w, i) => argv[i] === w)) return sub.classify(argv.slice(head.length), ctx);
  }
  return refuse(`${argv.slice(0, 2).join(" ")} 不在白名單上`);
}

function jsonOnly(head: string[], rest: readonly string[]): Classified {
  if (rest.length === 0) return allow(head);
  if (rest.length === 1 && rest[0] === "--json") return allow([...head, "--json"]);
  return refuse(`${head.join(" ")} 只接受 --json`);
}

function search(rest: readonly string[]): Classified {
  const words: string[] = [];
  let json = false;
  for (const t of rest) {
    if (t === "--json" && !json) json = true;
    else if (t.startsWith("-")) return refuse(`script search 不接受 ${t}`);
    else words.push(t);
  }
  if (words.length === 0) return refuse("script search 至少要一個字");
  return allow(["script", "search", ...words, ...(json ? ["--json"] : [])]);
}

function show(rest: readonly string[]): Classified {
  let name: string | undefined;
  let json = false;
  for (const t of rest) {
    if (t === "--json" && !json) json = true;
    else if (t.startsWith("-") || name !== undefined) return refuse(`script show 不接受 ${t}`);
    else name = t;
  }
  if (name === undefined || !SLUG.test(name)) return refuse("script show 要一個腳本名稱");
  return allow(["script", "show", name, ...(json ? ["--json"] : [])]);
}

/** One positional argument that `ok` accepts (none when `optional`), and --json. */
function wikiOne(
  rest: readonly string[],
  name: string,
  ok: (value: string) => boolean,
  optional = false,
): Classified {
  let arg: string | undefined;
  let json = false;
  for (const t of rest) {
    if (t === "--json" && !json) json = true;
    else if (t.startsWith("-") || arg !== undefined || !ok(t))
      return refuse(`wiki ${name} 不接受 ${t}`);
    else arg = t;
  }
  if (arg === undefined && !optional) return refuse(`wiki ${name} 少了參數`);
  return allow(["wiki", name, ...(arg === undefined ? [] : [arg]), ...(json ? ["--json"] : [])]);
}

/**
 * The query goes after "--" in the canonical argv: it is any text, maybe starting with "-",
 * and there the child's commander cannot read it as an option.
 */
function wikiSearch(rest: readonly string[]): Classified {
  const tokens = new Tokens(rest);
  let query: string | undefined;
  const also: string[] = [];
  const once: Record<"--since" | "--until" | "--limit", string | undefined> = {
    "--since": undefined,
    "--until": undefined,
    "--limit": undefined,
  };
  let json = false;
  while (!tokens.done) {
    const t = tokens.next() as string;
    if (t === "--") {
      const r = tokens.rest();
      if (r.length !== 1 || query !== undefined) return refuse("-- 之後只能有一個查詢");
      query = r[0];
    } else if (t === "--json" && !json) json = true;
    else if (t === "--also") {
      const v = tokens.next();
      if (v === undefined || v.startsWith("-") || !okTerm(v) || also.length >= SEARCH.also)
        return refuse(
          `--also 最多 ${SEARCH.also} 個，每個 1 到 ${SEARCH.termChars} 字，不以 - 開頭`,
        );
      also.push(v);
    } else if (t in once && once[t as keyof typeof once] === undefined) {
      const v = tokens.next();
      const valid =
        v !== undefined &&
        (t === "--limit" ? parseLimit(v) !== undefined : parseDay(v) !== undefined);
      if (!valid) return refuse(`${t} 的值不對`);
      once[t as keyof typeof once] = v;
    } else if (!t.startsWith("-") && query === undefined) query = t;
    else return refuse(`wiki search 不接受 ${t}`);
  }
  if (query === undefined || !okTerm(query))
    return refuse(`wiki search 要一個 1 到 ${SEARCH.termChars} 字的查詢`);
  const since = once["--since"];
  const until = once["--until"];
  if (since !== undefined && until !== undefined && since > until)
    return refuse("--since 不能晚於 --until");
  return allow([
    "wiki",
    "search",
    ...also.flatMap((a) => ["--also", a]),
    ...Object.entries(once).flatMap(([k, v]) => (v === undefined ? [] : [k, v])),
    ...(json ? ["--json"] : []),
    "--",
    query,
  ]);
}

async function run(rest: readonly string[], ctx: ClassifyContext): Promise<Classified> {
  const tokens = new Tokens(rest);
  let name: string | undefined;
  let timeoutText: string | undefined;
  let out: string | undefined;
  while (!tokens.done) {
    const t = tokens.next() as string;
    if (t === "--") break;
    if (t === "--timeout" && timeoutText === undefined) timeoutText = tokens.next();
    else if (t === "--out" && out === undefined) out = tokens.next();
    else if (!t.startsWith("-") && name === undefined) name = t;
    else return refuse(`script run 不接受 ${t}`);
    if ((t === "--timeout" && timeoutText === undefined) || (t === "--out" && out === undefined))
      return refuse(`${t} 後面要有值`);
  }
  const args = tokens.rest();
  if (name === undefined || !SLUG.test(name)) return refuse("script run 要一個腳本名稱");
  let script;
  try {
    script = await loadApprovedScript(ctx.paths.scripts, name, ctx.approveCommand);
  } catch (err) {
    return refuse((err as Error).message);
  }
  const timeout = timeoutText === undefined ? RUN_DEFAULT_S : Number(timeoutText);
  if (
    timeoutText !== undefined &&
    (!/^\d+$/.test(timeoutText) || timeout < 1 || timeout > RUN_MAX_S)
  )
    return refuse(`--timeout 要 1 到 ${RUN_MAX_S} 的整數秒`);
  const realOut = out === undefined ? undefined : await checkOut(out, ctx.paths);
  if (realOut === null)
    return refuse(`--out ${out} 必須是 workspace/out 底下的子目錄，而且不在點開頭的目錄裡`);
  const canonicalArgv = [
    "script",
    "run",
    name,
    "--expect-version",
    script.version,
    "--timeout",
    String(timeout),
    ...(realOut === undefined ? [] : ["--out", realOut]),
    "--",
    ...args,
  ];
  const timeoutMs = timeout * 1000 + RUN_EXTRA_MS;
  const { meta } = script;
  let registered: Readonly<Record<string, string>> = {};
  if (registeredNames(meta).length > 0) {
    try {
      registered = resolveRegistered(meta, ctx.hosts).shown;
    } catch (err) {
      return refuse((err as Error).message);
    }
  }
  const dangerous = dangerousCall(meta.dangerous, args);
  const only = meta.domains.length === 1 ? meta.domains[0] : undefined;
  // A wildcard domain is anyone's subdomain, so it is as open as any host (r64).
  const free =
    meta.effects === "read-only" &&
    only?.kind === "host" &&
    !only.host.startsWith("*.") &&
    realOut === undefined;
  if (free && !dangerous) return { kind: "allow", canonicalArgv, timeoutMs };
  const doing = actionText(meta.cards, args);
  const fields = {
    action: "run_script",
    script: script.name,
    version: script.version,
    summary: meta.summary,
    ...(doing === undefined ? {} : { actionText: doing }),
    effects: meta.effects,
    // The card shows where a host: name points now, path included, so moving a service is never
    // approved blind; the same argv to another host or path is another action for Auto (actionHash).
    domains: meta.domains.map((d) =>
      d.kind === "registered" ? (registered[d.name] as string) : domainText(d),
    ),
    secret: meta.secret ?? null,
    argv: canonicalArgv,
    ...(dangerous ? { dangerous: true as const } : {}),
  } as const;
  // The same rule from tars chat: the card is one shape whichever device decides it.
  const problem = approvalProblem(fields);
  if (problem !== undefined)
    return refuse(`核准卡的 ${problem} 超出網頁的上限，沒有建立核准。請減少參數或縮短內容`);
  return { kind: "approve", canonicalArgv, timeoutMs, fields };
}

/**
 * The subcommand is argv's first word after --. A script with dangerous subcommands and no word
 * to compare, or one that starts with -, counts as dangerous: it cannot be told apart (M5-D8).
 */
export function dangerousCall(listed: readonly string[], args: readonly string[]): boolean {
  if (listed.length === 0) return false;
  const sub = args[0];
  return sub === undefined || sub.startsWith("-") || listed.includes(sub);
}

/**
 * The real path for --out, or null. Resolved here, not in the child, so a symlink to
 * workspace/.evidence (which the child's prepareOutDir would accept) is caught first.
 */
async function checkOut(out: string, paths: TarsPaths): Promise<string | null> {
  try {
    await refuseLinkedWorkspace(paths.data);
  } catch {
    return null;
  }
  const real = await realpathOfExistingAncestorPlusRest(resolve(paths.workspace, out));
  const root = await realpathOfExistingAncestorPlusRest(paths.outRoot);
  if (!within(real, root) || real === root) return null;
  return relative(root, real)
    .split(sep)
    .some((s) => s.startsWith("."))
    ? null
    : real;
}

/** The variables a child gets, and nothing else: no API key is ever in the environment. */
const PASSED_THROUGH = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_BIN_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
] as const;

export function childEnv(env: Env, paths: TarsPaths, key?: string): Record<string, string> {
  const passed = Object.fromEntries(
    PASSED_THROUGH.flatMap((k) => (env[k] === undefined ? [] : [[k, env[k] as string]])),
  );
  return {
    ...passed,
    [DATA_DIR_VAR]: paths.data,
    [LAUNCH_DIR_VAR]: paths.outRoot,
    [IN_SESSION_VAR]: "1",
    // checkOut resolved --out once here; the child resolves it again when it creates the
    // directory, and must hold the same rule then, or a swapped symlink reaches .evidence.
    [OUT_ROOT_ONLY_VAR]: "1",
    ...(key === undefined ? {} : { [IDEMPOTENCY_KEY_VAR]: key }),
  };
}

export interface RunSelfContext {
  readonly selfCommand: readonly string[];
  readonly paths: TarsPaths;
  readonly env: Env;
  readonly signal: AbortSignal;
  /** A script run's TARS_IDEMPOTENCY_KEY (idempotency.ts). */
  readonly key?: string;
  /** The child's pid and start time, recorded so reconcile can find a group left behind. */
  readonly onSpawn: (pid: number, start: string | null) => void;
}

/** The script runner in the child gives the sandbox 2 s; 5 s here leaves it time to finish. */
const GRACE_MS = 5000;

export async function runSelf(
  canonicalArgv: readonly string[],
  timeoutMs: number,
  ctx: RunSelfContext,
): Promise<SandboxResult> {
  await mkdir(ctx.paths.workspace, { recursive: true });
  return spawnAndWait(
    [...ctx.selfCommand, ...canonicalArgv],
    ctx.paths.workspace,
    childEnv(ctx.env, ctx.paths, ctx.key),
    timeoutMs,
    {
      signal: ctx.signal,
      graceMs: GRACE_MS,
      group: true,
      handleSignals: false,
      onSpawn: (pid) => ctx.onSpawn(pid, processStartTime(pid) ?? null),
    },
  );
}

/**
 * M5 G4: an external-write run tars stopped, on its timeout (124) or by a signal (128+n), may
 * have done its write before it stopped; the model hears that it is unknown, and a later run of
 * the same action reuses the key (idempotency.ts). Anything else that stops so wrote nothing
 * outside and stays failed. A script's own codes are 0 to 123. Exit 1 stays failed, a network
 * error included: it cannot be told from any other.
 */
function unknownEnd(exit: number): string | undefined {
  if (exit === EXIT_TIMEOUT) return "逾時";
  if (exit > 128 && exit <= 128 + 64) return `被訊號 ${exit - 128} 結束`;
  return undefined;
}

export function toolText(result: SandboxResult, writesOutside: boolean): ToolOutcome {
  const why = writesOutside ? unknownEnd(result.exit) : undefined;
  const head =
    why === undefined
      ? ""
      : `結果不明：執行${why}，動作可能已在服務端完成。重做前先用讀取的子指令確認，或問擁有者；同一個動作再執行時會用同一個去重鍵。\n`;
  const text = `${head}exit ${result.exit}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`;
  const clipped = cutUtf8(text, OUTPUT_LIMIT);
  const captured = result.truncated || clipped.length < text.length;
  return {
    status: why !== undefined ? "interrupted" : result.exit === 0 ? "done" : "failed",
    text: clipped,
    truncated: captured,
    exit: result.exit,
    ...(captured ? { captured: true as const } : {}),
  };
}
