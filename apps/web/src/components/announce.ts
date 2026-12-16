import type { WireApproval } from "@tars/protocol";
import { useEffect, useRef, useState } from "react";
import { EFFECTS, MCP_REASONS, seen } from "./approval-risk.ts";
import type { DockItem, DockLayout } from "./Dock.tsx";

type ScriptCard = Extract<WireApproval, { action: "run_script" }>;
type McpCard = Extract<WireApproval, { action: "mcp_call" }>;

const mcpWhat = (a: McpCard) =>
  `呼叫 MCP 工具 ${seen(a.server)}/${seen(a.tool)}，${a.reasons.map((r) => MCP_REASONS[r]).join("、")}`;

function scriptWhat(a: ScriptCard): string {
  const hosts = a.domains.map((d) => (d === "*" ? "任意主機" : d)).join("、");
  // As the prototype: a space before a host name, none before Chinese.
  const where =
    a.domains.length === 0 ? "不連線" : `連線${hosts.startsWith("任意主機") ? "" : " "}${hosts}`;
  return `${a.actionText === undefined ? "" : `${seen(a.actionText)}：`}執行腳本 ${a.script}，影響${EFFECTS[a.effects] ?? a.effects}，${where}`;
}

/** A card's action as said aloud: the script, its effect and where it connects, or the MCP call. */
export const approvalWhat = (a: WireApproval) =>
  a.action === "mcp_call" ? mcpWhat(a) : scriptWhat(a);

/** Where a card that came is, when the pager shows another one. */
export interface Paged {
  at: number;
  of: number;
  way: "上" | "下";
}

/**
 * What a screen reader says when one card comes to wait (the prototype's approval-live-alert):
 * the fields an owner decides on first. Behind the pager and not the card shown, where it is: the
 * focus is in the card shown, so the text names no button.
 */
export function announceText(a: WireApproval, paged?: Paged): string {
  const what = approvalWhat(a);
  if (paged !== undefined)
    return `另有一張待核准（第 ${paged.at} 張，共 ${paged.of} 張）：${what}。按${paged.way}一張查看。`;
  return `需要核准：${what}。預設焦點在拒絕按鈕。`;
}

/**
 * One sentence for what came in one task (C8): a second alert at once would cut the first off,
 * so the cards are said together. One approval alone is said as announceText says it.
 */
export function arrivalText(batch: readonly DockItem[], paged?: Paged): string {
  const approvals = batch.flatMap((i) => (i.kind === "approval" ? [i.card.approval] : []));
  const titles = batch.flatMap((i) => (i.kind === "question" ? [i.card.question.title] : []));
  const [only] = approvals;
  if (only !== undefined && approvals.length === 1 && titles.length === 0)
    return announceText(only, paged);
  const parts: string[] = [];
  if (approvals.length === 1 && only !== undefined) parts.push(`需要核准：${approvalWhat(only)}。`);
  if (approvals.length > 1)
    parts.push(`需要核准 ${approvals.length} 張：${approvals.map(approvalWhat).join("；")}。`);
  if (titles.length > 0) parts.push(`需要回答：${titles.map(seen).join("；")}。`);
  if (approvals.length > 0) parts.push("預設焦點在拒絕按鈕。");
  return parts.join("");
}

/**
 * The alert's text for what waits in the dock: each card once, when it comes (a resend after a
 * reconnect is not new), those that came in one task in one sentence. `layout` is the dock's as
 * Dock last reported it, read when the sentence is made, so a card behind the pager is said to be.
 */
export function useAnnounce(
  items: readonly DockItem[],
  layout: () => DockLayout | undefined,
): string {
  const said = useRef(new Set<string>());
  const queue = useRef<DockItem[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const where = useRef(layout);
  const [text, setText] = useState("");
  useEffect(() => {
    where.current = layout;
  });
  useEffect(() => {
    const fresh = items.filter((i) => !said.current.has(i.id));
    for (const i of fresh) said.current.add(i.id);
    if (items.length === 0) {
      clearTimeout(timer.current);
      timer.current = undefined;
      queue.current = [];
      setText("");
      return;
    }
    if (fresh.length === 0) return;
    queue.current.push(...fresh);
    // Whatever else comes in this task joins the sentence.
    timer.current ??= setTimeout(() => {
      timer.current = undefined;
      const batch = queue.current;
      queue.current = [];
      setText(arrivalText(batch, pagedOf(batch, where.current())));
    }, 0);
  }, [items]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return text;
}

function pagedOf(batch: readonly DockItem[], l: DockLayout | undefined): Paged | undefined {
  const [one] = batch;
  if (batch.length !== 1 || one === undefined || l === undefined || !l.paged) return undefined;
  if (l.shown === one.id) return undefined;
  const at = l.order.indexOf(one.id);
  if (at < 0) return undefined;
  return {
    at: at + 1,
    of: l.order.length,
    way: at > l.order.indexOf(l.shown ?? "") ? "下" : "上",
  };
}
