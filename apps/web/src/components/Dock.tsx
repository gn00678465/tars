import { Button } from "@base-ui/react/button";
import type { QuestionAnswer } from "@tars/protocol";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Card, QuestionCard as Question } from "../state.ts";
import { ApprovalCard, cardSubtitle, cardTitle, targetText } from "./ApprovalCard.tsx";
import { seen } from "./approval-risk.ts";
import "./dock.css";
import { Icon } from "./Icon.tsx";
import { QuestionCard } from "./QuestionCard.tsx";

/** One thing in the dock that waits for the owner. */
export type DockItem =
  | { kind: "approval"; id: string; conv: string; arrived: number; card: Card }
  | { kind: "question"; id: string; conv: string; arrived: number; card: Question };

/** What the dock shows, for App's decide and for the alert: whether it pages, and which card. */
export interface DockLayout {
  paged: boolean;
  shown?: string;
  /** The ids in the pager's order. */
  order: readonly string[];
}

/**
 * What waits in the dock, in the order it came: every approval still to be decided, from any
 * conversation, and the open conversation's questions still to be answered. A card without
 * `arrived` (none came yet with it) goes after those with one, in the order given.
 */
export function dockItems(
  cards: readonly Card[],
  questions: readonly Question[],
  conv: string | undefined,
): DockItem[] {
  const items: DockItem[] = [
    ...cards
      .filter((c) => c.resolved === undefined)
      .map((card) => ({
        kind: "approval" as const,
        id: card.approval.approvalId,
        conv: card.approval.conv,
        arrived: card.arrived ?? Number.MAX_SAFE_INTEGER,
        card,
      })),
    ...questions
      .filter((q) => q.resolved === undefined && q.question.conv === conv)
      .map((card) => ({
        kind: "question" as const,
        id: card.question.questionId,
        conv: card.question.conv,
        arrived: card.arrived,
        card,
      })),
  ];
  return items.sort((a, b) => a.arrived - b.arrived);
}

/** What the pager says of a card it changed to. */
function spoken(i: DockItem): string {
  if (i.kind === "question") return `需要回答：${seen(i.card.question.title)}`;
  const a = i.card.approval;
  const state =
    i.card.acked === true ? "等待結果" : i.card.deciding !== undefined ? "等待本機回應" : "待核准";
  return `${cardTitle(a)}，${cardSubtitle(a)}，${state}`;
}

/**
 * Above the composer, everything that waits for the owner (The Dock Rule): approvals from every
 * conversation, this one's questions. Decided or answered, a card leaves; the thread keeps the
 * record line.
 *
 * Two or more go one at a time behind a pager: only the one shown is in the page, so no other
 * card's button can be pressed, focused or clicked by a script. Only the arrows change which one
 * is shown; when the one shown goes (decided here or elsewhere, expired), the next one takes its
 * place, or the one before it when it was the last (C8). On a phone the cards from other
 * conversations fold into one bar with ×; folding changes no card.
 */
export function Dock(props: {
  /** dockItems(state.cards, state.questions, state.conv). */
  items: readonly DockItem[];
  /** The open conversation; a card from another one says where it is from. */
  conv: string | undefined;
  phone: boolean;
  /** A conversation's name, as the list has it. */
  titleOf: (conv: string) => string;
  /** The local end's clock now; undefined before its first status. */
  localNow: number | undefined;
  /** The page's clock, as an ack's time was taken. */
  pageNow: number;
  /** Why nothing can be sent now (offline); every card's controls are off while it is set. */
  blocked?: string;
  /** The approval that takes the focus, as App names it. */
  focus?: string;
  onDecide: (card: Card, decision: "approved" | "denied", scope?: "conversation") => void;
  onAnswer: (card: Question, answers: QuestionAnswer[]) => void;
  onJump: (conv: string) => void;
  /**
   * The card shown changed from another one (an arrow, or the one shown went): it was not read
   * yet, and App holds its decision as it holds another card's.
   */
  onShow?: (id: string) => void;
  /** After every render: what the dock shows now. */
  onLayout?: (layout: DockLayout) => void;
}) {
  const { items, conv, phone } = props;
  const cross = items.filter((i) => i.conv !== conv);
  const [collapsed, setCollapsed] = useState(false);
  const folded = phone && collapsed && cross.length > 0;
  useEffect(() => {
    // Nothing left to fold: the next card from elsewhere comes unfolded.
    if (collapsed && cross.length === 0) setCollapsed(false);
  }, [collapsed, cross.length]);
  const visible = folded ? items.filter((i) => i.conv === conv) : items;
  // The card chosen and its place: when it goes, the one now in that place is shown.
  const [pick, setPick] = useState<{ id: string; at: number }>();
  const shown =
    visible.find((i) => i.id === pick?.id) ?? visible[Math.min(pick?.at ?? 0, visible.length - 1)];
  const at = shown === undefined ? -1 : visible.indexOf(shown);
  const paged = visible.length > 1;
  useEffect(() => {
    if (shown === undefined) setPick(undefined);
    else if (pick?.id !== shown.id || pick.at !== at) setPick({ id: shown.id, at });
  }, [shown?.id, at]);
  const lastShown = useRef<string>(undefined);
  const [said, setSaid] = useState("");
  useEffect(() => {
    const before = lastShown.current;
    lastShown.current = shown?.id;
    if (shown === undefined || before === undefined || before === shown.id) return;
    props.onShow?.(shown.id);
    // Said once per card changed to, not again when a count changes (a card that comes is
    // announced by App).
    setSaid(`第 ${at + 1} 張，共 ${visible.length} 張：${spoken(shown)}`);
  }, [shown?.id]);
  useLayoutEffect(() => {
    props.onLayout?.({
      paged,
      order: visible.map((i) => i.id),
      ...(shown === undefined ? {} : { shown: shown.id }),
    });
  });

  const section = useRef<HTMLElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLButtonElement>(null);
  // The focus was in the dock, and what had it went: × folded the card shown, 檢視 unfolded it,
  // or a decision made elsewhere took the card shown away. It goes to the card shown, its box (no
  // button: a card put in another's place is held 1000 ms by App all the same), else to 檢視; not
  // to the page's body. Read before the change is committed.
  const hadFocus = useRef(false);
  hadFocus.current =
    typeof document !== "undefined" && section.current?.contains(document.activeElement) === true;
  useEffect(() => {
    const now = document.activeElement;
    if (!hadFocus.current || (now !== null && now !== document.body)) return;
    (box.current ?? view.current)?.focus({ preventScroll: true });
  });
  // Decided or answered here, the focus stays on that card: its buttons are off now, and Enter on
  // the card does nothing, where on another card's deny it would decide one not read.
  const sending =
    shown !== undefined &&
    (shown.card.acked === true ||
      (shown.kind === "approval"
        ? shown.card.deciding !== undefined
        : shown.card.answering !== undefined));
  useEffect(() => {
    if (!sending) return;
    const now = document.activeElement;
    if (now === null || now === document.body || section.current?.contains(now) === true)
      box.current?.focus({ preventScroll: true });
  }, [sending, shown?.id]);

  if (items.length === 0) return null;

  const arrow = (dir: "prev" | "next") => {
    const to = dir === "prev" ? at - 1 : at + 1;
    const item = visible[to];
    return (
      <Button
        className="icon-btn"
        disabled={item === undefined}
        // At the end it stays focusable, so the focus is not dropped on the page.
        focusableWhenDisabled
        aria-label={dir === "prev" ? "上一張" : "下一張"}
        onClick={() => {
          if (item !== undefined) setPick({ id: item.id, at: to });
        }}
      >
        <Icon name={dir === "prev" ? "back" : "chevron-right"} size={16} />
      </Button>
    );
  };
  const from = shown !== undefined && shown.conv !== conv;
  const nav = paged ? (
    <>
      {arrow("prev")}
      <span className="num">{`${at + 1}／${visible.length}`}</span>
      {arrow("next")}
    </>
  ) : null;
  const origin = from ? (
    <span className="label from">{`待核准，來自「${props.titleOf(shown.conv)}」`}</span>
  ) : null;
  const jump = from ? (
    <Button className="btn ghost slim" onClick={() => props.onJump(shown.conv)}>
      跳至該對話
    </Button>
  ) : null;
  // A phone pages with 44px arrows, and folds the other conversations' cards with ×; a desktop
  // has neither ×, nor arrows unless two or more wait (desktop-02).
  const head =
    !paged && !from ? undefined : phone ? (
      <>
        <div
          className="pager"
          role="group"
          aria-label={paged ? `第 ${at + 1} 張，共 ${visible.length} 張` : "來源"}
        >
          {nav}
          <span className="sp" />
          {jump}
          {from ? (
            <button
              type="button"
              className="icon-btn"
              aria-label="收合為通知條"
              onClick={() => setCollapsed(true)}
            >
              <Icon name="close" size={16} />
            </button>
          ) : null}
        </div>
        {origin}
      </>
    ) : (
      <div
        className="pager"
        role="group"
        aria-label={paged ? `第 ${at + 1} 張，共 ${visible.length} 張` : "來源"}
      >
        {nav}
        {origin}
        <span className="sp" />
        {jump}
      </div>
    );
  const [first] = cross;
  const bar =
    folded && first !== undefined ? (
      <div className="dock-bar">
        <span className="dot-w" aria-hidden="true" />
        <span className="what">
          <b>{`待核准（${cross.length}）`}</b>
          {`：來自「${props.titleOf(first.conv)}」`}
          {first.kind === "approval" ? ` · ${targetText(first.card.approval)}` : ""}
        </span>
        <Button className="btn slim" ref={view} onClick={() => setCollapsed(false)}>
          檢視
        </Button>
      </div>
    ) : null;
  const blocked = props.blocked === undefined ? {} : { blocked: props.blocked };
  return (
    <section
      ref={section}
      className={phone ? "dock phone" : "dock desk"}
      aria-label="待核准與待回答"
    >
      {bar}
      {shown === undefined ? null : (
        // One card in the page, in one frame that stays as the pager changes cards: the arrow
        // pressed keeps the focus, and the frame can hold it.
        <div className="card dock-page" ref={box} tabIndex={-1}>
          {head}
          {shown.kind === "approval" ? (
            <ApprovalCard
              key={shown.id}
              card={shown.card}
              localNow={props.localNow}
              pageNow={props.pageNow}
              phone={phone}
              focus={shown.id === props.focus}
              onDecide={(d, scope) => props.onDecide(shown.card, d, scope)}
              {...blocked}
            />
          ) : (
            <QuestionCard
              key={shown.id}
              card={shown.card}
              onAnswer={(answers) => props.onAnswer(shown.card, answers)}
              {...blocked}
            />
          )}
        </div>
      )}
      <div className="sr-only" aria-live="polite">
        {said}
      </div>
    </section>
  );
}
