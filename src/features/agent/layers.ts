// M3's layers 2–4 as text: the blocks tars puts around the owner's words and the tools' output.
// Pure: no files, no clock; the engine reads those and passes them in.
import { OUTPUT_LIMIT } from "../script/metadata.ts";
import { composeBootBlock, escapeTarsTags, type BootFile } from "../session/boot.ts";
import { clipToolResult, cutUtf8, utf8Bytes } from "./bytes.ts";
import type { WikiIndexBody } from "./types.ts";

const WEEKDAY: Readonly<Record<string, string>> = {
  Sun: "星期日",
  Mon: "星期一",
  Tue: "星期二",
  Wed: "星期三",
  Thu: "星期四",
  Fri: "星期五",
  Sat: "星期六",
};

interface Clock {
  readonly date: string;
  readonly minute: string;
  readonly second: string;
  readonly weekday: string;
  readonly offset: string;
}

function clock(at: Date, timeZone: string): Clock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    weekday: "short",
    timeZoneName: "longOffset",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";
  // ECMA-402 may write a zero offset as a bare "GMT".
  const offset = part("timeZoneName").replace(/^GMT/, "");
  const minute = `${part("hour")}:${part("minute")}`;
  return {
    date: `${part("year")}-${part("month")}-${part("day")}`,
    minute,
    second: `${minute}:${part("second")}`,
    weekday: WEEKDAY[part("weekday")] ?? part("weekday"),
    offset: offset === "" ? "+00:00" : offset,
  };
}

/** A message's time: when tars on this machine received it. */
export function tarsTime(at: Date, timeZone: string): string {
  const c = clock(at, timeZone);
  return `<tars-time>${c.date} ${c.minute} ${c.weekday} ${timeZone}（UTC${c.offset}）</tars-time>`;
}

/** A tool result's time, to the second. */
export function toolTime(at: Date, timeZone: string): string {
  const c = clock(at, timeZone);
  return `<tars-time kind="tool-done">${c.date} ${c.second} ${c.weekday} UTC${c.offset}</tars-time>`;
}

const changedAt = (at: Date, timeZone: string) => {
  const c = clock(at, timeZone);
  return `${c.date} ${c.minute}`;
};

export type StatusMode = "Manual" | "Auto" | "Full access（只對這個對話）";

export function tarsStatus(s: { via: "tty" | "remote"; mode: StatusMode }): string {
  const lines =
    s.via === "remote"
      ? ["入口：遠端網頁", "可用：ui_show、ask_owner、chart_show、dashboard_show"]
      : [
          "入口：終端",
          "不可用：ui_show、ask_owner、chart_show（只在遠端網頁能用）",
          "dashboard_show：回文字表格，不畫圖",
        ];
  return `<tars-status>\n${[...lines, `核准模式：${s.mode}`].join("\n")}\n</tars-status>`;
}

const CAPTURED_NOTE = `\n（已截斷：輸出超過程式每次執行的擷取上限 ${OUTPUT_LIMIT} 位元組，後段沒有讀到，原始長度不明）`;

/**
 * A tool result as it goes to the model, cut once to `limit`. A captured output was already cut
 * at the run's capture limit, so its length is unknown and the note never gives one.
 */
export function clipForModel(
  text: string,
  limit: number,
  captured: boolean,
): { text: string; truncated: boolean } {
  if (!captured) return clipToolResult(text, limit);
  return { text: cutUtf8(text, limit - utf8Bytes(CAPTURED_NOTE)) + CAPTURED_NOTE, truncated: true };
}

export type KnownSkill = {
  readonly name: string;
  readonly description: string;
};

/** An active MCP server as layer 2 lists it. */
export type KnownMcp = {
  readonly name: string;
  readonly summary: string;
};

/** The skill index, the MCP servers and MEMORY.md the model knows after a message. */
export type Known = {
  readonly skills: KnownSkill[];
  /** Absent in a known written before M4: no server was listed then. */
  readonly mcp?: KnownMcp[];
  readonly memorySha256: string;
};

export type BlockRole = "context" | "wiki" | "change" | "owner" | "status" | "time";

/** A tars.user entry's data; type aliases, so Pi takes them as JSON. */
export type TarsUserData = {
  readonly uiCall?: string;
  readonly wikiIndex?: { indexSha256: string; pages: number; listed: number };
  /** content 每個區塊的角色，長度與順序和 content 相同。 */
  readonly blocks: BlockRole[];
  /** 跳脫改到擁有者文字時才有：原文，給 items 用。 */
  readonly ownerText?: string;
  /** 放了 context 或 change 時才有：這則送出後模型知道的 skill 索引與 MEMORY.md。 */
  readonly known?: Known;
};

const byName = (a: KnownSkill, b: KnownSkill) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const skillLine = (s: KnownSkill) => escapeTarsTags(`${s.name}：${s.description}`);
const mcpByName = (a: KnownMcp, b: KnownMcp) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const mcpLine = (m: KnownMcp) => escapeTarsTags(`${m.name}：${m.summary}`);

export function contextBlock(
  skills: readonly KnownSkill[],
  mcp: readonly KnownMcp[],
  memory: BootFile,
): string {
  const lines = skills.toSorted(byName).map(skillLine);
  const servers = mcp.toSorted(mcpByName).map(mcpLine);
  return [
    "<tars-context>",
    "這是對話開始時的 skill 索引、可用的 MCP server 與擁有者記憶，由程式產生。之後有變動時，會另外附 <tars-change>。",
    "可用的 skills：",
    ...(lines.length === 0 ? ["（沒有）"] : lines),
    "可用的 MCP server（用 mcp_call 呼叫，工具清單用 mcp_list 看）：",
    ...(servers.length === 0 ? ["（沒有）"] : servers),
    `${composeBootBlock(memory)}</tars-context>`,
  ].join("\n");
}

/** What changed since `base`, or undefined when nothing did. */
export function changeBlock(
  base: Known,
  skills: readonly KnownSkill[],
  mcp: readonly KnownMcp[],
  memory: BootFile,
  at: Date,
  timeZone: string,
): string | undefined {
  const when = changedAt(at, timeZone);
  const was = new Map(base.skills.map((s) => [s.name, s.description]));
  const is = new Map(skills.map((s) => [s.name, s.description]));
  const sorted = skills.toSorted(byName);
  const added = sorted.filter((s) => !was.has(s.name)).map((s) => `新增：${skillLine(s)}`);
  const removed = base.skills
    .toSorted(byName)
    .filter((s) => !is.has(s.name))
    .map((s) => escapeTarsTags(`移除：${s.name}`));
  const described = sorted
    .filter((s) => was.has(s.name) && was.get(s.name) !== s.description)
    .map((s) => `說明改過：${skillLine(s)}`);
  const skillLines = [...added, ...removed, ...described];
  const wasMcp = new Map((base.mcp ?? []).map((m) => [m.name, m.summary]));
  const isMcp = new Map(mcp.map((m) => [m.name, m.summary]));
  const mcpSorted = mcp.toSorted(mcpByName);
  const mcpLines = [
    ...mcpSorted.filter((m) => !wasMcp.has(m.name)).map((m) => `新增：${mcpLine(m)}`),
    ...(base.mcp ?? [])
      .toSorted(mcpByName)
      .filter((m) => !isMcp.has(m.name))
      .map((m) => escapeTarsTags(`移除：${m.name}`)),
    ...mcpSorted
      .filter((m) => wasMcp.has(m.name) && wasMcp.get(m.name) !== m.summary)
      .map((m) => `說明改過：${mcpLine(m)}`),
  ];
  const parts: string[] = [];
  if (skillLines.length > 0) parts.push(`skills 索引在 ${when} 前改過。`, ...skillLines);
  if (mcpLines.length > 0) parts.push(`MCP server 在 ${when} 前改過。`, ...mcpLines);
  if (memory.sha256 !== base.memorySha256)
    parts.push(
      `MEMORY.md 在 ${when} 前改過（sha256 ${memory.sha256}）。下面是現在的全文，以這份為準：`,
      composeBootBlock(memory).replace(/\n$/, ""),
    );
  return parts.length === 0 ? undefined : `<tars-change>\n${parts.join("\n")}\n</tars-change>`;
}

/** The last `known` in a context view's entries: what the model knows at that point. */
export function knownFrom(
  entries: readonly { readonly kind: string; readonly data?: unknown }[],
): Known | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as { kind: string; data?: unknown };
    if (e.kind !== "tars.user") continue;
    const known = (e.data as { known?: Known } | undefined)?.known;
    if (known !== undefined) return known;
  }
  return undefined;
}

export interface InputParts {
  /** The owner's words as sent. */
  readonly text: string;
  readonly receivedAt: Date;
  readonly timeZone: string;
  readonly via: "tty" | "remote";
  readonly mode: StatusMode;
  readonly skills: readonly KnownSkill[];
  /** The active MCP servers, from deps.mcp.listed() each turn. */
  readonly mcp: readonly KnownMcp[];
  readonly memory: BootFile;
  /** knownFrom the conversation's context view; undefined puts the whole context in. */
  readonly base: Known | undefined;
  readonly wiki?: WikiIndexBody;
  readonly uiCall?: string;
}

/** A tars.user entry's content and data: layer 2 (context, change) and layer 4 (status, time). */
export function composeInput(p: InputParts): {
  content: { type: "text"; text: string }[];
  data: TarsUserData;
} {
  const blocks: [BlockRole, string][] = [];
  const known: Known = {
    skills: p.skills.map((s) => ({ name: s.name, description: s.description })),
    mcp: p.mcp.map((m) => ({ name: m.name, summary: m.summary })),
    memorySha256: p.memory.sha256,
  };
  const change =
    p.base === undefined
      ? undefined
      : changeBlock(p.base, p.skills, p.mcp, p.memory, p.receivedAt, p.timeZone);
  if (p.base === undefined) blocks.push(["context", contextBlock(p.skills, p.mcp, p.memory)]);
  if (p.wiki !== undefined) blocks.push(["wiki", p.wiki.text]);
  if (change !== undefined) blocks.push(["change", change]);
  const owner = escapeTarsTags(p.text);
  blocks.push(["owner", owner]);
  blocks.push(["status", tarsStatus({ via: p.via, mode: p.mode })]);
  blocks.push(["time", tarsTime(p.receivedAt, p.timeZone)]);
  const data: TarsUserData = {
    ...(p.uiCall === undefined ? {} : { uiCall: p.uiCall }),
    ...(p.wiki === undefined
      ? {}
      : {
          wikiIndex: {
            indexSha256: p.wiki.indexSha256,
            pages: p.wiki.pages,
            listed: p.wiki.listed,
          },
        }),
    blocks: blocks.map(([role]) => role),
    ...(owner === p.text ? {} : { ownerText: p.text }),
    ...(p.base === undefined || change !== undefined ? { known } : {}),
  };
  return { content: blocks.map(([, text]) => ({ type: "text" as const, text })), data };
}
