// The 20 screens of the M5 design (brief D14 14.2), one scene each and named after its screen in
// the design baseline: what the fake local end (fake.ts) answers, the steps m5.ts takes before its
// screenshot, and the words the screen must show. Made-up data only: no real account, host or
// person; addresses are example.com's.
import type {
  Phase,
  WireApproval,
  WireCatalogEntry,
  WireContext,
  WireConv,
  WireItem,
  WireMcpServer,
  WireMcpTool,
  WireModel,
  WirePlugin,
  WireQuestion,
  WireStatus,
} from "@tars/protocol";
import flows from "../../src/components/institutional-chart.sample.json" with { type: "json" };
import form from "../../src/components/ledger-form.sample.json" with { type: "json" };
import { splitParts } from "@tars/protocol";
import { readViewInput, resolveView } from "@tars/protocol/ui-view";
import stocks from "../../src/components/stock-dashboard.sample.json" with { type: "json" };
import {
  institutionalDays,
  institutionalRows,
  ledgerResult,
  type StockPick,
  stockScreen,
} from "../../src/components/view/screens.sample.ts";
import { LIST, PAGE, SEARCH, STATUS as WIKI } from "../../src/wiki/fixtures.ts";

/** The page's clock in every scene: 2026-11-23 12:00 in Taipei. */
export const NOW = 1_795_406_400_000;
export const EPOCH = "epoch-visual";
const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

/** A server message without its envelope: fake.ts adds v, id and re. */
export interface Push {
  readonly kind: string;
  readonly conv?: string;
  readonly p: unknown;
}

/** What a tool does before its screenshot. Selectors are Playwright's. */
export type Step =
  | { readonly click: string }
  | { readonly fill: string; readonly text: string }
  | { readonly wait: number }
  /** Scrolls the thread to its top. */
  | { readonly top: true }
  | { readonly press: string }
  /** Scrolls the element into view: the end of a card that scrolls. */
  | { readonly reveal: string }
  /** A message from the local end after the page is drawn. */
  | { readonly push: Push };

/** What the screen must show once the steps are taken (m5.ts checks each). */
export type Expect =
  /** Words in the page's visible text (whitespace aside). */
  | string
  /** A pattern the page's visible text matches. */
  | { readonly re: string }
  /** A visible element with this aria-label. */
  | { readonly label: string }
  /** A visible element the Playwright selector finds. */
  | { readonly visible: string }
  /** The focused element's text or aria-label holds these words. */
  | { readonly focused: string }
  /** Words the page's visible text must not have. */
  | { readonly absent: string }
  /** No visible element with this aria-label. */
  | { readonly noLabel: string };

export interface Scene {
  readonly name: string;
  readonly relay: { readonly online: boolean; readonly localSince?: number };
  /** Sent after hello, unasked. */
  readonly pushes?: readonly Push[];
  readonly answers: Readonly<
    Record<
      string,
      | readonly Push[]
      | ((m: { conv?: string; p: { path?: string; before?: number; server?: string } }) => Push[])
    >
  >;
  readonly steps?: readonly Step[];
  /** At phone width, in place of steps. The M5 scenes have one width each and leave it out. */
  readonly phone?: readonly Step[];
  readonly expect?: readonly Expect[];
  /** Another scene whose data the page draws, by its number (older tools). */
  readonly data?: number;
  /** Only for scroll.ts's measurements: no M5 scene has it. */
  readonly measure?: true;
  /** Once `conv` opens, fake.ts streams a reply (scroll.ts): no M5 scene has it. */
  readonly stream?: { readonly conv: string; readonly turn: string; readonly chunks: number };
}

/** The screens' names, in the design baseline's order: m5.ts checks SCENES against it. */
export const M5_NAMES = [
  "mobile-01-done",
  "mobile-02-working",
  "mobile-03-approval",
  "mobile-04-details",
  "mobile-04b-details-end",
  "mobile-05-decided",
  "mobile-06-slash",
  "mobile-07-mode",
  "mobile-07b-full",
  "mobile-08-model",
  "mobile-09-context",
  "mobile-10-sidebar",
  "mobile-11-voice",
  "mobile-12-states",
  "mobile-13-question",
  "mobile-14-mcp-settings",
  "desktop-01-approval",
  "desktop-02-working",
  "desktop-03-mcp-settings",
  "desktop-03b-mcp-add",
] as const;

// The page's controls as the M5 design draws them. A guess until the components land: m5.ts says
// which step failed, and these are the one place to fix.
/** The phone's ☰, which opens the side panel. */
export const DRAWER = '[aria-label="展開對話列表"]';
/** A conversation in the side panel's list. */
export const convIn = (title: string) => `[aria-label="對話列表"] >> text=${title}`;
/** The composer's model-and-effort button, and the approval mode's left of it. */
export const MODEL_BUTTON = "button.pill.model";
export const MODE_BUTTON = "button.pill.mode";
/** The composer's context ring. */
export const CONTEXT_BUTTON = '[aria-label^="Context 已用"]';
export const MIC_BUTTON = '[aria-label="語音輸入"]';
export const COMPOSER = "textarea";
export const SETTINGS_ENTRY = 'nav[aria-label="主要導覽"] button:has(> span:text-is("設定"))';
export const MCP_ROW = 'main.set-page .set-row:has(.set-name:text-is("mcp"))';

/** The conversation csp.ts fills the ledger form (A2UI) in, and the scene that lists it. */
export const FORM_SCENE = "mobile-10-sidebar";
export const FORM_CONV = "家用記帳表單";

// Kept for the tools before M5 (mode.ts): the bases a tool step's autoBasis names.
export const AUTO_BASIS = "01a1fd71-be41-71e7-809a-4bb1e56800aa";
export const LISTED_BASIS = "allowlist:fava-ledger query";
export const STREAM_TURN = "turn-stream";

/** 64 hex digits that start with `head`. */
const hex = (head: string) => (head + "9d3a6c1e5f0b7284".repeat(4)).slice(0, 64);

const conv = (id: string, title: string, ago: number, model = "claude-sonnet-5-5"): WireConv => ({
  id,
  title,
  provider: model.startsWith("gpt") ? "openai" : model.includes("/") ? "openrouter" : "anthropic",
  model,
  updatedAt: NOW - ago,
  effort: "medium",
});

const TITLES = {
  camp: "秋季露營裝備清單",
  club: "讀書會十二月選書",
  roast: "咖啡烘焙紀錄整理",
  cal: "家人行事曆同步",
  garden: "陽台菜園澆水排程",
};

const CONVS: WireConv[] = [
  conv("c-club", TITLES.club, 2 * MIN),
  conv("c-camp", TITLES.camp, 4 * MIN),
  conv("c-roast", TITLES.roast, 40 * MIN),
  conv("c-garden", TITLES.garden, 2 * HOUR),
  conv("c-cal", TITLES.cal, 3 * HOUR),
  conv("c-mcp", "Remote MCP 連線測試", 20 * HOUR, "gpt-6"),
  conv("c-photo", "照片備份方案比較", 30 * HOUR),
  conv("c-laptop", "筆電開發環境盤點", 50 * HOUR, "qwen/qwen-4"),
  conv("c-paper", "分散式共識論文筆記", 70 * HOUR),
  conv("c-bike", "單車通勤路線評估", 90 * HOUR),
];

const MODELS: WireModel[] = [
  {
    provider: "anthropic",
    id: "claude-sonnet-5-5",
    label: "Sonnet 5.5",
    window: 200_000,
    isDefault: true,
    effortLevels: ["low", "medium", "high", "xhigh"],
    defaultEffort: "medium",
  },
  {
    provider: "anthropic",
    id: "claude-opus-5-5",
    label: "Opus 5.5",
    window: 200_000,
    isDefault: false,
    effortLevels: ["low", "medium", "high", "xhigh"],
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
  {
    provider: "openai",
    id: "gpt-6",
    label: "GPT-6",
    window: 400_000,
    isDefault: false,
    unusable: "budget_stopped",
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
  },
];

const CATALOG: WireCatalogEntry[] = MODELS.map((m) => ({
  provider: m.provider,
  id: m.id,
  label: m.label,
  status: "active",
  price: { input: 3, output: 15, cacheRead: 0.3 },
  priceSource: "manual",
  pricedAt: "2026-11-01",
}));

const provider = (name: string, spentUsd: number, quotaUsd: number, stopped = false) => ({
  name,
  spentUsd,
  quotaUsd,
  warnUsd: quotaUsd * 0.8,
  stopUsd: quotaUsd,
  stopped,
  period: "month" as const,
});

const STATUS: WireStatus = {
  now: NOW,
  providers: [
    provider("anthropic", 3.18, 10),
    provider("openai", 1.2, 5),
    provider("openrouter", 0.74, 5),
  ],
  pricesWarn: false,
  pendingApprovals: 0,
  turnRunning: false,
  notify: "ok",
  skills: [
    { name: "coffee-log", description: "記錄烘豆曲線與杯測分數", localOnly: false },
    { name: "family-calendar", description: "讀寫家人共用的行事曆", localOnly: false },
    { name: "web-md", description: "把網頁轉成 Markdown 再讀", localOnly: false },
    { name: "screen-capture", description: "擷取本機螢幕", localOnly: true },
  ],
  archive: true,
  approvalMode: "manual",
  timeZone: "Asia/Taipei",
  access: true,
  voice: { ready: true },
};

/** OpenAI at its stop line: the model menu's provider that reached it. */
const STOPPED: Partial<WireStatus> = {
  providers: [
    provider("anthropic", 3.18, 10),
    provider("openai", 5, 5, true),
    provider("openrouter", 0.74, 5),
  ],
};

const CONTEXT: WireContext = {
  contextUsed: 68_000,
  contextLimit: 200_000,
  cacheHitPct: 76,
  warnRatio: 0.7,
  compactRatio: 0.8,
  autoCompact: true,
};

// ---- Items ----

const user = (seq: number, turn: string, at: number, text: string): WireItem => ({
  seq,
  turn,
  at,
  kind: "user",
  text,
  truncated: false,
});
const reply = (seq: number, turn: string, at: number, text: string): WireItem => ({
  seq,
  turn,
  at,
  kind: "assistant",
  text,
  truncated: false,
  state: "complete",
  entry: seq * 2,
});
const call = (seq: number, turn: string, at: number, callId: string, name: string, input: object) =>
  ({
    seq,
    turn,
    at,
    kind: "tool_call",
    callId,
    name,
    input: JSON.stringify(input),
    truncated: false,
  }) satisfies WireItem;
const result = (
  seq: number,
  turn: string,
  at: number,
  callId: string,
  status: string,
  text: string,
  more: Partial<Extract<WireItem, { kind: "tool_result" }>> = {},
): WireItem => ({
  seq,
  turn,
  at,
  kind: "tool_result",
  callId,
  status,
  text,
  truncated: false,
  ...(status === "done" ? { durationMs: 1_800 } : {}),
  ...more,
});
const usage = (
  seq: number,
  turn: string,
  at: number,
  inputTokens: number,
  outputTokens: number,
  costUsd: number,
): WireItem => ({
  seq,
  turn,
  at,
  kind: "usage",
  inputTokens,
  outputTokens,
  costUsd,
  costSource: "provider",
  effort: "medium",
});
const search = (query: string) => ({ server: "web-search", tool: "search", arguments: { query } });

interface TurnTime {
  readonly turn: string;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly state: string;
}
const done = (turn: string, startedAt: number, seconds: number): TurnTime => ({
  turn,
  startedAt,
  endedAt: startedAt + seconds * SEC,
  state: "completed",
});

/** A conversation as its snapshot, and what comes after it while the page watches. */
interface Talk {
  readonly items: readonly WireItem[];
  readonly turns: readonly TurnTime[];
  readonly running?: { readonly turn: string; readonly phase?: Phase };
  /** Older items, for 載入更早的訊息. */
  readonly older?: readonly WireItem[];
  /** Sent after the snapshot: the running turn's phases and items. */
  readonly after?: readonly Push[];
  readonly full?: true;
}

/** mobile-01, mobile-10: a finished turn with a long message, a table and a code block. */
const R0 = NOW - 18 * MIN;
const ROAST: Talk = {
  older: [
    user(91, "r-0", R0 - 2 * HOUR, "上週那批肯亞豆的一爆時間是幾分幾秒？"),
    reply(92, "r-0", R0 - 2 * HOUR + 20 * SEC, "紀錄寫的是 8 分 42 秒，下豆在 10 分 15 秒。"),
  ],
  turns: [done("r-1", R0, 42)],
  items: [
    user(
      101,
      "r-1",
      R0,
      "幫我把這個月十二批烘豆紀錄整理成一張對照表：每批的生豆產區、入豆溫、一爆時間、發展時間比和下豆溫都要列出來，再對照我寫在工作區的杯測筆記，挑出風味分數最高的三批，說明它們的烘焙曲線有什麼共同點，最後輸出成可以直接貼進筆記庫的 Markdown 摘要。",
    ),
    call(102, "r-1", R0 + 2 * SEC, "call-r1", "mcp_call", search("淺焙 發展時間比 建議值")),
    result(103, "r-1", R0 + 5 * SEC, "call-r1", "done", "3 筆結果：https://coffee.example.com/dtr"),
    call(104, "r-1", R0 + 6 * SEC, "call-r2", "mcp_call", search("一爆後 降火 曲線")),
    result(105, "r-1", R0 + 9 * SEC, "call-r2", "done", "2 筆結果：https://roast.example.com/rate"),
    call(106, "r-1", R0 + 10 * SEC, "call-r3", "file_read", { path: "notes/roast-2026-11.md" }),
    result(107, "r-1", R0 + 11 * SEC, "call-r3", "done", "# 十一月烘豆紀錄\n…"),
    call(108, "r-1", R0 + 12 * SEC, "call-r4", "file_read", { path: "notes/cupping-week1.md" }),
    result(109, "r-1", R0 + 13 * SEC, "call-r4", "done", "# 杯測第一週\n…"),
    call(110, "r-1", R0 + 14 * SEC, "call-r5", "file_read", { path: "notes/cupping-week2.md" }),
    result(111, "r-1", R0 + 15 * SEC, "call-r5", "done", "# 杯測第二週\n…"),
    reply(
      112,
      "r-1",
      R0 + 41 * SEC,
      [
        "已比對 12 批紀錄，風味分數最高的三批如下：",
        "",
        "| 批次 | 產區 | 發展時間比 | 杯測分數 |",
        "|---|---|---|---|",
        "| R-07 | 衣索比亞 古吉 | 18% | 86.5 |",
        "| R-03 | 肯亞 涅里 | 20% | 85.0 |",
        "| R-11 | 哥倫比亞 薇拉 | 21% | 84.5 |",
        "",
        "```markdown",
        "## 十一月烘豆摘要",
        "- 最佳三批：R-07、R-03、R-11",
        "```",
      ].join("\n"),
    ),
    usage(113, "r-1", R0 + 42 * SEC, 3_200, 410, 0.004),
  ],
};

/** The camping conversation, finished: the scenes of its menus and sheets. */
const M0 = NOW - 6 * MIN;
const CAMP_DONE: Talk = {
  turns: [done("m-1", M0, 31)],
  items: [
    user(201, "m-1", M0, "把三天兩夜的露營行程整理成 Markdown 草稿"),
    call(202, "m-1", M0 + 3 * SEC, "call-m1", "file_read", { path: "notes/camp-gear.md" }),
    result(203, "m-1", M0 + 4 * SEC, "call-m1", "done", "# 露營裝備\n…"),
    reply(
      204,
      "m-1",
      M0 + 30 * SEC,
      "## 三天兩夜草稿\n\n1. 第一天：午後進營地、搭帳，晚上炊煮。\n2. 第二天：步道健行，傍晚收雨棚。\n3. 第三天：早餐後拔營，中午前離場。",
    ),
    usage(205, "m-1", M0 + 31 * SEC, 2_900, 380, 0.003),
  ],
};

/** mobile-02: a turn under way, after a thought, with a step still running. */
const W0 = NOW - 12 * SEC;
const CAMP_WORKING: Talk = {
  turns: [{ turn: "w-1", startedAt: W0, state: "started" }],
  running: { turn: "w-1" },
  items: [user(301, "w-1", W0, "查下週六武陵農場的天氣與營位，再看我那天有沒有別的行程")],
  after: [
    { kind: "turn.phase", conv: "c-camp", p: { turn: "w-1", phase: "thinking" } },
    ...[
      call(302, "w-1", W0 + 3 * SEC, "call-w1", "skill_load", { name: "web-md" }),
      result(303, "w-1", W0 + 4 * SEC, "call-w1", "done", "已載入 web-md"),
      call(304, "w-1", W0 + 5 * SEC, "call-w2", "mcp_call", search("武陵農場 週六 天氣 營位")),
      result(305, "w-1", W0 + 8 * SEC, "call-w2", "done", "4 筆結果：https://weather.example.com"),
      call(306, "w-1", W0 + 9 * SEC, "call-w3", "mcp_call", {
        server: "family-calendar",
        tool: "list_events",
        arguments: { from: "2026-11-28", to: "2026-11-29" },
      }),
    ].map((item) => ({ kind: "item", conv: "c-camp", p: { item } })),
    { kind: "turn.phase", conv: "c-camp", p: { turn: "w-1", phase: "running_script" } },
  ],
};

/** desktop-02: the same conversation further along, three steps done and a search running. */
const D0 = NOW - 37 * SEC;
const CAMP_SEARCHING: Talk = {
  turns: [{ turn: "w-2", startedAt: D0, state: "started" }],
  running: { turn: "w-2", phase: "running_script" },
  items: [
    user(301, "w-2", D0, "幫我看下週六武陵農場的營位和天氣，順便整理要帶的雨具"),
    call(302, "w-2", D0 + 2 * SEC, "call-d1", "skill_load", { name: "web-md" }),
    result(303, "w-2", D0 + 3 * SEC, "call-d1", "done", "已載入 web-md"),
    call(304, "w-2", D0 + 4 * SEC, "call-d2", "file_read", { path: "notes/camp-gear.md" }),
    result(305, "w-2", D0 + 5 * SEC, "call-d2", "done", "# 露營裝備\n…"),
    call(306, "w-2", D0 + 6 * SEC, "call-d3", "mcp_call", search("武陵農場 營位 週六")),
    result(307, "w-2", D0 + 12 * SEC, "call-d3", "done", "3 筆結果：https://camp.example.com"),
    call(308, "w-2", D0 + 13 * SEC, "call-d4", "mcp_call", search("武陵 十一月 夜間 氣溫")),
  ],
};

/** mobile-04: a turn under way while two other conversations wait for approvals. */
const CAMP_COMPARING: Talk = {
  turns: [{ turn: "d-1", startedAt: D0, state: "started" }],
  running: { turn: "d-1", phase: "thinking" },
  items: [
    user(301, "d-1", D0, "比較奧萬大和清境的營地，週六晚上哪邊比較不會下雨"),
    call(302, "d-1", D0 + 2 * SEC, "call-c1", "mcp_call", search("奧萬大 週六 降雨機率")),
    result(303, "d-1", D0 + 6 * SEC, "call-c1", "done", "2 筆結果：https://weather.example.com"),
    call(304, "d-1", D0 + 7 * SEC, "call-c2", "mcp_call", search("清境 週六 降雨機率")),
    result(305, "d-1", D0 + 11 * SEC, "call-c2", "done", "2 筆結果：https://weather.example.com"),
    call(306, "d-1", D0 + 12 * SEC, "call-c3", "file_read", { path: "notes/camp-sites.md" }),
    result(307, "d-1", D0 + 13 * SEC, "call-c3", "done", "# 營地比較\n…"),
  ],
};

/** 回合狀態：等待核准: an MCP call waiting for its card, medium risk. */
const A0 = NOW - 18 * SEC;
const NOTES_URL = "https://notes.example.com/mcp";
const CAMP_ASKING: Talk = {
  turns: [{ turn: "a-1", startedAt: A0, state: "started" }],
  running: { turn: "a-1", phase: "waiting_approval" },
  items: [
    user(301, "a-1", A0, "把這次露營的分工表貼到家庭共用筆記"),
    call(302, "a-1", A0 + 4 * SEC, "call-a1", "mcp_call", {
      server: "family-notes",
      tool: "append_page",
      arguments: { page: "十二月露營分工", content: "- 帳篷與天幕：小安\n- 炊具：阿哲" },
    }),
  ],
};
const MCP_CARD: WireApproval = {
  approvalId: "3f9c2a71-8d4e-4b6a-a0c5-6e1f2d7b9c40",
  conv: "c-camp",
  hash: hex("e41b7a09"),
  action: "mcp_call",
  server: "family-notes",
  serverUrl: NOTES_URL,
  tool: "append_page",
  title: "把露營分工表加到共用筆記",
  description: "在指定的共用筆記頁尾附加一段 Markdown 內容。",
  arguments: JSON.stringify({
    page: "十二月露營分工",
    content: "- 帳篷與天幕：小安\n- 炊具：阿哲",
  }),
  reasons: ["not_read_only"],
  toolsSha256: hex("b7d20e4f"),
  pinnedSha256: hex("b7d20e4f"),
  expiresAt: NOW + 9 * MIN + 41 * SEC,
  callId: "call-a1",
  allowConversation: true,
};

type ScriptApproval = Extract<WireApproval, { action: "run_script" }>;

/**
 * mobile-03: 14.2 asks for 高風險, the warn 允許一次 and the 此對話皆允許 menu on one card. Only
 * a script writing outside has all three: an MCP card is high only when destructive or changed,
 * and those never offer the conversation scope (M4 D10.7, M5 D4).
 */
const CAMP_SCRIPT_ARGV = [
  "append",
  "--page",
  "十二月露營分工",
  "--text",
  "- 帳篷與天幕：小安\n- 炊具：阿哲",
];
const CAMP_SCRIPT_ASKING: Talk = {
  turns: [{ turn: "a-1", startedAt: A0, state: "started" }],
  running: { turn: "a-1", phase: "waiting_approval" },
  items: [
    user(301, "a-1", A0, "把這次露營的分工表貼到家庭共用筆記"),
    call(302, "a-1", A0 + 4 * SEC, "call-a1", "tars", {
      argv: ["script", "run", "family-notes", "--", ...CAMP_SCRIPT_ARGV],
    }),
  ],
};
const CAMP_SCRIPT_CARD: ScriptApproval = {
  approvalId: "3f9c2a71-8d4e-4b6a-a0c5-6e1f2d7b9c40",
  conv: "c-camp",
  hash: hex("e41b7a09"),
  action: "run_script",
  script: "family-notes",
  version: "2",
  summary: "在家庭共用筆記的指定頁尾附加一段 Markdown 內容。",
  actionText: "把露營分工表加到共用筆記",
  effects: "external-write",
  domains: ["notes.example.com"],
  secret: null,
  argv: CAMP_SCRIPT_ARGV,
  expiresAt: NOW + 9 * MIN + 41 * SEC,
  callId: "call-a1",
  allowConversation: true,
};

/** The reading club's push, waiting: a card from another conversation in most scenes. */
const CLUB_BASE: ScriptApproval = {
  approvalId: "8b2e6d14-0c7f-4a93-b5e2-71d9a3f04c68",
  conv: "c-club",
  hash: hex("c03f9e51"),
  action: "run_script",
  script: "club-notify",
  version: "3",
  summary: "把讀書會的通知推送到指定頻道，可附標題與 Markdown 附件。",
  actionText: "推送十二月選書投票結果到 #book-club",
  effects: "external-write",
  domains: ["notify.example.com"],
  secret: "club-bot-token",
  argv: [
    "post",
    "--channel",
    "#book-club",
    "--title",
    "十二月選書投票結果",
    "--file",
    "out/vote-12.md",
    "--key",
    "club-20261123-vote",
  ],
  expiresAt: NOW + 9 * MIN + 41 * SEC,
};
const CLUB_CARD: ScriptApproval = { ...CLUB_BASE, callId: "call-k2", allowConversation: true };

const GARDEN_CARD: ScriptApproval = {
  approvalId: "5d17a8c3-2e64-4f09-8b1a-c3e7f2906d55",
  conv: "c-garden",
  hash: hex("7a6f1d38"),
  action: "run_script",
  script: "garden-valve",
  version: "2",
  summary: "控制陽台滴灌閥，依指定分鐘數開啟後自動關閉。",
  actionText: "開啟陽台滴灌 15 分鐘",
  effects: "external-write",
  domains: ["valve.example.com"],
  secret: "garden-hub",
  argv: ["open", "--zone", "balcony", "--minutes", "15"],
  expiresAt: NOW + 7 * MIN + 12 * SEC,
  callId: "call-g1",
};

/** A script card for the tools before M5 (decide.ts, dock.ts, pager.ts, scroll.ts). */
export const approval = (conv: string, callId?: string): ScriptApproval => ({
  ...CLUB_BASE,
  approvalId: `ap-${conv}`,
  conv,
  ...(callId === undefined ? {} : { callId }),
});

const request = (a: WireApproval): Push => ({
  kind: "approval.request",
  conv: a.conv,
  p: { approval: a },
});

/** desktop-01: the club's conversation, a finished turn and the card for the next one. */
const K0 = NOW - 22 * MIN;
const K2 = NOW - 18 * SEC;
const CLUB: Talk = {
  turns: [done("k-1", K0, 42), { turn: "k-2", startedAt: K2, state: "started" }],
  running: { turn: "k-2", phase: "waiting_approval" },
  items: [
    user(401, "k-1", K0, "把三位成員推薦的書和投票整理成表，先檢查有沒有漏掉誰的票"),
    call(402, "k-1", K0 + 2 * SEC, "call-k0", "skill_load", { name: "web-md" }),
    result(403, "k-1", K0 + 3 * SEC, "call-k0", "done", "已載入 web-md"),
    call(404, "k-1", K0 + 4 * SEC, "call-k1", "file_read", { path: "club/votes-12.md" }),
    result(405, "k-1", K0 + 5 * SEC, "call-k1", "done", "# 十二月投票\n…"),
    reply(
      406,
      "k-1",
      K0 + 41 * SEC,
      [
        "三位成員的票都在，結果如下：",
        "",
        "| 書名 | 推薦人 | 票數 |",
        "|---|---|---|",
        "| 雨天的圖書館 | 小安 | 5 |",
        "| 海邊的燈塔 | 阿哲 | 3 |",
        "| 慢慢走的貓 | 我 | 2 |",
        "",
        "```markdown",
        "## 十二月選書",
        "- 第一名：雨天的圖書館（5 票）",
        "```",
      ].join("\n"),
    ),
    usage(407, "k-1", K0 + 42 * SEC, 4_100, 520, 0.006),
    user(408, "k-2", K2, "沒問題，把投票結果推送到讀書會頻道"),
    call(409, "k-2", K2 + 3 * SEC, "call-k2", "tars", {
      argv: ["script", "run", "club-notify", "--", ...CLUB_CARD.argv],
    }),
  ],
};

/** mobile-05: five cards of one conversation, each decided or ended another way. */
const C0 = NOW - 60 * MIN;
const CAL_URL = "https://cal.example.com/mcp";
const calCard = (n: number, tool: string, title: string): WireApproval => ({
  approvalId: `c4a0e8f2-61b3-4d7e-9a05-3e8c7b1d20f${n}`,
  conv: "c-cal",
  hash: hex(`a${n}c2e5f7`),
  action: "mcp_call",
  server: "family-calendar",
  serverUrl: CAL_URL,
  tool,
  title,
  description: "家人共用行事曆的寫入工具。",
  arguments: JSON.stringify({ title }),
  reasons: ["not_read_only"],
  toolsSha256: hex("4c91e80b"),
  pinnedSha256: hex("4c91e80b"),
  expiresAt: C0 + n * 10 * MIN + 10 * MIN,
  callId: `call-cal${n}`,
});
const calScript: ScriptApproval = {
  ...CLUB_BASE,
  approvalId: "c4a0e8f2-61b3-4d7e-9a05-3e8c7b1d20f3",
  conv: "c-cal",
  hash: hex("a3c2e5f7"),
  script: "family-remind",
  version: "4",
  summary: "在家人群組設定一次性提醒。",
  actionText: "新增週日 09:00 倒垃圾提醒",
  domains: ["remind.example.com"],
  secret: "family-bot",
  argv: ["add", "--at", "2026-11-29T09:00", "--text", "倒垃圾"],
  expiresAt: C0 + 40 * MIN,
  callId: "call-cal3",
};
const CAL_CARDS: WireApproval[] = [
  calCard(1, "delete_event", "刪除重複的牙醫預約"),
  calCard(2, "append_note", "把家庭會議結論寫進共用頁"),
  calScript,
  calCard(4, "mute_reminders", "把上個月的提醒全部改成靜音"),
  calCard(5, "update_page", "更新這週的購物清單"),
];
const resolved = (a: WireApproval, state: string, via: string, at: number, source?: string) => ({
  kind: "approval.resolved",
  conv: a.conv,
  p: {
    approvalId: a.approvalId,
    state,
    via,
    at,
    ...(source === undefined ? {} : { source }),
  },
});
const CAL_DECIDED: Push[] = [
  ...CAL_CARDS.map(request),
  resolved(CAL_CARDS[0] as WireApproval, "denied", "remote", C0 + 10 * MIN + 30 * SEC, "this"),
  resolved(CAL_CARDS[1] as WireApproval, "expired", "timeout", C0 + 30 * MIN),
  resolved(CAL_CARDS[2] as WireApproval, "approved", "remote", C0 + 33 * MIN, "other_device"),
  resolved(CAL_CARDS[3] as WireApproval, "cancelled", "abort", C0 + 41 * MIN),
  resolved(CAL_CARDS[4] as WireApproval, "approved", "remote", C0 + 51 * MIN, "this"),
];
const calTurn = (
  n: number,
  start: number,
  ask: string,
  status: string,
  text: string,
  state = "completed",
): { items: WireItem[]; turn: TurnTime } => {
  const turn = `cal-${n}`;
  const card = CAL_CARDS[n - 1] as WireApproval;
  const name = card.action === "run_script" ? "tars" : "mcp_call";
  const input =
    card.action === "run_script"
      ? { argv: ["script", "run", card.script, "--", ...card.argv] }
      : { server: card.server, tool: card.tool, arguments: { title: card.title } };
  const base = 500 + n * 10;
  return {
    turn: { turn, startedAt: start, endedAt: start + 40 * SEC, state },
    items: [
      user(base, turn, start, ask),
      call(base + 1, turn, start + 5 * SEC, `call-cal${n}`, name, input),
      result(base + 2, turn, start + 35 * SEC, `call-cal${n}`, status, text),
    ],
  };
};
const CAL_TURNS = [
  calTurn(1, C0 + 10 * MIN, "把上週三那個重複的牙醫預約刪掉", "denied", "擁有者拒絕"),
  calTurn(2, C0 + 20 * MIN, "把家庭會議的結論寫進共用頁", "expired", "沒有在時限內核准"),
  calTurn(3, C0 + 32 * MIN, "新增週日早上九點倒垃圾的提醒", "done", "已新增提醒"),
  calTurn(4, C0 + 40 * MIN, "順便把上個月的提醒全部改成靜音", "cancelled", "", "aborted"),
  calTurn(5, C0 + 50 * MIN, "更新這週的購物清單", "done", "已更新"),
];
const CAL: Talk = {
  turns: CAL_TURNS.map((t) => t.turn),
  items: [
    ...CAL_TURNS.flatMap((t) => t.items),
    reply(560, "cal-5", C0 + 50 * MIN + 31 * SEC, "已更新共用頁的購物清單，新增 4 項。"),
  ],
};

/** mobile-11: the conversation the owner dictates the next message into. */
const V0 = NOW - 8 * MIN;
const CAMP_SAVED: Talk = {
  turns: [done("v-1", V0, 19)],
  items: [
    user(201, "v-1", V0, "把露營三天的菜單存成共用筆記"),
    call(202, "v-1", V0 + 3 * SEC, "call-v1", "tars", {
      argv: ["script", "run", "notes-save", "--", "append", "--page", "露營菜單"],
    }),
    result(203, "v-1", V0 + 9 * SEC, "call-v1", "done", "saved: 露營菜單"),
    reply(
      204,
      "v-1",
      V0 + 18 * SEC,
      "已把三天的菜單存進共用筆記「露營菜單」，含早餐和宵夜的食材份量。",
    ),
    usage(205, "v-1", V0 + 19 * SEC, 2_400, 210, 0.002),
  ],
};

/** mobile-12: a push the local end sent just before it restarted: whether it wrote is unknown. */
const S0 = NOW - 14 * MIN;
const CAMP_UNKNOWN: Talk = {
  full: true,
  turns: [{ turn: "s-1", startedAt: S0, endedAt: S0 + 14 * SEC, state: "interrupted" }],
  items: [
    user(301, "s-1", S0, "把整理好的週末待辦推送到家庭群組"),
    call(302, "s-1", S0 + 5 * SEC, "call-s1", "tars", {
      argv: [
        "script",
        "run",
        "family-notify",
        "--",
        "post",
        "--group",
        "family",
        "--file",
        "out/weekend-todo.md",
      ],
    }),
    result(303, "s-1", S0 + 14 * SEC, "call-s1", "interrupted", "", { unknownWrite: true }),
  ],
};

/** mobile-13: the model asks before it plans. */
const Q0 = NOW - 16 * SEC;
const QUESTION: WireQuestion = {
  questionId: "9e3b7c52-4a18-4d6f-8c20-b5f1e7a3d904",
  conv: "c-camp",
  callId: "call-q1",
  title: "確認露營偏好",
  questions: [
    {
      question: "第一晚想住哪一種營位？",
      options: [
        {
          label: "有雨棚的棧板營位",
          description: "搭帳快，下雨也不怕泥濘，但價格較高。",
          recommended: true,
        },
        { label: "草地營位", description: "便宜、空間大，雨天要多帶地布。" },
        { label: "小木屋", description: "不用搭帳，適合帶長輩，要提早訂。" },
      ],
    },
    {
      question: "晚餐想怎麼準備？",
      multiple: true,
      options: [{ label: "自己炊煮" }, { label: "營區餐廳" }, { label: "帶現成便當" }],
    },
  ],
  expiresAt: NOW + 9 * MIN,
};
const CAMP_QUESTION: Talk = {
  turns: [{ turn: "q-1", startedAt: Q0, state: "started" }],
  running: { turn: "q-1" },
  items: [
    user(301, "q-1", Q0, "比較奧萬大跟武陵的營地，幫我排進三天兩夜"),
    call(302, "q-1", Q0 + 4 * SEC, "call-q1", "ask_owner", {
      title: QUESTION.title,
      questions: QUESTION.questions,
    }),
  ],
};

/** The ledger form (A2UI) csp.ts fills in: the repo's sample, made-up accounts. */
const H0 = NOW - 5 * HOUR;
const HOME_FORM: Talk = {
  turns: [done("h-1", H0, 9)],
  items: [
    user(601, "h-1", H0, "記一筆晚餐 190"),
    call(602, "h-1", H0 + 3 * SEC, "call-form", "ui_show", form),
    result(603, "h-1", H0 + 4 * SEC, "call-form", "done", "已顯示表單。"),
  ],
};

export const DASHBOARD_CONV = "我的股票儀表板";
const DASH0 = NOW - 2 * HOUR;
const EVENT_WORDS = { earnings: "財報", dividend: "除息", other: "事件" } as const;

/**
 * stock-dashboard.sample.json's stocks as the data tools give them: finmind-market `query
 * --dataset price` (ids, names, markets, closes) and a quote script (52-week range, calendar,
 * news); the holdings are fava-ledger's holdings query.
 */
export const PRICES = {
  dataset: "price",
  query: { ids: stocks.stocks.map((st) => st.symbol), start: "2026-11-05", end: null },
  stocks: stocks.stocks.map((st) => ({
    id: st.symbol,
    name: st.name,
    market: st.market.toLowerCase(),
    currency: st.market === "US" ? "USD" : "TWD",
    last_date: st.dates.at(-1),
    dates: st.dates,
    closes: st.closes,
  })),
  missing: [],
};
export const QUOTES = {
  quotes: stocks.stocks.map((st) => ({
    id: st.symbol,
    ...(st.range52w === undefined ? {} : { range52w: st.range52w }),
    calendar: st.events.map((e) => ({
      ...e,
      kind: EVENT_WORDS[e.kind as keyof typeof EVENT_WORDS],
    })),
    news: st.news,
  })),
};
const commodityOf = (symbol: string) => (/^\d/.test(symbol) ? `TW${symbol}` : symbol);
const accountOf = (st: (typeof stocks.stocks)[number]) => {
  const h = st.holding;
  const note =
    (h !== undefined && "note" in h ? h.note : undefined) ?? `帳本 Assets:Broker:${st.market}`;
  return note.replace(/^帳本 /, "");
};
const HELD = stocks.stocks.filter((st) => st.holding !== undefined);
// An account that sold all of a commodity sorts first; the screen names the account it holds in.
const LEDGER = ledgerResult([
  ...HELD.map((st) => ["Assets:Broker:Closed", commodityOf(st.symbol), 0, null] as const),
  ...HELD.map(
    (st) =>
      [
        accountOf(st),
        commodityOf(st.symbol),
        st.holding?.shares ?? 0,
        st.holding?.avgCost ?? 0,
      ] as const,
  ),
]);
const PICKS: StockPick[] = stocks.stocks.map((st) => ({
  id: st.symbol,
  kind: st.kind as "stock" | "etf",
  ...(st.holding === undefined
    ? {}
    : { commodity: commodityOf(st.symbol), account: accountOf(st) }),
}));

const SCREEN = stockScreen(
  { price: "call-price", quotes: "call-quotes", ledger: "call-ledger" },
  PICKS,
);
/** The screen the local end sends through tool.input, filled from PRICES and QUOTES. */
const FILLED = (() => {
  const read = readViewInput(SCREEN, { kind: "accepted" });
  if (!read.ok) throw new Error(read.problem);
  const done = resolveView(read.view, (id) => ({
    ok: true,
    json: id === "call-price" ? PRICES : id === "call-ledger" ? LEDGER : QUOTES,
  }));
  if (!done.ok) throw new Error(done.problem);
  return JSON.stringify(done.view);
})();

const STOCK_DASHBOARD: Talk = {
  turns: [done("k-1", DASH0, 41)],
  items: [
    user(898, "k-1", DASH0, "幫我做一份持股與關注股票的儀表板"),
    call(899, "k-1", DASH0 + 10 * SEC, "call-ledger", "tars", {
      argv: ["script", "run", "fava-ledger", "--", "query", "--bql", "SELECT account, currency, …"],
    }),
    result(900, "k-1", DASH0 + 12 * SEC, "call-ledger", "done", "（已截斷）"),
    call(902, "k-1", DASH0 + 20 * SEC, "call-price", "tars", {
      argv: ["script", "run", "finmind-market", "--", "query", "--dataset", "price"],
    }),
    result(903, "k-1", DASH0 + 26 * SEC, "call-price", "done", "（已截斷）"),
    call(904, "k-1", DASH0 + 27 * SEC, "call-quotes", "tars", {
      argv: ["script", "run", "quotes"],
    }),
    result(905, "k-1", DASH0 + 29 * SEC, "call-quotes", "done", "（已截斷）"),
    { ...call(906, "k-1", DASH0 + 30 * SEC, "call-dash", "ui_show", SCREEN), truncated: true },
    result(
      907,
      "k-1",
      DASH0 + 31 * SEC,
      "call-dash",
      "done",
      `已在網頁顯示畫面，共 ${SCREEN.components.length} 個元件。`,
    ),
    reply(
      908,
      "k-1",
      DASH0 + 41 * SEC,
      "儀表板放了 11 檔：帳本持有 2330、0050、00878、2886、NVDA、QQQ，帳本有價格紀錄的 2317、2454、6669、AAPL、LLY。收盤價截至 2026-12-08，新聞與事件來自搜尋。要新增或移除哪幾檔嗎？",
    ),
  ],
};

export const CHART_CONV = "三大法人買賣超";
/**
 * institutional-chart.sample.json's days as finmind-market `query --dataset institutional`
 * prints them, drawn as a screen whose root is a Chart.
 */
const FLOWS = institutionalRows(
  flows.labels.map((label, j) => ({
    date: `2026-${label}`,
    foreign: flows.series[0]?.values[j] as number,
    trust: flows.series[1]?.values[j] as number,
    dealer: flows.series[2]?.values[j] as number,
  })),
);
const CHART_SCREEN = {
  components: [
    {
      id: "root",
      component: "Chart",
      type: "line",
      title: flows.title,
      unit: flows.unit,
      items: { "@path": "/days" },
      labelField: "date",
      labelFormat: "monthDay",
      series: [
        { name: "外資", field: "foreign" },
        { name: "投信", field: "trust" },
        { name: "自營商", field: "dealer" },
      ],
    },
  ],
  dataModel: { days: institutionalDays("call-flows") },
};
const CHART_FILLED = (() => {
  const read = readViewInput(CHART_SCREEN, { kind: "accepted" });
  if (!read.ok) throw new Error(read.problem);
  const done = resolveView(read.view, () => ({ ok: true, json: FLOWS }));
  if (!done.ok) throw new Error(done.problem);
  return JSON.stringify(done.view);
})();
const CHART0 = NOW - 3 * HOUR;
const FLOWS_CHART: Talk = {
  turns: [done("f-1", CHART0, 12)],
  items: [
    user(951, "f-1", CHART0, "畫出近期三大法人的買賣金額走勢"),
    call(952, "f-1", CHART0 + 5 * SEC, "call-flows", "tars", {
      argv: ["script", "run", "finmind-market", "--", "query", "--dataset", "institutional"],
    }),
    result(953, "f-1", CHART0 + 9 * SEC, "call-flows", "done", "（已截斷）"),
    {
      ...call(954, "f-1", CHART0 + 10 * SEC, "call-chart", "ui_show", CHART_SCREEN),
      truncated: true,
    },
    result(955, "f-1", CHART0 + 11 * SEC, "call-chart", "done", "已在網頁顯示畫面，共 1 個元件。"),
    reply(956, "f-1", CHART0 + 12 * SEC, "上圖是近 20 個交易日三大法人的買賣超。"),
  ],
};

/** tool.input for the screen: its filled-in text in parts, as the local end sends it. */
const SCREEN_INPUT: Scene["answers"][string] = (m) => {
  const callId = (m.p as { callId?: string }).callId ?? "";
  const filled = { "call-dash": FILLED, "call-chart": CHART_FILLED }[callId];
  if (filled === undefined)
    return [{ kind: "tool.input.result", conv: m.conv, p: { callId, input: { kind: "missing" } } }];
  const parts = splitParts(filled);
  return [
    {
      kind: "tool.input.result",
      conv: m.conv,
      p: { callId, input: { kind: "parts", parts: parts.length } },
    },
    ...parts.map((text, index) => ({ kind: "text.part", p: { index, text } }) as Push),
  ];
};

// ---- MCP servers and built-in plugins ----

const server = (
  name: string,
  url: string,
  tools: number,
  readOnly: number,
  sha: string,
): WireMcpServer => ({
  id: `srv-${name}`,
  name,
  url,
  description: "",
  status: "active",
  signInPending: false,
  tools,
  readOnlyTools: readOnly,
  toolsSha256: hex(sha),
  pinnedAt: NOW - 9 * 24 * HOUR,
  updatedAt: NOW - 2 * HOUR,
});
const EXPIRED: WireMcpServer = {
  id: "srv-web-lookup",
  name: "web-lookup",
  url: "https://search.example.com/mcp",
  description: "",
  status: "needs_auth",
  signInPending: false,
  toolsSha256: hex("2f6e0a9c"),
  pinnedAt: NOW - 30 * 24 * HOUR,
  updatedAt: NOW - HOUR,
};
const CALENDAR = server("family-calendar", CAL_URL, 6, 5, "4c91e80b");
const NOTES = server("notes-archive", NOTES_URL, 4, 3, "9a18f210");
const PHOTOS = server("photo-index", "https://photos.example.com/mcp", 11, 8, "7d02c41e");
/** family-calendar's pinned tools: five read-only, one write. */
const CALENDAR_TOOLS: WireMcpTool[] = [
  ["list_calendars", "列出家庭成員共用的行事曆。", true],
  ["list_events", "列出指定期間的行程，可依行事曆篩選。", true],
  ["get_event", "讀取一筆行程的完整內容與參與者。", true],
  ["find_free_time", "找出多位成員都有空的時段。", true],
  ["search_events", "依關鍵字搜尋行程標題與地點。", true],
  ["create_event", "在指定的行事曆新增一筆行程，並通知參與者。", false],
].map(([name, description, readOnly]) => ({
  name: name as string,
  description: description as string,
  readOnly: readOnly as boolean,
  destructive: false,
  policy: readOnly === true ? "default" : "ask",
}));
// tars's only built-in plugin, as src/features/plugin/registry.ts lists it.
const PLUGINS: WirePlugin[] = [
  {
    id: "mcp",
    name: "MCP",
    package: "@earendil-works/pi-mcp",
    version: "1.7.0",
    description:
      "連接 Remote MCP server（Streamable HTTP，OAuth 2.1 授權），提供 mcp_list、mcp_describe、mcp_call 三個工具。",
    tools: ["mcp_list", "mcp_describe", "mcp_call"],
  },
];

// ---- Answers ----

type Answers = Scene["answers"];
const answers = (o: {
  talks?: Readonly<Record<string, Talk>>;
  convs?: readonly WireConv[];
  status?: Partial<WireStatus>;
  servers?: readonly WireMcpServer[];
}): Answers => {
  const talks: Record<string, Talk> = { "c-roast": ROAST, "c-camp": CAMP_DONE, ...o.talks };
  const status = { ...STATUS, ...o.status };
  const servers = [...(o.servers ?? [EXPIRED, CALENDAR, NOTES])];
  return {
    "conv.list": [{ kind: "conv.list.result", p: { convs: o.convs ?? CONVS } }],
    "status.get": [{ kind: "status", p: status }],
    "models.get": [
      {
        kind: "models.result",
        p: {
          models: MODELS,
          updatedAt: "2026-11-22",
          catalog: CATALOG,
          catalogTotal: CATALOG.length,
        },
      },
    ],
    "conv.open": (m) => {
      const c = m.conv ?? "";
      const t = talks[c];
      if (m.p.before !== undefined)
        return [
          {
            kind: "conv.snapshot",
            conv: c,
            p: { epoch: EPOCH, items: t?.older ?? [], more: false, turns: [] },
          },
        ];
      return [
        {
          kind: "conv.snapshot",
          conv: c,
          p: {
            epoch: EPOCH,
            items: t?.items ?? [],
            more: t?.older !== undefined,
            turns: t?.turns ?? [],
            ...(t?.running === undefined
              ? {}
              : {
                  running: {
                    turn: t.running.turn,
                    text: "",
                    truncated: false,
                    ...(t.running.phase === undefined ? {} : { phase: t.running.phase }),
                  },
                }),
          },
        },
        { kind: "conv.access", conv: c, p: { conv: c, full: t?.full === true, allows: [] } },
        { kind: "conv.context", conv: c, p: CONTEXT },
        ...(t?.after ?? []),
      ];
    },
    "turn.submit": [{ kind: "ack", p: {} }],
    "approval.decide": [{ kind: "ack", p: {} }],
    "question.answer": [{ kind: "ack", p: {} }],
    "conv.access.set": [{ kind: "ack", p: {} }],
    "conv.allow.revoke": [{ kind: "ack", p: {} }],
    "pending.check": [{ kind: "ack", p: {} }],
    "plugin.list": [{ kind: "plugin.list.result", p: { plugins: PLUGINS } }],
    "mcp.list": [{ kind: "mcp.list.result", p: { servers } }],
    "mcp.tools": (m) => [
      {
        kind: "mcp.tools.result",
        p: {
          server: m.p.server ?? "",
          tools: m.p.server === CALENDAR.name ? CALENDAR_TOOLS : [],
          ownClient: false,
        },
      },
    ],
    "wiki.status": [{ kind: "wiki.status.result", p: WIKI }],
    "wiki.list": [{ kind: "wiki.list.result", p: LIST }],
    "wiki.page": [{ kind: "wiki.page.result", p: PAGE }],
    "wiki.search": [{ kind: "wiki.search.result", p: SEARCH }],
  };
};

const online = { online: true, localSince: NOW - 5 * HOUR };
/** Opens a conversation from the side panel: on a phone, the ☰ first. */
const open = (title: string): Step[] => [{ click: DRAWER }, { click: convIn(title) }];
const openWide = (title: string): Step[] => [{ click: convIn(title) }];

/** What every finished camping scene shows under its sheets. */
const CAMP_DONE_SHOWN: Expect[] = ["已完成 · 31s"];

export const M5_SCENES: Scene[] = [
  {
    name: "mobile-01-done",
    relay: online,
    answers: answers({}),
    steps: open(TITLES.roast),
    expect: [
      "載入更早的訊息",
      "顯示更多",
      "已完成 · 42s",
      { label: "切換自動換行" },
      { label: "複製程式碼" },
      { label: "複製回覆" },
      { label: "從此處分叉" },
      "11:42",
      "in 3.2k · out 410",
      { absent: "※" },
    ],
  },
  {
    name: "mobile-02-working",
    relay: online,
    answers: answers({
      talks: { "c-camp": CAMP_WORKING },
      status: { turnRunning: true },
    }),
    // The summary opens the timeline (14.2: the turn's line expanded), and the running step its
    // detail, as the design draws them.
    steps: [
      ...open(TITLES.camp),
      { wait: 300 },
      { click: "text=正在處理：" },
      { click: "text=正在呼叫 MCP" },
    ],
    expect: [
      { re: "處理中 · \\d+s" },
      "正在處理：",
      "思考",
      { visible: 'button:has-text("停止")' },
    ],
  },
  {
    name: "mobile-03-approval",
    relay: online,
    pushes: [request(CAMP_SCRIPT_CARD)],
    answers: answers({
      talks: { "c-camp": CAMP_SCRIPT_ASKING },
      status: { turnRunning: true, pendingApprovals: 1 },
    }),
    steps: [...open(TITLES.camp), { click: '[aria-label="展開更多允許選項"]' }],
    expect: [
      { re: "處理中 · \\d+s" },
      "本次動作",
      "把露營分工表加到共用筆記",
      "family-notes @ 2",
      "高風險",
      "待核准",
      "寫外部",
      "notes.example.com",
      { absent: "中風險" },
      // 允許一次 in the warn colour.
      { visible: ".split.ext .act" },
      "細節",
      "剩 09:41",
      { re: "核准 #[0-9a-z-]+ · sha256: [0-9a-f]{8}" },
      "拒絕（預設）",
      "允許一次",
      "此對話皆允許",
      "僅限此對話同動作（危險操作除外）",
    ],
  },
  {
    name: "mobile-04-details",
    relay: online,
    pushes: [request(CLUB_CARD), request(GARDEN_CARD)],
    answers: answers({
      talks: { "c-camp": CAMP_COMPARING },
      status: { turnRunning: true, pendingApprovals: 2 },
    }),
    steps: [...open(TITLES.camp), { click: 'button:has-text("細節")' }],
    expect: [
      { re: "處理中 · \\d+s" },
      "1／2",
      "跳至該對話",
      { label: "收合為通知條" },
      `待核准，來自「${TITLES.club}」`,
      "推送十二月選書投票結果到 #book-club",
      "club-notify @ 3",
      "目的（入庫時的腳本說明）",
      CLUB_CARD.summary,
      "這次 TARS 要帶的參數（純文字原樣顯示）",
      "club-20261123-vote",
      "拒絕（預設）",
      "允許一次",
    ],
  },
  {
    name: "mobile-04b-details-end",
    relay: online,
    pushes: [request(CLUB_CARD), request(GARDEN_CARD)],
    answers: answers({
      talks: { "c-camp": CAMP_COMPARING },
      status: { turnRunning: true, pendingApprovals: 2 },
    }),
    steps: [
      ...open(TITLES.camp),
      { click: 'button:has-text("細節")' },
      { reveal: "text=無單鍵快捷鍵 · 預設焦點在拒絕" },
    ],
    expect: [
      "1／2",
      `待核准，來自「${TITLES.club}」`,
      "入庫時你核可過的腳本屬性",
      "對象與版本",
      "影響範圍",
      "連線對象",
      "用到的金鑰",
      "club-bot-token",
      "無單鍵快捷鍵 · 預設焦點在拒絕",
    ],
  },
  {
    name: "mobile-05-decided",
    relay: online,
    pushes: CAL_DECIDED,
    answers: answers({ talks: { "c-cal": CAL } }),
    steps: open(TITLES.cal),
    expect: [
      "已拒絕，未執行",
      "分鐘內沒有回應，未執行",
      "已由其他裝置核准執行 · 新增週日 09:00 倒垃圾提醒",
      "回合已中止，未執行",
      "已核准並放行執行 · ",
      "已完成 · 40s",
    ],
  },
  {
    name: "mobile-06-slash",
    relay: online,
    answers: answers({}),
    steps: [{ fill: COMPOSER, text: "/co" }],
    expect: [{ absent: "/cost" }, "coffee-log", { absent: "以另一個模型接續對話" }],
  },
  {
    name: "mobile-07-mode",
    relay: online,
    answers: answers({}),
    steps: [...open(TITLES.camp), { click: MODE_BUTTON }],
    expect: [
      ...CAMP_DONE_SHOWN,
      "核准模式",
      "每次執行寫入／外部或須核准的動作都先問你",
      "這個對話裡你核准過的相同動作，不再出卡",
      "這個對話一律直接執行，不出核准卡。危險操作仍會問你（例如 MCP 破壞性或定義變更、危險子指令）",
      "Manual 與 Auto 所有裝置共用。全面放行只對這個對話有效，本機端重啟後失效。",
    ],
  },
  {
    name: "mobile-07b-full",
    relay: online,
    answers: answers({}),
    steps: [...open(TITLES.camp), { click: MODE_BUTTON }, { click: 'text="全面放行"' }],
    expect: [
      "這個對話開啟「全面放行」？",
      "之後不再出卡，只擋危險清單。",
      "若對話讀過外部網頁或搜尋結果，一般寫入也會直接送出不問你。",
      "MCP 破壞性或定義變更呼叫、腳本危險子指令與重送仍會問你。",
      `只對「${TITLES.camp}」有效；本機端重開後回到原本模式。`,
      "取消（預設）",
      "開啟全面放行",
      { focused: "取消（預設）" },
    ],
  },
  {
    name: "mobile-08-model",
    relay: online,
    answers: answers({ status: STOPPED }),
    steps: [...open(TITLES.camp), { click: MODEL_BUTTON }],
    expect: [
      { visible: 'input[placeholder="搜尋模型…"]' },
      "Sonnet 5.5",
      "Opus 5.5",
      { absent: "上限" },
      "推理強度",
      "low",
      "med",
      "high",
      "xhigh",
      "越往右，想得越久。",
      "推理強度可隨時調整；已有內容的對話若要換模型，請點回覆下方的分叉鈕。",
    ],
  },
  {
    name: "mobile-09-context",
    relay: online,
    answers: answers({}),
    steps: [...open(TITLES.camp), { click: CONTEXT_BUTTON }],
    expect: ["Context", "68k ／ 200k · 34%", "壓縮對話", { absent: "※" }],
  },
  {
    name: FORM_SCENE,
    relay: online,
    pushes: [request(CLUB_CARD)],
    answers: answers({
      talks: { "c-home": HOME_FORM },
      convs: [...CONVS, conv("c-home", FORM_CONV, 5 * HOUR, "gpt-6")],
      status: { pendingApprovals: 1 },
    }),
    steps: [...open(TITLES.roast), { wait: 300 }, { click: DRAWER }],
    expect: [
      "TARS",
      "新對話",
      "Knowledge",
      "設定",
      "最近項目",
      "待核准",
      "本機在線",
      { absent: "MCP 設定" },
      { absent: "花費" },
      { absent: "對話／知識庫" },
    ],
  },
  {
    name: "mobile-11-voice",
    relay: online,
    answers: answers({ talks: { "c-camp": CAMP_SAVED } }),
    steps: [
      ...open(TITLES.camp),
      { fill: COMPOSER, text: "幫我補上第二天晚上的雨備方案，整理成待辦清單" },
      { click: MIC_BUTTON },
      { wait: 800 },
    ],
    expect: [
      "已完成 · 19s",
      "聆聽中 · 按停止鈕結束收音，內容留框編修",
      { label: "停止錄音" },
      { visible: ".voice-halo" },
      { visible: ".voice-bars" },
    ],
  },
  {
    name: "mobile-12-states",
    relay: online,
    pushes: [request(CLUB_CARD)],
    answers: answers({
      talks: { "c-camp": CAMP_UNKNOWN },
      status: { pendingApprovals: 1 },
    }),
    steps: [
      ...open(TITLES.camp),
      { click: '[aria-label="收合為通知條"]' },
      { push: { kind: "relay.status", p: { online: false, lastSeenAt: NOW - 4 * MIN } } },
      { wait: 500 },
    ],
    expect: [
      { label: "本機離線" },
      "無法連線至本機端的 tars 服務（11:56 中斷）",
      "重新連線",
      "中斷 · 14s",
      "結果不明 · family-notify",
      "本機中斷前已送出寫入請求",
      "無法確定對方是否已寫入。",
      "請模型重試（同參數沿用識別鍵）",
      "略過並 Continue",
      { re: `待核准（1）\\s*：來自「${TITLES.club}」` },
      "檢視",
      "全面放行中",
      { absent: "帶原識別鍵重試" },
    ],
  },
  {
    name: "mobile-13-question",
    relay: online,
    pushes: [{ kind: "question.request", conv: "c-camp", p: { question: QUESTION } }],
    answers: answers({
      talks: { "c-camp": CAMP_QUESTION },
      status: { turnRunning: true },
    }),
    steps: open(TITLES.camp),
    expect: [
      { re: "處理中 · \\d+s" },
      "等待回覆：確認露營偏好",
      "第一晚想住哪一種營位？",
      "有雨棚的棧板營位",
      "推薦",
      "搭帳快，下雨也不怕泥濘，但價格較高。",
      "自填其他做法或補充條件…",
      "第 1 ／ 2 題 · 點選即送出",
      "略過",
    ],
  },
  {
    name: "mobile-14-mcp-settings",
    relay: online,
    answers: answers({}),
    steps: [
      { click: DRAWER },
      { click: SETTINGS_ENTRY },
      { click: MCP_ROW },
      { click: '[aria-label="notes-archive 的更多動作"]' },
    ],
    expect: [
      "Remote MCP",
      { label: "回到設定" },
      { label: "新增伺服器" },
      "僅支援遠端 HTTPS MCP 搭配 OAuth 2.1（PKCE），連線時釘選 tools/list SHA-256。",
      "需處理",
      "web-lookup",
      "授權已過期",
      "Remote MCP · OAuth 2.1",
      "重新連線",
      { re: "已啟用\\s*2" },
      { re: "4 項工具（唯讀 3）\\s*· sha256: 9a18f210" },
      "重新整理定義",
      "取消連結",
      "刪除",
    ],
  },
  {
    name: "desktop-01-approval",
    relay: online,
    pushes: [request(CLUB_CARD)],
    answers: answers({
      talks: { "c-club": CLUB },
      status: { turnRunning: true, pendingApprovals: 1 },
    }),
    steps: openWide(TITLES.club),
    expect: [
      "Sonnet 5.5 · med",
      "已完成 · 42s",
      { re: "處理中 · \\d+s" },
      "本次動作",
      "推送十二月選書投票結果到 #book-club",
      "club-notify @ 3",
      "高風險",
      "待核准",
      "寫外部",
      "剩 09:41",
      { re: "sha256: [0-9a-f]{8}" },
      "拒絕（預設）",
      "允許一次",
      { label: "展開更多允許選項" },
      "最近項目",
      "Manual",
    ],
  },
  {
    name: "desktop-02-working",
    relay: online,
    pushes: [request(CLUB_CARD)],
    answers: answers({
      talks: { "c-camp": CAMP_SEARCHING },
      status: { turnRunning: true, pendingApprovals: 1 },
    }),
    // The model popover opens while the turn runs: its effort is for the next message (D8 4).
    steps: [...openWide(TITLES.camp), { click: "text=正在處理：" }, { click: MODEL_BUTTON }],
    expect: [
      { re: "處理中 · \\d+s" },
      "正在處理：",
      `待核准，來自「${TITLES.club}」`,
      "跳至該對話",
      { noLabel: "收合為通知條" },
      { absent: "1／1" },
      "Sonnet 5.5 · med",
      { visible: 'input[placeholder="搜尋模型…"]' },
      "推理強度",
      "越往右，想得越久。",
      "推理強度可隨時調整；已有內容的對話若要換模型，請點回覆下方的分叉鈕。",
    ],
  },
  {
    name: "desktop-03-mcp-settings",
    relay: online,
    answers: answers({ servers: [EXPIRED, CALENDAR, NOTES, PHOTOS] }),
    steps: [
      { click: SETTINGS_ENTRY },
      { click: MCP_ROW },
      { click: '[aria-label="photo-index 的更多動作"]' },
    ],
    expect: [
      "Remote MCP",
      "僅支援遠端 HTTPS 搭配 OAuth 2.1（PKCE）",
      "新增伺服器",
      "全系統僅支援遠端 HTTPS MCP（Streamable HTTP）搭配 OAuth 2.1（PKCE），連線時釘選 tools/list SHA-256，模型透過 mcp_list / mcp_describe / mcp_call 呼叫。",
      "需處理",
      "https://search.example.com/mcp · OAuth 2.1",
      "授權已過期",
      "重新連線",
      "3 個遠端伺服器",
      { re: "11 項工具（唯讀 8）\\s*· sha256: 7d02c41e" },
      "重新整理定義",
      "取消連結",
      "刪除",
      { absent: "github" },
    ],
  },
  {
    name: "desktop-03b-mcp-add",
    relay: online,
    answers: answers({ servers: [EXPIRED, CALENDAR, PHOTOS] }),
    steps: [
      { click: SETTINGS_ENTRY },
      { click: MCP_ROW },
      { click: 'button:has-text("新增伺服器")' },
      { fill: '[role="dialog"] input >> nth=0', text: "notes-archive" },
      { fill: '[role="dialog"] input[inputmode="url"]', text: NOTES_URL },
      // The design draws the box ticked, which is what lets 建立並前往授權 be pressed.
      { click: '[role="dialog"] >> text=我已瞭解並希望繼續' },
    ],
    expect: [
      "新增 Remote MCP 伺服器",
      "名稱",
      "說明（選填）",
      { visible: 'input[placeholder="簡短說明此伺服器的用途"]' },
      "MCP 伺服器 URL",
      "僅限 HTTPS（Streamable HTTP）",
      "身分驗證",
      "OAuth 2.1（PKCE 自動偵測）",
      "DCR",
      "自訂 Remote MCP 伺服器會帶來風險，請確認端點可信。",
      "我已瞭解並希望繼續",
      "請僅連線至你信任的伺服器；模型可能於查詢時傳出對話內容，且具寫入權限的工具仍受核准模式管制。",
      "取消",
      { visible: 'button:has-text("建立並前往授權"):enabled' },
      { absent: "CIMD" },
    ],
  },
];

// ---- The other browser tools' scenes ----
// For the checks beside m5.ts (wiki.ts, pull.ts, pager.ts, decide.ts, composer.ts, approval.ts,
// font.ts, dock.ts, flash.ts, mode.ts, scroll.ts): the same made-up data, found by name. They go
// after the 20 screens, so m5.ts and zoom.ts take M5_SCENES and a scene's number stays its own.

/** Opens a conversation at both widths: on a phone, the ☰ first. */
const both = (title: string, ...then: Step[]) => ({
  steps: [...openWide(title), ...then],
  phone: [...open(title), ...then],
});
const KNOWLEDGE = 'button:has-text("Knowledge")';
const WIKI_PAGE = '.wiki-side >> text="NAS 備份腳本"';
/** The club's push, writing outside to any host: the card a tool decides in its own thread. */
const ANY_HOST_CARD: ScriptApproval = { ...CLUB_CARD, domains: ["notify.example.com", "*"] };

/** `count` groups from group `first`: a question and a reply of a few paragraphs, seqs 2g+1, 2g+2. */
function talk(first: number, count: number): WireItem[] {
  return Array.from({ length: count }, (_, k): WireItem[] => {
    const g = first + k;
    const turn = `turn-g${g}`;
    return [
      user(g * 2 + 1, turn, NOW - HOUR, `第 ${g} 個問題：這段怎麼排比較好？`),
      reply(
        g * 2 + 2,
        turn,
        NOW - HOUR,
        Array.from(
          { length: 1 + (g % 3) },
          (_, i) => `第 ${g} 則回覆的第 ${i + 1} 段。先看現在的排程，再決定要不要拆開兩個步驟。`,
        ).join("\n\n"),
      ),
    ];
  }).flat();
}
/** The question being answered, and a tool call a card can come for (scroll.ts pushes it). */
const STREAM_ASKED: WireItem[] = [
  user(500, STREAM_TURN, NOW - MIN, "幫我把讀書會的通知腳本整理一下"),
  call(501, STREAM_TURN, NOW - MIN, "call-stream", "tars", {
    argv: ["script", "run", "club-notify", "--", ...CLUB_BASE.argv],
  }),
];
/** A snapshot answered by hand, as answers() would send it, for the measuring scenes. */
const snapshot = (conv: string | undefined, p: object): Push[] => [
  { kind: "conv.snapshot", conv, p: { epoch: EPOCH, turns: [], ...p } },
  { kind: "conv.access", conv, p: { conv, full: false, allows: [] } },
  { kind: "conv.context", conv, p: CONTEXT },
];

const TOOL_SCENES: Scene[] = [
  {
    // A finished turn: the conversation open and idle, its composer free.
    name: "對話進行中：已完成的一回合",
    relay: online,
    answers: answers({}),
    ...both(TITLES.roast),
  },
  {
    name: "回合狀態：等待核准",
    relay: online,
    pushes: [request(MCP_CARD)],
    answers: answers({
      talks: { "c-camp": CAMP_ASKING },
      status: { turnRunning: true, pendingApprovals: 1 },
    }),
    ...both(TITLES.camp),
  },
  {
    name: "別的對話的待核准卡",
    relay: online,
    pushes: [request(CLUB_CARD)],
    answers: answers({ status: { pendingApprovals: 1 } }),
    ...both(TITLES.roast),
  },
  {
    // A card waits only inside a running turn: the snapshot says so, or the page drops it.
    name: "核准卡：等待中，寫外部加任意主機",
    relay: online,
    pushes: [request(ANY_HOST_CARD)],
    answers: answers({
      talks: { "c-club": CLUB },
      status: { turnRunning: true, pendingApprovals: 1 },
    }),
    ...both(TITLES.club),
  },
  {
    name: "空狀態",
    relay: online,
    answers: answers({ convs: [] }),
  },
  {
    // The page picked in the side panel's list: on a phone, in the drawer.
    name: "知識庫的一頁",
    relay: online,
    answers: answers({}),
    steps: [{ click: KNOWLEDGE }, { click: WIKI_PAGE }],
    phone: [{ click: DRAWER }, { click: KNOWLEDGE }, { click: WIKI_PAGE }],
  },
  {
    name: "新對話與模型選單",
    relay: online,
    answers: answers({}),
    steps: [{ click: MODEL_BUTTON }],
  },
  {
    name: "推理強度選單",
    relay: online,
    answers: answers({}),
    ...both(TITLES.camp, { click: MODEL_BUTTON }),
  },
  {
    name: "核准模式 Manual：選單",
    relay: online,
    answers: answers({ status: { approvalMode: "manual" } }),
    ...both(TITLES.camp, { click: MODE_BUTTON }),
  },
  {
    name: "核准模式 Auto：輸入列",
    relay: online,
    answers: answers({ status: { approvalMode: "auto" } }),
    ...both(TITLES.camp),
  },
  // For scroll.ts only: a long conversation whose reply streams in, with older groups to load;
  // a compacted one; and one of 200 groups, for how long it takes to draw.
  {
    name: "串流：長對話中的回覆（量測用）",
    measure: true,
    relay: online,
    stream: { conv: "c-stream", turn: STREAM_TURN, chunks: 400 },
    answers: {
      ...answers({ convs: [conv("c-stream", "串流量測", 0), ...CONVS] }),
      "conv.open": (m) =>
        snapshot(
          m.conv,
          m.p.before === undefined
            ? {
                // Cut inside group 40, as the local end cuts by count: its reply without its
                // message, which the older page brings.
                items: [...talk(40, 24).slice(1), ...STREAM_ASKED],
                more: true,
                running: { turn: STREAM_TURN, text: "", truncated: false, phase: "replying" },
              }
            : { items: [...talk(20, 20), ...talk(40, 1).slice(0, 1)], more: false },
        ),
    },
    ...both("串流量測"),
  },
  ...(["邊界", "中間"] as const).map((cut): Scene => ({
    // Groups 40–54 are what the model no longer sees, so the first row is the line saying so.
    // The page is cut at group 40's start, or inside it.
    name: `壓縮過：載入更早，切在群組${cut}（量測用）`,
    measure: true,
    relay: online,
    answers: {
      ...answers({ convs: [conv(`c-compact-${cut}`, `壓縮量測${cut}`, 0), ...CONVS] }),
      "conv.open": (m) =>
        snapshot(
          m.conv,
          m.p.before === undefined
            ? {
                items: [
                  ...talk(40, 20).slice(cut === "邊界" ? 0 : 1),
                  {
                    seq: 121,
                    turn: "turn-compact",
                    kind: "compaction",
                    text: "1. 擁有者在整理通知腳本。\n2. 已決定拆成兩個步驟。",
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
                items: [...talk(20, 20), ...(cut === "邊界" ? [] : talk(40, 1).slice(0, 1))],
                more: false,
              },
        ),
    },
    ...both(`壓縮量測${cut}`),
  })),
  {
    name: "長對話：200 組（量測用）",
    measure: true,
    relay: online,
    answers: {
      ...answers({ convs: [conv("c-big", "兩百組", 0), ...CONVS] }),
      // A snapshot holds 50 items (SNAPSHOT_ITEMS): the last 25 groups, then the rest as items.
      "conv.open": (m) => [
        ...snapshot(m.conv, { items: talk(175, 25), more: false }),
        ...talk(0, 175).map((item) => ({ kind: "item", conv: m.conv, p: { item } })),
      ],
    },
    ...both("兩百組"),
  },
  // For mode.ts: a step Auto let run, on an approval before it and on the owner's list of
  // read-only subcommands in config.toml.
  ...(
    [
      ["核准模式 Auto：自動核准的工具卡", "c-auto", "讀書會通知再送一次", AUTO_BASIS],
      ["核准模式 Auto：唯讀子指令自動核准的工具卡", "c-listed", "帳本餘額", LISTED_BASIS],
    ] as const
  ).map(([name, id, title, basis]): Scene => {
    const T0 = NOW - 9 * MIN;
    const argv =
      basis === AUTO_BASIS
        ? ["script", "run", "club-notify", "--", ...CLUB_BASE.argv]
        : ["script", "run", "fava-ledger", "--", "query", "--bql", "SELECT sum(position)"];
    const ran: Talk = {
      turns: [done("u-1", T0, 12)],
      items: [
        user(701, "u-1", T0, basis === AUTO_BASIS ? "再推送一次投票結果" : "帳本的現金還剩多少？"),
        call(702, "u-1", T0 + 2 * SEC, "call-u1", "tars", { argv }),
        result(703, "u-1", T0 + 4 * SEC, "call-u1", "done", "ok", { exit: 0, autoBasis: basis }),
        reply(
          704,
          "u-1",
          T0 + 11 * SEC,
          basis === AUTO_BASIS ? "已再推送一次。" : "現金剩 1,280 元。",
        ),
      ],
    };
    return {
      name,
      relay: online,
      answers: answers({
        talks: { [id]: ran },
        convs: [conv(id, title, MIN), ...CONVS],
        status: { approvalMode: "auto" },
      }),
      ...both(title),
    };
  }),
  {
    name: "儀表板：持有與關注的股票",
    relay: online,
    answers: {
      ...answers({
        talks: { "c-dash": STOCK_DASHBOARD },
        convs: [conv("c-dash", DASHBOARD_CONV, 2 * HOUR), ...CONVS],
      }),
      "tool.input": SCREEN_INPUT,
    },
    ...both(DASHBOARD_CONV),
  },
  {
    name: "圖表：三大法人買賣超",
    relay: online,
    answers: {
      ...answers({
        talks: { "c-flows": FLOWS_CHART },
        convs: [conv("c-flows", CHART_CONV, 3 * HOUR), ...CONVS],
      }),
      "tool.input": SCREEN_INPUT,
    },
    ...both(CHART_CONV),
  },
];

/** Every scene, by number from 1: the 20 screens first. */
export const SCENES: Scene[] = [...M5_SCENES, ...TOOL_SCENES];
