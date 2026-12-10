import type { WireApproval, WireItem } from "@tars/protocol";
import type { Card, QuestionCard, State, TurnTime } from "../state.ts";
import type { IconName } from "./Icon.tsx";
import { shortId } from "./time.ts";

export type ToolCall = Extract<WireItem, { kind: "tool_call" }>;
export type ToolResult = Extract<WireItem, { kind: "tool_result" }>;

/** A turn as the turn row names it (M5-D7). */
export type TurnStatus = "started" | "completed" | "interrupted" | "aborted" | "failed";

export const TURN_TEXT: Record<TurnStatus, string> = {
  started: "處理中",
  completed: "已完成",
  // Only a turn the local end's restart cut off (C6): its state interrupted, or its error item.
  interrupted: "中斷",
  aborted: "已中止",
  failed: "失敗",
};

const ENDED: Record<string, TurnStatus> = {
  started: "started",
  completed: "completed",
  interrupted: "interrupted",
  aborted: "aborted",
  failed: "failed",
  rejected: "failed",
};

/**
 * How a turn stands: the live turn message for the turn shown, else its times (the snapshot's
 * turns), else what its items say (a local end older than the times).
 */
export function turnStatus(
  id: string,
  items: readonly WireItem[],
  time: TurnTime | undefined,
  live: State["turn"],
): TurnStatus | undefined {
  if (live?.turn === id) return ENDED[live.state];
  const known = time?.state === undefined ? undefined : ENDED[time.state];
  if (known !== undefined) return known;
  const error = items.find((i) => i.kind === "error");
  if (error !== undefined) return error.code === "interrupted" ? "interrupted" : "failed";
  const replies = items.filter((i) => i.kind === "assistant");
  if (replies.some((i) => i.state === "aborted")) return "aborted";
  return replies.length > 0 ? "completed" : undefined;
}

/** A turn's length so far (running) or in all; undefined when its times are not known. */
export function turnElapsed(
  status: TurnStatus | undefined,
  time: TurnTime | undefined,
  now: number,
): number | undefined {
  if (time?.startedAt === undefined) return undefined;
  if (status === "started") return now - time.startedAt;
  return time.endedAt === undefined ? undefined : time.endedAt - time.startedAt;
}

/** The model's tools in the page's words, as a step and as a count in the process line. */
const TOOLS: Record<string, { verb: string; icon: IconName }> = {
  skill_load: { verb: "載入 skill", icon: "book" },
  file_read: { verb: "讀檔", icon: "database" },
  tars: { verb: "執行 tars 指令", icon: "terminal" },
  mcp_call: { verb: "呼叫 MCP", icon: "globe" },
  mcp_list: { verb: "列出 MCP", icon: "globe" },
  mcp_describe: { verb: "查看 MCP 工具", icon: "globe" },
  ui_show: { verb: "顯示表單或畫面", icon: "pen" },
  // Calls in conversations from before ui_show drew screens.
  chart_show: { verb: "顯示圖表", icon: "chart" },
  dashboard_show: { verb: "顯示儀表板", icon: "chart" },
  ask_owner: { verb: "提問", icon: "message" },
};

export const toolVerb = (name: string) => TOOLS[name]?.verb ?? name;
export const toolIcon = (name: string): IconName => TOOLS[name]?.icon ?? "terminal";

function input(call: ToolCall): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(call.input);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    // Cut short (truncated) or not JSON: nothing to name.
    return {};
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** What the call works on: the skill, the file, the argv, server/tool. */
export function toolTarget(call: ToolCall): string {
  const i = input(call);
  switch (call.name) {
    case "skill_load":
      return str(i["name"]) ?? "";
    case "file_read":
      return str(i["path"]) ?? "";
    case "tars":
      return Array.isArray(i["argv"])
        ? i["argv"].filter((a) => typeof a === "string").join(" ")
        : "";
    case "mcp_call":
    case "mcp_describe": {
      const server = str(i["server"]);
      const tool = str(i["tool"]);
      return server === undefined ? "" : tool === undefined ? server : `${server}/${tool}`;
    }
    case "mcp_list":
      return str(i["server"]) ?? "";
    case "ask_owner":
    case "chart_show":
      return str(i["title"]) ?? "";
    default:
      return "";
  }
}

export const isMcp = (call: ToolCall) => call.name === "mcp_call";

/** The call's own name in a record: a script's, an MCP call's server/tool. */
export function callName(call: ToolCall): string {
  const i = input(call);
  const argv = Array.isArray(i["argv"]) ? i["argv"] : [];
  if (
    call.name === "tars" &&
    argv[0] === "script" &&
    argv[1] === "run" &&
    typeof argv[2] === "string"
  )
    return argv[2];
  return toolTarget(call) || toolVerb(call.name);
}

/** 載入 skill 2 次、讀檔 3 次: the turn's calls counted by tool, in the order they first came. */
export function countText(calls: readonly ToolCall[]): string {
  const counts = new Map<string, number>();
  for (const c of calls) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
  return [...counts].map(([name, n]) => `${toolVerb(name)} ${n} 次`).join("、");
}

/**
 * The approval an Auto call relied on, in words (D9): the owner's list, full access, a rule for
 * this conversation, or the approval its id names (as a card's foot names it, 核准 #…).
 */
export function basisText(basis: string): string {
  if (basis.startsWith("allowlist:")) return `自動核准（唯讀子指令 ${basis.slice(10)}）`;
  if (basis === "full_access") return "全面放行";
  if (basis.startsWith("tool:")) return "自動核准（你設定這個工具一律允許）";
  if (basis.startsWith("conversation:"))
    return `此對話皆允許（依 #${shortId(basis.slice("conversation:".length))}）`;
  return `自動核准（依 #${shortId(basis)}）`;
}

/** One line left in the thread where a decision was made (mobile-05). */
export interface RecordLine {
  readonly key: string;
  readonly icon: IconName;
  readonly text: string;
  readonly at?: number;
  /** Denied, ran out, cancelled: drawn in the faint colour. */
  readonly off: boolean;
  /** The call it was for, opened from the line. */
  readonly call?: ToolCall;
}

/** As the card said it: the script's action line, or the MCP tool's title. */
const actionOf = (a: WireApproval) =>
  a.action === "mcp_call" ? (a.title ?? `${a.server}/${a.tool}`) : (a.actionText ?? a.script);
const toolOf = (a: WireApproval) => (a.action === "mcp_call" ? a.tool : a.script);

/** 未執行刪除, but 未執行 bark-push: a Latin name is set apart by a space. */
const joined = (head: string, tail: string) =>
  `${head}${/^[\x21-\x7e]/.test(tail) ? " " : ""}${tail}`;

const DEFAULT_MINUTES = 10;

/** The card's wait in minutes, from when its call was written; 10 when that is not known. */
function minutes(a: WireApproval, call: ToolCall | undefined): number {
  if (call?.at === undefined) return DEFAULT_MINUTES;
  const m = Math.round((a.expiresAt - call.at) / 60_000);
  return m > 0 ? m : DEFAULT_MINUTES;
}

function cardLine(c: Card, call: ToolCall | undefined): RecordLine | undefined {
  const r = c.resolved;
  if (r === undefined) return undefined;
  const a = c.approval;
  const other = r.source === "other_device";
  const base = {
    key: `a${a.approvalId}`,
    ...(r.at === undefined ? {} : { at: r.at }),
    ...(call === undefined ? {} : { call }),
  };
  switch (r.state) {
    case "approved":
      return {
        ...base,
        icon: "shield-check",
        off: false,
        text: other ? `已由其他裝置核准執行 · ${actionOf(a)}` : `已核准並放行執行 · ${toolOf(a)}`,
      };
    case "denied":
      return {
        ...base,
        icon: "shield-x",
        off: true,
        text: joined(other ? "已由其他裝置拒絕，未執行" : "已拒絕，未執行", actionOf(a)),
      };
    case "expired":
      return {
        ...base,
        icon: "timer-off",
        off: true,
        // Ran out because the local end started again, not after its wait.
        text:
          r.restart === true ? "本機端重啟，未執行" : `${minutes(a, call)} 分鐘內沒有回應，未執行`,
      };
    case "cancelled":
      return { ...base, icon: "ban", off: true, text: "回合已中止，未執行" };
  }
}

/** A call's record from its result alone: after a reload the page has no card for it. */
function resultLine(call: ToolCall, result: ToolResult): RecordLine | undefined {
  const at = result.at ?? call.at;
  const base = { key: `r${call.callId}`, call, ...(at === undefined ? {} : { at }) };
  if (result.autoBasis !== undefined)
    return {
      ...base,
      icon: "shield-check",
      off: false,
      text: `已由${basisText(result.autoBasis)}執行${result.autoAction === undefined ? "" : ` · ${result.autoAction}`}`,
    };
  if (result.approved === true) {
    // As the card's own line said it (cardLine's toolOf): an MCP call by its tool alone.
    const tool = input(call)["tool"];
    const name = call.name === "mcp_call" && typeof tool === "string" ? tool : callName(call);
    return { ...base, icon: "shield-check", off: false, text: `已核准並放行執行 · ${name}` };
  }
  if (call.name === "ask_owner") {
    const title = toolTarget(call);
    if (result.status === "done")
      return { ...base, icon: "message", off: false, text: `已回覆：${title}` };
    if (result.status === "expired")
      return { ...base, icon: "timer-off", off: true, text: `沒有在時限內回答：${title}` };
    if (result.status === "cancelled")
      return { ...base, icon: "ban", off: true, text: `回合已中止，未回答：${title}` };
    return undefined;
  }
  switch (result.status) {
    case "denied":
      return {
        ...base,
        icon: "shield-x",
        off: true,
        text: joined("已拒絕，未執行", callName(call)),
      };
    case "expired":
      return {
        ...base,
        icon: "timer-off",
        off: true,
        text: `${DEFAULT_MINUTES} 分鐘內沒有回應，未執行`,
      };
    case "cancelled":
      return { ...base, icon: "ban", off: true, text: "回合已中止，未執行" };
    default:
      return undefined;
  }
}

function questionLine(q: QuestionCard, call: ToolCall | undefined): RecordLine | undefined {
  const r = q.resolved;
  if (r === undefined) return undefined;
  const title = q.question.title;
  const base = {
    key: `q${q.question.questionId}`,
    ...(r.at === undefined ? {} : { at: r.at }),
    ...(call === undefined ? {} : { call }),
  };
  if (r.state === "answered")
    return {
      ...base,
      icon: "message",
      off: false,
      text: r.source === "other_device" ? `已由其他裝置回答：${title}` : `已回覆：${title}`,
    };
  if (r.state === "expired")
    return { ...base, icon: "timer-off", off: true, text: `沒有在時限內回答：${title}` };
  return { ...base, icon: "ban", off: true, text: `回合已中止，未回答：${title}` };
}

/**
 * The records of the conversation's decided cards and questions, by the seq of the item each is
 * drawn after: its tool call, or for a card that names none (an older local end) the item that
 * was last when it came. A call the page saw no card for has its record from its result.
 */
export function recordsBySeq(
  items: readonly WireItem[],
  cards: readonly Card[],
  questions: readonly QuestionCard[],
  conv: string | undefined,
): Map<number, RecordLine[]> {
  const out = new Map<number, RecordLine[]>();
  const add = (seq: number, line: RecordLine | undefined) => {
    if (line !== undefined) out.set(seq, [...(out.get(seq) ?? []), line]);
  };
  const seqs = new Set(items.map((i) => i.seq));
  const results = new Map(
    items.filter((i): i is ToolResult => i.kind === "tool_result").map((i) => [i.callId, i]),
  );
  const mine = cards.filter((c) => c.approval.conv === conv && c.resolved !== undefined);
  const asked = questions.filter((q) => q.question.conv === conv && q.resolved !== undefined);
  for (const call of items) {
    if (call.kind !== "tool_call") continue;
    const own = mine.filter((c) => c.approval.callId === call.callId);
    const qs = asked.filter((q) => q.question.callId === call.callId);
    for (const c of own) add(call.seq, cardLine(c, call));
    for (const q of qs) add(call.seq, questionLine(q, call));
    const result = results.get(call.callId);
    if (own.length === 0 && qs.length === 0 && result !== undefined)
      add(call.seq, resultLine(call, result));
  }
  for (const c of mine)
    if (c.approval.callId === undefined && c.after !== undefined && seqs.has(c.after))
      add(c.after, cardLine(c, undefined));
  return out;
}

/** A call whose result is not known: it may have written before the local end stopped (D7.5). */
export interface Uncertain {
  readonly call: ToolCall;
  readonly mcp: boolean;
  readonly at?: number;
}

export function uncertainCalls(items: readonly WireItem[]): Uncertain[] {
  const calls = new Map(
    items.filter((i): i is ToolCall => i.kind === "tool_call").map((i) => [i.callId, i]),
  );
  return items.flatMap((r) => {
    if (r.kind !== "tool_result" || r.unknownWrite !== true) return [];
    const call = calls.get(r.callId);
    if (call === undefined) return [];
    const at = r.at ?? call.at;
    return [{ call, mcp: isMcp(call), ...(at === undefined ? {} : { at }) }];
  });
}

/** D7 第 5 點, word for word: what the box says and what its buttons send. */
export const UNCERTAIN = {
  script: {
    title: "本機中斷前已送出寫入請求",
    body: "無法確定對方是否已寫入。按「請模型重試」後，只有模型用完全相同的腳本與參數重送，才會沿用同一個識別鍵，而且一定先出核准卡；參數不同就是新的動作，用新的識別鍵。",
    action: "請模型重試（同參數沿用識別鍵）",
    send: "用完全相同的腳本與參數重試剛才結果不明的動作，不要改任何參數。",
  },
  mcp: {
    title: "本機中斷前已送出呼叫",
    body: "無法確定對方是否已執行。MCP 呼叫沒有識別鍵，再送一次可能重複寫入；請模型先查證目標的實際狀態。",
    action: "查詢狀態並從目前進度繼續",
    send: "先查證剛才結果不明的呼叫在對方實際有沒有生效，不要直接重送；查清楚後從目前的進度繼續。",
  },
  skip: { action: "略過並 Continue", send: "不要重試結果不明的動作，從目前的狀態繼續。" },
} as const;

export const CONTINUE_TEXT = "繼續";

/** What a waiting card or question in this turn holds up, for the process line. */
export function waitingText(
  calls: readonly ToolCall[],
  cards: readonly Card[],
  questions: readonly QuestionCard[],
  conv: string | undefined,
  running: boolean,
): { kind: "question" | "approval"; text: string; icon: IconName } | undefined {
  const ids = new Set(calls.map((c) => c.callId));
  const q = questions.find(
    (x) => x.question.conv === conv && x.resolved === undefined && ids.has(x.question.callId),
  );
  if (q !== undefined)
    return { kind: "question", text: `等待回覆：${q.question.title}`, icon: "message" };
  const c = cards.find(
    (x) =>
      x.approval.conv === conv &&
      x.resolved === undefined &&
      (x.approval.callId === undefined ? running : ids.has(x.approval.callId)),
  );
  return c === undefined
    ? undefined
    : { kind: "approval", text: `${toolOf(c.approval)}：等待核准`, icon: "note" };
}
