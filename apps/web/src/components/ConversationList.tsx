import type { WireConv, WireStatus } from "@tars/protocol";
import { type ReactNode, useId, useState } from "react";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { Icon } from "./Icon.tsx";
import { monthSpendText, REACH_TEXT, type Reach, reachDot } from "./StatusBar.tsx";
import { TarsMark } from "./TarsMark.tsx";
import "./shell.css";

const titleOf = (c: WireConv) => (c.title === "" ? "（沒有標題）" : c.title);

/** What a conversation waits on: an approval wins over a question when both do. */
export type Waiting = "approval" | "question";

/** The screen the workspace shows, for the navigation's current item. */
export type SideView = "chat" | "wiki" | "mcp" | "plugins" | "scripts" | "effects";

const PEND: Record<Waiting, string> = { approval: "待核准", question: "待回答" };

/**
 * The sidebar (mobile-10, desktop-01): a 272px column on desktop that can fold, a drawer from the
 * left below 1024px (shadcn's sheet: it holds the focus, Esc or a press outside closes it).
 * Navigation, then the recent conversations or, on the knowledge base, its pages; the foot says
 * whether the local end is there and this month's spending.
 */
export function Sidebar(props: {
  convs: readonly WireConv[];
  /** conv.list.result has arrived at least once. */
  listed: boolean;
  /** The relay says the local end is offline: the list cannot be used. */
  offline: boolean;
  current: string | undefined;
  /** Conversations with a card waiting, by id. */
  waiting: Readonly<Record<string, Waiting>>;
  view: SideView;
  collapsed: boolean;
  /** Below 1024px: the sidebar is a drawer, shown only while `drawerOpen`. */
  compact: boolean;
  drawerOpen: boolean;
  onOpen: (conv: string) => void;
  onNew: () => void;
  /** Knowledge; absent while the local end offers no knowledge base. */
  onWiki?: () => void;
  /** MCP 設定; absent until the local end answered plugin.list. */
  onMcp?: () => void;
  /** Plugin, with how many are built in; absent until the local end answered plugin.list. */
  plugins?: { readonly count: number; readonly onOpen: () => void };
  /** 入庫核可, with how many wait for it; absent while the local end offers none. */
  scripts?: { readonly count: number; readonly onOpen: () => void };
  /** 特效設定: kept in this browser, so there whether or not the local end is. */
  onEffects: () => void;
  /** Folds the column, or closes the drawer. */
  onCollapse: () => void;
  reach: Reach;
  /** 往返延遲 in ms; absent until measured, and then not drawn. */
  rtt?: number;
  status: WireStatus | undefined;
  /** The knowledge base's pages, in place of the conversations while it is shown. */
  wiki?: ReactNode;
  /** With `wiki`: back to the conversation the page had open, or to a new one. */
  onBack?: () => void;
  /**
   * Archiving, when the local end takes it: why a conversation cannot be archived now (the
   * action is off and says so), or undefined; and the action itself.
   */
  archive?: {
    readonly blocked: (conv: string) => string | undefined;
    readonly onArchive: (conv: string) => void;
  };
}) {
  const [recentOpen, setRecentOpen] = useState(true);
  const listId = useId();
  const name = props.wiki === undefined ? "對話列表" : "知識庫";
  const item = (on: boolean, sub: boolean) => `nav-item${sub ? " sub" : ""}${on ? " on" : ""}`;
  const newOn = props.view === "chat" && props.current === undefined;
  const spend = monthSpendText(props.status);
  const recent = !props.listed ? (
    <div className="skeleton" aria-label="載入對話列表中">
      <span />
      <span />
      <span />
    </div>
  ) : (
    props.convs.map((c) => {
      const here = c.id === props.current;
      const why = props.archive?.blocked(c.id);
      const waits = props.waiting[c.id];
      return (
        <div
          className={props.archive === undefined ? "row" : "row has-archive"}
          role="listitem"
          key={c.id}
        >
          <button
            className={here ? "conv on" : "conv"}
            type="button"
            aria-current={here ? "true" : undefined}
            title={titleOf(c)}
            onClick={() => props.onOpen(c.id)}
          >
            <b>{titleOf(c)}</b>
            {waits === undefined ? null : <span className="pend">{PEND[waits]}</span>}
          </button>
          {props.archive === undefined ? null : (
            <button
              className="icon-btn archive"
              type="button"
              aria-label={`封存「${titleOf(c)}」`}
              title={why ?? "封存"}
              disabled={why !== undefined}
              onClick={() => props.archive?.onArchive(c.id)}
            >
              <Icon name="archive" size={16} />
            </button>
          )}
        </div>
      );
    })
  );
  const inner = (
    <>
      <div className="head">
        <span className="brand">
          <TarsMark pose="still" />
          TARS
        </span>
        <button
          className="icon-btn"
          type="button"
          aria-label={props.compact ? "關閉選單" : "收合側邊欄"}
          onClick={props.onCollapse}
        >
          <Icon name={props.compact ? "close" : "sidebar"} size={props.compact ? 18 : 16} />
        </button>
      </div>
      <nav className="nav" aria-label="主要導覽">
        <button
          className={item(newOn, false)}
          type="button"
          aria-current={newOn ? "page" : undefined}
          onClick={props.onNew}
        >
          <Icon name="plus" size={16} />
          <span>新對話</span>
        </button>
        {props.onWiki === undefined ? null : (
          <button
            className={item(props.view === "wiki", true)}
            type="button"
            aria-current={props.view === "wiki" ? "page" : undefined}
            onClick={props.onWiki}
          >
            <Icon name="book" size={16} />
            <span>Knowledge</span>
          </button>
        )}
        {props.onMcp === undefined ? null : (
          <button
            className={item(props.view === "mcp", true)}
            type="button"
            aria-current={props.view === "mcp" ? "page" : undefined}
            onClick={props.onMcp}
          >
            <Icon name="settings" size={16} />
            <span>MCP 設定</span>
          </button>
        )}
        {props.plugins === undefined ? null : (
          <button
            className={item(props.view === "plugins", true)}
            type="button"
            aria-current={props.view === "plugins" ? "page" : undefined}
            onClick={props.plugins.onOpen}
          >
            <Icon name="puzzle" size={16} />
            <span>Plugin</span>
            <span className="nav-count">{props.plugins.count}</span>
          </button>
        )}
        {props.scripts === undefined ? null : (
          <button
            className={item(props.view === "scripts", true)}
            type="button"
            aria-current={props.view === "scripts" ? "page" : undefined}
            onClick={props.scripts.onOpen}
          >
            <Icon name="shield" size={16} />
            <span>待核可腳本</span>
            <span className="nav-count">{props.scripts.count}</span>
          </button>
        )}
        <button
          className={item(props.view === "effects", true)}
          type="button"
          aria-current={props.view === "effects" ? "page" : undefined}
          onClick={props.onEffects}
        >
          <Icon name="zap" size={16} />
          <span>特效設定</span>
        </button>
      </nav>
      {props.offline ? (
        <div className="offline-box">
          <strong>本機端離線，無法載入歷史</strong>
          <span>對話與記憶只存於你的電腦。本機端重新連線後會自動同步。</span>
        </div>
      ) : props.wiki !== undefined ? (
        // The knowledge base's view brings its own radio group and list.
        <div className="wiki-side">
          {props.onBack === undefined ? null : (
            <button className="nav-item sub" type="button" onClick={props.onBack}>
              <Icon name="back" size={16} />
              <span>回到對話</span>
            </button>
          )}
          {props.wiki}
        </div>
      ) : (
        <>
          <button
            className="sec-hd"
            type="button"
            aria-expanded={recentOpen}
            aria-controls={listId}
            onClick={() => setRecentOpen((o) => !o)}
          >
            <span>最近項目</span>
            <Icon name="chevron" size={14} />
          </button>
          <div className="list" id={listId} role="list" aria-label="最近項目" hidden={!recentOpen}>
            {recent}
          </div>
        </>
      )}
      <div className="foot2">
        <span>
          <span className={reachDot(props.reach)} aria-hidden="true" />
          {REACH_TEXT[props.reach]}
          {props.reach === "online" && props.rtt !== undefined
            ? ` · 延遲 ${Math.round(props.rtt)} ms`
            : null}
        </span>
        {spend === undefined ? null : <span>{spend}</span>}
      </div>
    </>
  );
  if (props.compact)
    return (
      <Sheet
        open={props.drawerOpen}
        onOpenChange={(open) => {
          if (!open) props.onCollapse();
        }}
      >
        <SheetContent
          side="left"
          showCloseButton={false}
          className="side-bar drawer"
          aria-label={name}
          render={<aside />}
        >
          {inner}
        </SheetContent>
      </Sheet>
    );
  if (props.collapsed) return null;
  return (
    <aside className="side-bar" aria-label={name}>
      {inner}
    </aside>
  );
}
