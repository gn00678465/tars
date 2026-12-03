// The scenes of ui_spec.md 7, one state each, as the fake local end (fake.ts) answers them and
// the steps run.ts takes before its screenshot. Made-up data only: no real account or host.
import type {
  WireApproval,
  WireCatalogEntry,
  WireContext,
  WireConv,
  WireItem,
  WireModel,
  WireStatus,
} from "@tars/protocol";
import { skillInvocationText } from "@tars/protocol";
import form from "../../src/components/ledger-form.sample.json" with { type: "json" };
import { LIST, PAGE, SEARCH, STATUS as WIKI } from "../../src/wiki/fixtures.ts";

/** The page's clock in every scene: 2026-11-23 12:00 in Taipei. */
export const NOW = 1_795_406_400_000;
export const EPOCH = "epoch-visual";
const HOUR = 3_600_000;

/** A server message without its envelope: fake.ts adds v, id and re. */
export interface Push {
  readonly kind: string;
  readonly conv?: string;
  readonly p: unknown;
}

/** What run.ts does before the screenshot: a Playwright selector to click, or text to type. */
export type Step =
  | { readonly click: string }
  | { readonly fill: string; readonly text: string }
  | { readonly wait: number }
  /** Scrolls the thread to its top: where a page that drew late leaves it differs by version. */
  | { readonly top: true };

export interface Scene {
  readonly name: string;
  readonly relay: { readonly online: boolean; readonly localSince?: number };
  /** Sent after hello, unasked. */
  readonly pushes?: readonly Push[];
  readonly answers: Readonly<
    Record<
      string,
      readonly Push[] | ((m: { conv?: string; p: { path?: string; before?: number } }) => Push[])
    >
  >;
  readonly steps?: readonly Step[];
  /** At phone width, in place of steps. */
  readonly phone?: readonly Step[];
  /**
   * Another scene whose data the page draws, by its number: a scene that only adds steps to it.
   * The page reads that data from its own tree's scenes.ts, so a base without this scene draws
   * it too; this scene's own relay and answers go unused.
   */
  readonly data?: number;
  /** Only for scroll.ts (M4-P3a): run.ts and zoom.ts leave it out, as a base has no such scene. */
  readonly measure?: true;
  /**
   * Once `conv` opens, fake.ts sends its reply as the local end does, a delta every 50–100 ms,
   * `chunks` of them, then the finished item.
   */
  readonly stream?: { readonly conv: string; readonly turn: string; readonly chunks: number };
}

const conv = (id: string, title: string, model: string, ago: number): WireConv => ({
  id,
  title,
  provider: model.startsWith("gpt") ? "openai" : model.includes("/") ? "openrouter" : "anthropic",
  model,
  updatedAt: NOW - ago,
  effort: "medium",
});

const CONVS: WireConv[] = [
  conv("c-backup", "整理 NAS 備份腳本", "claude-sonnet-5-5", 0.2 * HOUR),
  conv("c-ledger", "記一筆晚餐", "gpt-6", 3 * HOUR),
  conv("c-fts", "SQLite FTS5 的中文斷詞", "qwen/qwen-4", 30 * HOUR),
  conv("c-old", "上個月的帳單", "claude-old", 80 * HOUR),
];

const MODELS: WireModel[] = [
  {
    provider: "anthropic",
    id: "claude-sonnet-5-5",
    label: "Claude Sonnet 5.5",
    window: 200_000,
    isDefault: true,
    effortLevels: ["low", "medium", "high", "max"],
    defaultEffort: "medium",
  },
  {
    provider: "openai",
    id: "gpt-6",
    label: "GPT-6",
    window: 400_000,
    isDefault: false,
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
  },
  {
    provider: "openrouter",
    id: "qwen/qwen-4",
    label: "Qwen 4",
    window: 128_000,
    isDefault: false,
    effortLevels: [],
  },
];

const CATALOG: WireCatalogEntry[] = [
  ...MODELS.map((m): WireCatalogEntry => ({
    provider: m.provider,
    id: m.id,
    label: m.label,
    status: "active",
    price: { input: 3, output: 15, cacheRead: 0.3 },
    priceSource: "manual",
    pricedAt: "2026-11-01",
  })),
  { provider: "openai", id: "gpt-6-mini", label: "GPT-6 mini", status: "candidate" },
  { provider: "anthropic", id: "claude-old", label: "Claude Old", status: "retired" },
];

const provider = (name: string, spentUsd: number, quotaUsd: number, stopped = false) => ({
  name,
  spentUsd,
  quotaUsd,
  warnUsd: quotaUsd * 0.8,
  stopUsd: quotaUsd,
  stopped,
  period: name === "openrouter" ? ("cumulative" as const) : ("month" as const),
});

const STATUS: WireStatus = {
  now: NOW,
  providers: [
    provider("anthropic", 3.2, 50),
    provider("openai", 1.05, 30),
    provider("openrouter", 2.4, 10),
  ],
  pricesWarn: false,
  pendingApprovals: 0,
  turnRunning: false,
  notify: "ok",
  skills: [
    { name: "fava-ledger", description: "讀寫 Beancount 帳本", localOnly: false },
    { name: "tars-wiki", description: "查個人知識庫", localOnly: false },
    { name: "screen-capture", description: "擷取本機螢幕", localOnly: true },
  ],
  archive: true,
};

const CONTEXT: WireContext = {
  contextUsed: 52_000,
  contextLimit: 200_000,
  cacheHitPct: 82,
  warnRatio: 0.7,
  compactRatio: 0.8,
  stopRatio: 0.95,
  autoCompact: true,
};

const at = (seq: number, turn: string) => ({ seq, turn });
const BACKUP: WireItem[] = [
  { ...at(1, "t1"), kind: "user", text: "幫我看今晚的 NAS 備份會不會跑", truncated: false },
  {
    ...at(2, "t1"),
    kind: "assistant",
    text: "我先用 `--dry-run` 看一次備份腳本會做什麼。",
    truncated: false,
    state: "complete",
  },
  {
    ...at(3, "t1"),
    kind: "tool_call",
    callId: "call-1",
    name: "tars",
    input: JSON.stringify({ argv: ["script", "run", "nas-backup", "--dry-run"] }),
    truncated: false,
  },
  {
    ...at(4, "t1"),
    kind: "tool_result",
    callId: "call-1",
    status: "done",
    exit: 0,
    text: "sending incremental file list\nphotos/2026-11/\ndocs/ledger.beancount\n\nsent 1,204 bytes  received 88 bytes",
    truncated: false,
    durationMs: 2_400,
  },
  {
    ...at(5, "t1"),
    kind: "assistant",
    text: "預覽正常：今晚 03:00 會同步 **2 個目錄**，保留 30 天。要我正式跑一次嗎？",
    truncated: false,
    state: "complete",
  },
  {
    ...at(6, "t1"),
    kind: "usage",
    inputTokens: 12_400,
    outputTokens: 860,
    costUsd: 0.05,
    costSource: "manual",
    cacheReadTokens: 9_000,
    effort: "medium",
  },
];

const ERRORS: WireItem[] = [
  { ...at(1, "t1"), kind: "user", text: "幫我整理這個月的帳單", truncated: false },
  { ...at(2, "t1"), kind: "error", code: "provider_unavailable", data: { provider: "anthropic" } },
  { ...at(3, "t2"), kind: "user", text: "再試一次", truncated: false },
  {
    ...at(4, "t2"),
    kind: "error",
    code: "quota_exceeded",
    data: { provider: "anthropic", spent: 50, quota: 50 },
  },
  { ...at(5, "t3"), kind: "user", text: "換個做法", truncated: false },
  { ...at(6, "t3"), kind: "error", code: "context_too_long" },
];

const COMPACTED: WireItem[] = [
  { ...at(1, "t1"), kind: "user", text: "FTS5 能不能處理中文？", truncated: false },
  {
    ...at(2, "t1"),
    kind: "assistant",
    text: "內建的 unicode61 斷詞器不會切中文，要用 trigram 或自訂斷詞器。",
    truncated: false,
    state: "complete",
  },
  {
    ...at(3, "t2"),
    kind: "compaction",
    text: "1. 擁有者在找 SQLite FTS5 的中文搜尋做法。\n2. 已比較 unicode61 與 trigram。",
    truncated: false,
    at: NOW - 2 * HOUR,
    trigger: "manual",
    beforeTokens: 96_000,
    keptTokens: 8_000,
    count: 14,
    costUsd: 0.02,
    firstKeptSeq: 4,
  },
  { ...at(4, "t2"), kind: "user", text: "trigram 的索引會多大？", truncated: false },
  {
    ...at(5, "t2"),
    kind: "assistant",
    text: "大約是原文的 3 到 4 倍。",
    truncated: false,
    state: "complete",
  },
];

type ScriptApproval = Extract<WireApproval, { action: "run_script" }>;

export const approval = (conv: string, callId?: string): ScriptApproval => ({
  approvalId: `ap-${conv}`,
  conv,
  hash: "a".repeat(64),
  action: "run_script",
  script: "nas-backup",
  version: "3",
  summary: "把 NAS 同步到外接硬碟，刪除 30 天前的快照",
  effects: "external-write",
  domains: ["nas.example.com", "*"],
  secret: "nas-backup-key",
  argv: ["--target", "/mnt/backup", "--keep", "30"],
  expiresAt: NOW + 4 * 60_000,
  ...(callId === undefined ? {} : { callId }),
});

/** The ledger form (A2UI) as the model shows it: the repo's sample, made-up accounts. */
const FORM: WireItem[] = [
  { ...at(1, "t1"), kind: "user", text: "記一筆晚餐 190", truncated: false },
  {
    ...at(2, "t1"),
    kind: "tool_call",
    callId: "call-form",
    name: "ui_show",
    input: JSON.stringify(form),
    truncated: false,
  },
  {
    ...at(3, "t1"),
    kind: "tool_result",
    callId: "call-form",
    status: "done",
    text: "已顯示表單。",
    truncated: false,
  },
];

/**
 * M4-P3b: a tool step per result the local end ends one with, a long output, and one still
 * running in the turn under way (its line says 執行腳本).
 */
const RESULTS = [
  "done",
  "failed",
  "denied",
  "expired",
  "cancelled",
  "skipped",
  "refused",
  "interrupted",
] as const;
const TOOLS: WireItem[] = [
  { ...at(1, "t1"), kind: "user", text: "把每種結果都跑一次", truncated: false },
  ...RESULTS.flatMap((status, i): WireItem[] => [
    {
      ...at(2 + i * 2, "t1"),
      kind: "tool_call",
      callId: `call-r${i}`,
      name: "tars",
      input: JSON.stringify({ argv: ["script", "run", `demo-${status}`] }),
      truncated: false,
    },
    {
      ...at(3 + i * 2, "t1"),
      kind: "tool_result",
      callId: `call-r${i}`,
      status,
      ...(status === "refused" ? { refusal: "changed" } : {}),
      ...(status === "done" || status === "failed" ? { exit: status === "done" ? 0 : 2 } : {}),
      text: status === "failed" ? "error: <target> 不存在\n**沒有寫入**" : "",
      truncated: false,
      ...(status === "done" || status === "failed" ? { durationMs: 1_250 + i * 100 } : {}),
    },
  ]),
  {
    ...at(20, "t1"),
    kind: "tool_call",
    callId: "call-long",
    name: "tars",
    input: JSON.stringify({ argv: ["script", "run", "nas-log", "--tail", "40"] }),
    truncated: false,
  },
  {
    ...at(21, "t1"),
    kind: "tool_result",
    callId: "call-long",
    status: "done",
    exit: 0,
    text: Array.from(
      { length: 40 },
      (_, i) =>
        `2026-11-23 03:${String(i).padStart(2, "0")} rsync photos/2026-11/IMG_${1000 + i}.heic`,
    ).join("\n"),
    truncated: false,
    durationMs: 3_100,
  },
  {
    ...at(22, "turn-9"),
    kind: "tool_call",
    callId: "call-now",
    name: "tars",
    input: JSON.stringify({ argv: ["script", "run", "nas-backup"] }),
    truncated: false,
  },
];

/** M5 story 3: the backup run again in the same conversation, on the page's Auto mode. */
export const AUTO_BASIS = "01a1fd71-be41-71e7-809a-4bb1e56800aa";
const AUTO: WireItem[] = [
  ...BACKUP,
  { ...at(7, "t2"), kind: "user", text: "再預覽一次，確認沒變", truncated: false },
  {
    ...at(8, "t2"),
    kind: "tool_call",
    callId: "call-2",
    name: "tars",
    input: JSON.stringify({ argv: ["script", "run", "nas-backup", "--dry-run"] }),
    truncated: false,
  },
  {
    ...at(9, "t2"),
    kind: "tool_result",
    callId: "call-2",
    status: "done",
    exit: 0,
    text: "sending incremental file list\n\nsent 1,204 bytes  received 88 bytes",
    truncated: false,
    durationMs: 2_100,
    autoBasis: AUTO_BASIS,
  },
  {
    ...at(10, "t2"),
    kind: "assistant",
    text: "和剛才一樣，沒有變動。",
    truncated: false,
    state: "complete",
  },
];

/** M5: a read-only subcommand on the owner's list in config.toml, run by Auto with no card. */
export const LISTED_BASIS = "allowlist:fava-ledger query";
const LISTED: WireItem[] = [
  { ...at(1, "t1"), kind: "user", text: "我的台新帳戶還剩多少？", truncated: false },
  {
    ...at(2, "t1"),
    kind: "tool_call",
    callId: "call-1",
    name: "tars",
    input: JSON.stringify({
      argv: ["script", "run", "fava-ledger", "--", "query", "--bql", "SELECT sum(position)"],
    }),
    truncated: false,
  },
  {
    ...at(3, "t1"),
    kind: "tool_result",
    callId: "call-1",
    status: "done",
    exit: 0,
    text: '{"rows":[["12,340 TWD"]]}',
    truncated: false,
    durationMs: 1_300,
    autoBasis: LISTED_BASIS,
  },
  {
    ...at(4, "t1"),
    kind: "assistant",
    text: "台新帳戶目前餘額 12,340 TWD。",
    truncated: false,
    state: "complete",
  },
];

/** M5: a call whose script words its card ([tool.tars.cards]), with argv's values; the owner's
 * add line leaves the accounts to 細節. */
export const ACTION_TEXT = "記帳：「午餐」 「128」 元；另有旗標：--source、--target";
const ADD_ARGV = [
  "script",
  "run",
  "fava-ledger",
  "--",
  "add",
  "--narration",
  "午餐",
  "--amount",
  "128",
  "--source",
  "Assets:TW:Cash",
  "--target",
  "Expenses:Food:Lunch",
];
const ADD: WireItem[] = [
  { ...at(1, "t1"), kind: "user", text: "記一筆午餐 128 元，現金付", truncated: false },
  {
    ...at(2, "t1"),
    kind: "tool_call",
    callId: "call-1",
    name: "tars",
    input: JSON.stringify({ argv: ADD_ARGV }),
    truncated: false,
  },
];
/**
 * A narration written as the template's words, then the real amount given twice and another
 * flag: each value stays in its 「」, the repeat and the extra flag are named after the line.
 */
const FAKE_ARGV = [
  "add",
  "--narration",
  "午餐 128 元（Assets:TW:Cash → Expenses:Food:Lunch）／",
  "--amount",
  "128",
  "--source",
  "Assets:TW:Bank",
  "--target",
  "Expenses:Other",
  "--date",
  "2020-01-01",
  "--amount",
  "99999",
];
const fakeApproval = (approval: ScriptApproval): ScriptApproval => ({
  ...approval,
  approvalId: "ap-c-fake",
  conv: "c-fake",
  actionText:
    "記帳：「午餐 128 元（Assets:TW:Cash → Expenses:Food…」 「128」、「99999」 元；重複旗標：--amount；另有 3 個旗標，見細節",
  argv: [...approval.argv.slice(0, 8), ...FAKE_ARGV],
});
const addApproval: ScriptApproval = {
  ...approval("c-add", "call-1"),
  script: "fava-ledger",
  version: "7",
  summary: "在 beancount fava 新增待核准交易、用 BQL 查詢、讀某一天的花費",
  actionText: ACTION_TEXT,
  domains: ["fava.example.com"],
  secret: "ledger",
  argv: [...ADD_ARGV.slice(0, 3), "--expect-version", "7", "--timeout", "30", ...ADD_ARGV.slice(3)],
};
/** A skill's message: the model gets the instruction, the page shows what the owner typed. */
const SKILL: WireItem[] = [
  {
    ...at(1, "t1"),
    kind: "user",
    text: skillInvocationText("beancount-ledger", "前一次認購永豐金控的成本是多少啊"),
    truncated: false,
  },
  {
    ...at(2, "t1"),
    kind: "assistant",
    text: "上一次認購永豐金控是 2026-10-15，成本 23,400 TWD。",
    truncated: false,
    state: "complete",
  },
];

const items: Record<string, WireItem[]> = {
  "c-skill": SKILL,
  "c-auto": AUTO,
  "c-listed": LISTED,
  "c-add": ADD,
  "c-fake": ADD.map((i) =>
    i.kind === "tool_call"
      ? { ...i, input: JSON.stringify({ argv: [...ADD_ARGV.slice(0, 4), ...FAKE_ARGV] }) }
      : i,
  ),
  "c-tools": TOOLS,
  "c-form": FORM,
  "c-backup": BACKUP,
  "c-ledger": ERRORS,
  "c-fts": COMPACTED,
  "c-old": BACKUP.slice(0, 2),
};

type Answers = Scene["answers"];
const answers = (o: {
  convs?: WireConv[];
  status?: WireStatus;
  context?: WireContext;
  models?: WireModel[];
  /** A turn under way in this conversation, as its snapshot says (a page opened mid-turn). */
  running?: { readonly conv: string; readonly phase: string };
}): Answers => ({
  "conv.list": [{ kind: "conv.list.result", p: { convs: o.convs ?? CONVS } }],
  "status.get": [{ kind: "status", p: o.status ?? STATUS }],
  "models.get": [
    {
      kind: "models.result",
      p: {
        models: o.models ?? MODELS,
        updatedAt: "2026-11-22",
        catalog: CATALOG,
        catalogTotal: CATALOG.length,
      },
    },
  ],
  "conv.open": (m) => [
    {
      kind: "conv.snapshot",
      conv: m.conv,
      p: {
        epoch: EPOCH,
        items: items[m.conv ?? ""] ?? [],
        more: false,
        ...(o.running?.conv === m.conv
          ? { running: { turn: "turn-9", text: "", truncated: false, phase: o.running?.phase } }
          : {}),
      },
    },
    { kind: "conv.context", conv: m.conv, p: o.context ?? CONTEXT },
  ],
  "turn.submit": [{ kind: "ack", p: {} }],
  "wiki.status": [{ kind: "wiki.status.result", p: WIKI }],
  "wiki.list": [{ kind: "wiki.list.result", p: LIST }],
  "wiki.page": [{ kind: "wiki.page.result", p: PAGE }],
  "wiki.search": [{ kind: "wiki.search.result", p: SEARCH }],
});

const online = { online: true, localSince: NOW - 5 * HOUR };
/** The conversation list's entry, on a phone behind the drawer. */
const openConv = (title: string): Step[] => [{ click: `.conv-list >> text=${title}` }];
const drawer: Step = { click: '[aria-label="展開對話列表"]' };

/** The status button: on a desktop the one with the spending, on a phone the labelled one. */
const sheet: Step = {
  click: 'header .sg-btn.desktop-only:visible, [aria-label="開啟系統狀態與花費面板"]:visible',
};
const backup = openConv("整理 NAS 備份腳本");
/** The composer's model-and-effort button, and the approval mode's right of it. */
export const MODEL_BUTTON = ".model-anchor .run-seg";
export const MODE_BUTTON = ".mode-anchor .run-seg";
/** Opens a conversation: on a phone, the drawer first. */
const both = (title: string, ...then: Step[]) => ({
  steps: [...openConv(title), ...then],
  phone: [drawer, ...openConv(title), ...then],
});
const pending = (conv: string, callId?: string): Push => ({
  kind: "approval.request",
  conv,
  p: { approval: approval(conv, callId) },
});
const spent = {
  ...STATUS,
  providers: [
    provider("anthropic", 42.5, 50),
    provider("openai", 30, 30, true),
    provider("openrouter", 2.4, 10),
  ],
};

/** `count` groups from group `first`: a question and a reply of a few paragraphs, seqs 2g+1, 2g+2. */
function talk(first: number, count: number): WireItem[] {
  return Array.from({ length: count }, (_, k): WireItem[] => {
    const g = first + k;
    const turn = `turn-g${g}`;
    return [
      {
        seq: g * 2 + 1,
        turn,
        kind: "user",
        text: `第 ${g} 個問題：這段怎麼排比較好？`,
        truncated: false,
      },
      {
        seq: g * 2 + 2,
        turn,
        kind: "assistant",
        text: Array.from(
          { length: 1 + (g % 3) },
          (_, i) => `第 ${g} 則回覆的第 ${i + 1} 段。先看現在的排程，再決定要不要拆開兩個步驟。`,
        ).join("\n\n"),
        truncated: false,
        state: "complete",
      },
    ];
  }).flat();
}

export const STREAM_TURN = "turn-stream";
/** The question being answered, and a tool call a card can come for (scroll.ts pushes it). */
const STREAM_ASKED: WireItem[] = [
  { seq: 500, turn: STREAM_TURN, kind: "user", text: "幫我把備份腳本整理一下", truncated: false },
  {
    seq: 501,
    turn: STREAM_TURN,
    kind: "tool_call",
    callId: "call-stream",
    name: "run_script",
    input: '{"script":"nas-backup"}',
    truncated: false,
  },
];

export const SCENES: Scene[] = [
  {
    name: "對話進行中，工具卡展開",
    relay: online,
    answers: answers({}),
    ...both("整理 NAS 備份腳本", { click: ".tool-step-summary" }),
  },
  {
    name: "對話列表（手機是抽屜）",
    relay: online,
    answers: answers({}),
    steps: backup,
    phone: [drawer],
  },
  {
    name: "核准卡：等待中，寫外部加任意主機",
    relay: online,
    pushes: [pending("c-backup", "call-1")],
    // A card waits only inside a running turn: the snapshot says so, or the page drops the card
    // as one whose turn ended while it was away (state.ts, conv.snapshot).
    answers: answers({
      status: { ...STATUS, pendingApprovals: 1 },
      running: { conv: "c-backup", phase: "waiting_approval" },
    }),
    ...both("整理 NAS 備份腳本"),
  },
  {
    name: "別的對話的待核准卡",
    relay: online,
    pushes: [pending("c-ledger")],
    answers: answers({ status: { ...STATUS, pendingApprovals: 1 } }),
    ...both("整理 NAS 備份腳本"),
  },
  {
    name: "連線：本機端離線（列表載入不了）",
    relay: { online: false },
    answers: answers({}),
  },
  {
    name: "花費：提醒與停用門檻，面板展開",
    relay: online,
    answers: answers({ status: spent }),
    steps: [...backup, sheet],
    phone: [sheet],
  },
  {
    name: "新對話與模型選單",
    relay: online,
    answers: answers({}),
    steps: [{ click: 'button:has-text("新對話")' }, { click: MODEL_BUTTON }],
    phone: [{ click: MODEL_BUTTON }],
  },
  {
    name: "模型清單：價目過期、候選與下架",
    relay: online,
    answers: answers({
      status: {
        ...STATUS,
        pricesWarn: true,
        prices: [{ provider: "openai", model: "gpt-6", ageDays: 45, state: "stale" }],
        candidates: 1,
        retired: 1,
      },
    }),
    steps: [...backup, sheet],
    phone: [sheet],
  },
  {
    name: "以另一個模型接續的提示",
    relay: online,
    answers: answers({ status: spent }),
    ...both("上個月的帳單"),
  },
  {
    name: "錯誤",
    relay: online,
    answers: answers({}),
    ...both("記一筆晚餐"),
  },
  {
    name: "空狀態",
    relay: online,
    answers: answers({ convs: [] }),
  },
  {
    name: "推理強度選單",
    relay: online,
    answers: answers({}),
    ...both("整理 NAS 備份腳本", { click: MODEL_BUTTON }),
  },
  {
    name: "壓縮：分隔卡與上下文面板",
    relay: online,
    answers: answers({
      context: { ...CONTEXT, contextUsed: 150_000, lastCompactedAt: NOW - 2 * HOUR },
    }),
    steps: [...openConv("SQLite FTS5 的中文斷詞"), { click: '[aria-label="上下文用量與壓縮"]' }],
    phone: [drawer, ...openConv("SQLite FTS5 的中文斷詞")],
  },
  {
    name: "Slash 指令選單",
    relay: online,
    answers: answers({}),
    ...both("整理 NAS 備份腳本", { fill: 'textarea[aria-label="訊息"]', text: "/" }),
  },
  {
    name: "知識庫的一頁",
    relay: online,
    answers: answers({}),
    steps: [{ click: 'button:has-text("個人知識庫")' }, { click: "text=NAS 備份腳本" }],
    // A phone opens on the page already.
    phone: [{ click: 'button:has-text("個人知識庫")' }],
  },
  {
    name: "回合狀態：等待核准（TARS 站著的圖）",
    relay: online,
    pushes: [pending("c-backup", "call-1")],
    answers: answers({
      status: { ...STATUS, pendingApprovals: 1 },
      running: { conv: "c-backup", phase: "waiting_approval" },
    }),
    // The click scrolls the status line into view, and fails when its TARS picture is missing.
    ...both("整理 NAS 備份腳本", { click: ".turn-status .tars-sprite.idle" }),
  },
  {
    // Only this scene lists the conversation, so the other scenes' lists stay as they were.
    name: "記帳表單（A2UI）：帳戶的 Combobox 展開並過濾",
    relay: online,
    answers: answers({ convs: [conv("c-form", "記帳表單", "gpt-6", 0.1 * HOUR), ...CONVS] }),
    // The form is drawn after the thread: since M4-P3a the scroller follows it to the end, which
    // the old one did not. The scene is the combobox, so both start from the top.
    ...both(
      "記帳表單",
      { wait: 500 },
      { top: true },
      { click: 'input[role="combobox"]' },
      { fill: 'input[role="combobox"]', text: "Food" },
      { wait: 300 },
    ),
  },
  // M4-P2: each overlay open, at both widths, on an earlier scene's data. The rest are above:
  // the status sheet (6, 8), the model menu and the phone's model sheet (7), the effort menu and
  // sheet (12), the context sheet on a desktop (13) and the drawer (2).
  {
    name: "上下文面板：從花費面板開啟（手機是底部面板）",
    data: 13,
    relay: online,
    answers: answers({}),
    // The thread's hint has a 開啟壓縮 too.
    ...both("SQLite FTS5 的中文斷詞", sheet, { click: '.sheet-foot button:has-text("開啟壓縮")' }),
  },
  {
    name: "以另一個模型接續：模型面板",
    data: 9,
    relay: online,
    answers: answers({}),
    ...both("上個月的帳單", { click: 'button:has-text("以另一個模型接續")' }),
  },
  {
    name: "知識庫：原始對話出處對證",
    data: 15,
    relay: online,
    answers: answers({}),
    // The page is open already; a press on it in the list draws it again.
    steps: [{ click: 'button:has-text("個人知識庫")' }, { click: ".wiki-cite-pill:visible" }],
    phone: [{ click: 'button:has-text("個人知識庫")' }, { click: ".wiki-cite-pill:visible" }],
  },
  {
    // M4-P3b. Only this scene lists the conversation. The long output is opened in full; the
    // last step still runs, and the turn's line says 執行腳本 (TARS rolls, still under the
    // reduced motion run.ts asks for).
    name: "工具列：每種結果、執行中、長輸出展開",
    relay: online,
    answers: answers({
      convs: [conv("c-tools", "工具結果", "claude-sonnet-5-5", 0.1 * HOUR), ...CONVS],
      running: { conv: "c-tools", phase: "running_script" },
    }),
    ...both(
      "工具結果",
      { click: '.tool-step:has-text("nas-log") .tool-step-summary' },
      { click: '.tool-step:has-text("nas-log") button:has-text("展開其餘")' },
    ),
  },
  {
    name: "工具列：失敗的一列展開（純文字輸出）",
    data: 21,
    relay: online,
    answers: answers({}),
    ...both(
      "工具結果",
      { click: '.tool-step:has-text("demo-failed") .tool-step-summary' },
      { top: true },
    ),
  },
  // M4-P3a, for tools/visual/scroll.ts only: a long conversation whose reply streams in, with
  // older groups to load; and one of 200 groups, for how long it takes to draw.
  {
    name: "串流：長對話中的回覆（量測用）",
    measure: true,
    relay: online,
    stream: { conv: "c-stream", turn: STREAM_TURN, chunks: 400 },
    answers: {
      ...answers({
        convs: [conv("c-stream", "串流量測", "claude-sonnet-5-5", 0), ...CONVS],
        running: { conv: "c-stream", phase: "replying" },
      }),
      "conv.open": (m) => [
        {
          kind: "conv.snapshot",
          conv: m.conv,
          p:
            m.p.before === undefined
              ? {
                  epoch: EPOCH,
                  // Cut inside group 40, as the local end cuts by count: its reply without its
                  // message, which the older page brings.
                  items: [...talk(40, 24).slice(1), ...STREAM_ASKED],
                  more: true,
                  running: { turn: STREAM_TURN, text: "", truncated: false, phase: "replying" },
                }
              : { epoch: EPOCH, items: [...talk(20, 20), ...talk(40, 1).slice(0, 1)], more: false },
        },
      ],
    },
    ...both("串流量測"),
  },
  ...(["邊界", "中間"] as const).map((cut): Scene => ({
    // A compacted conversation: groups 40–54 are what the model no longer sees, so the first row
    // is the line saying so. The page is cut at group 40's start, or inside it.
    name: `壓縮過：載入更早，切在群組${cut}（量測用）`,
    measure: true,
    relay: online,
    answers: {
      ...answers({
        convs: [conv(`c-compact-${cut}`, `壓縮量測${cut}`, "claude-sonnet-5-5", 0), ...CONVS],
      }),
      "conv.open": (m) => [
        {
          kind: "conv.snapshot",
          conv: m.conv,
          p:
            m.p.before === undefined
              ? {
                  epoch: EPOCH,
                  items: [
                    ...talk(40, 20).slice(cut === "邊界" ? 0 : 1),
                    {
                      seq: 121,
                      turn: "turn-compact",
                      kind: "compaction",
                      text: "1. 擁有者在整理備份腳本。\n2. 已決定拆成兩個步驟。",
                      truncated: false,
                      at: NOW - HOUR,
                      trigger: "manual",
                      beforeTokens: 96_000,
                      keptTokens: 8_000,
                      count: 30,
                      costUsd: 0.02,
                      firstKeptSeq: 111,
                    },
                    ...talk(61, 3),
                  ],
                  more: true,
                }
              : {
                  epoch: EPOCH,
                  items: [...talk(20, 20), ...(cut === "邊界" ? [] : talk(40, 1).slice(0, 1))],
                  more: false,
                },
        },
      ],
    },
    ...both(`壓縮量測${cut}`),
  })),
  {
    name: "長對話：200 組（量測用）",
    measure: true,
    relay: online,
    answers: {
      ...answers({ convs: [conv("c-big", "兩百組", "claude-sonnet-5-5", 0), ...CONVS] }),
      "conv.open": (m) => [
        // A snapshot holds 50 items (SNAPSHOT_ITEMS): the last 25 groups, then the rest as items.
        {
          kind: "conv.snapshot",
          conv: m.conv,
          p: { epoch: EPOCH, items: talk(175, 25), more: false },
        },
        ...talk(0, 175).map((item) => ({ kind: "item", conv: m.conv, p: { item } })),
      ],
    },
    ...both("兩百組"),
  },
  // M5 story 3: the page's approval mode, as status says it. New scenes go last: a number keeps
  // its scene, so run.ts compares each with the base's of the same number and name.
  {
    name: "核准模式 Manual：選單",
    relay: online,
    answers: answers({ status: { ...STATUS, approvalMode: "manual" } }),
    ...both("整理 NAS 備份腳本", { click: MODE_BUTTON }),
  },
  {
    name: "核准模式 Auto：輸入列",
    relay: online,
    answers: answers({ status: { ...STATUS, approvalMode: "auto" } }),
    ...both("整理 NAS 備份腳本"),
  },
  {
    name: "核准模式 Auto：選單",
    relay: online,
    answers: answers({ status: { ...STATUS, approvalMode: "auto" } }),
    ...both("整理 NAS 備份腳本", { click: MODE_BUTTON }),
  },
  {
    name: "核准模式 Auto：自動核准的工具卡",
    relay: online,
    answers: answers({
      convs: [conv("c-auto", "NAS 備份正式跑", "claude-sonnet-5-5", 0.1 * HOUR), ...CONVS],
      status: { ...STATUS, approvalMode: "auto" },
    }),
    ...both("NAS 備份正式跑"),
  },
  {
    name: "使用 skill 的訊息：只顯示使用者原話",
    relay: online,
    answers: answers({
      convs: [
        conv(
          "c-skill",
          "/beancount-ledger 前一次認購永豐金控的成本",
          "claude-sonnet-5-5",
          0.1 * HOUR,
        ),
        ...CONVS,
      ],
    }),
    ...both("/beancount-ledger 前一次認購永豐金控的成本"),
  },
  {
    name: "核准模式 Auto：唯讀子指令自動核准的工具卡",
    relay: online,
    answers: answers({
      convs: [conv("c-listed", "帳本餘額", "claude-sonnet-5-5", 0.1 * HOUR), ...CONVS],
      status: { ...STATUS, approvalMode: "auto" },
    }),
    ...both("帳本餘額"),
  },
  {
    name: "核准卡：本次動作（腳本句型＋這次的參數）",
    relay: online,
    pushes: [{ kind: "approval.request", conv: "c-add", p: { approval: addApproval } }],
    answers: answers({
      convs: [conv("c-add", "記帳午餐", "claude-sonnet-5-5", 0.1 * HOUR), ...CONVS],
      status: { ...STATUS, pendingApprovals: 1 },
      running: { conv: "c-add", phase: "waiting_approval" },
    }),
    ...both("記帳午餐"),
  },
  {
    name: "核准卡：本次動作，備註寫成假動作的壞案例",
    relay: online,
    pushes: [
      { kind: "approval.request", conv: "c-fake", p: { approval: fakeApproval(addApproval) } },
    ],
    answers: answers({
      convs: [conv("c-fake", "記帳（壞案例）", "claude-sonnet-5-5", 0.1 * HOUR), ...CONVS],
      status: { ...STATUS, pendingApprovals: 1 },
      running: { conv: "c-fake", phase: "waiting_approval" },
    }),
    ...both("記帳（壞案例）"),
  },
];
