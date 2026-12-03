import type { WireConv } from "@tars/protocol";
import type { ReactNode } from "react";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { BrandMark, Icon } from "./Icon.tsx";
import { listTime } from "./time.ts";

const titleOf = (c: WireConv) => (c.title === "" ? "（沒有標題）" : c.title);

/**
 * The prototype's sidebar (ui_spec 5.1, 5.5): a fixed column on desktop that can fold, a drawer
 * from the left below 1024px (shadcn's sheet: it holds the focus and Esc or a press outside
 * closes it). The open conversation says 目前 in words, not by its shade alone.
 */
export function ConversationList(props: {
  convs: readonly WireConv[];
  /** conv.list.result has arrived at least once. */
  listed: boolean;
  /** The local end is offline: the list cannot be used. */
  offline: boolean;
  current: string | undefined;
  /** Conversations with an approval waiting. */
  waiting: ReadonlySet<string>;
  collapsed: boolean;
  /** Below 1024px: the list is a drawer, shown only while `drawerOpen`. */
  compact: boolean;
  drawerOpen: boolean;
  onOpen: (conv: string | undefined) => void;
  onCollapse: () => void;
  /** The page's clock, for 今天 and 昨天. */
  now: number;
  /** A model's short name for an entry: its label without the maker, else its id. */
  modelName: (provider: string, id: string) => string;
  /** The local end's certificate, as the prototype's footer tag; absent until it is known. */
  cert?: { readonly tone: string; readonly text: string };
  /** 對話／知識庫 under 新對話; absent while the local end offers no knowledge base. */
  tabs?: ReactNode;
  /** The knowledge base's pages, in place of the conversations while its tab is on. */
  wiki?: ReactNode;
  /** Opens the Plugin page; absent until the local end answered plugin.list. */
  onPlugin?: () => void;
  /**
   * Archiving, when the local end takes it: why a conversation cannot be archived now (the
   * action is off and says so), or undefined; and the action itself.
   */
  archive?: {
    readonly blocked: (conv: string) => string | undefined;
    readonly onArchive: (conv: string) => void;
  };
}) {
  // The parent may be past the list's 500: then it is named only as another conversation.
  const parentTitle = (id: string) => {
    const parent = props.convs.find((c) => c.id === id);
    return parent === undefined ? "另一個對話" : titleOf(parent);
  };
  const inner = (
    <>
      <div className="sidebar-header">
        <div className="brand-mark">
          <BrandMark />
          <span>TARS</span>
        </div>
        <button
          className="sg-icon-btn"
          type="button"
          aria-label="收合側邊欄"
          title="收合側邊欄"
          onClick={props.onCollapse}
        >
          <Icon name="sidebar" size={16} />
        </button>
      </div>
      <div className="sidebar-actions">
        <button
          className="sg-btn new-chat-btn"
          type="button"
          onClick={() => props.onOpen(undefined)}
        >
          <Icon name="plus" size={15} />
          <span>新對話</span>
        </button>
        {props.tabs}
      </div>
      {/* The knowledge base's view brings its own radio group and list: not inside this one. */}
      <div
        className="conv-list"
        {...(props.wiki === undefined || props.offline
          ? { role: "list", "aria-label": "歷史對話" }
          : {})}
      >
        {props.offline ? (
          <div className="conv-offline-box">
            <strong>本機端離線，無法載入歷史</strong>
            <span>對話與記憶只存於你的電腦。本機端重新連線後會自動同步。</span>
          </div>
        ) : props.wiki !== undefined ? (
          props.wiki
        ) : !props.listed ? (
          <div className="conv-skeleton" aria-label="載入對話列表中">
            <div className="skeleton-line" />
            <div className="skeleton-line" />
            <div className="skeleton-line" />
          </div>
        ) : (
          props.convs.map((c) => {
            const here = c.id === props.current;
            const why = props.archive?.blocked(c.id);
            return (
              <div
                className={
                  props.archive === undefined ? "conv-list-row" : "conv-list-row has-archive"
                }
                role="listitem"
                key={c.id}
              >
                <button
                  className={here ? "conv-item active" : "conv-item"}
                  type="button"
                  aria-current={here ? "true" : undefined}
                  title={titleOf(c)}
                  onClick={() => props.onOpen(c.id)}
                >
                  <div className="conv-title-row">
                    <span className="conv-title">{titleOf(c)}</span>
                    {here ? <span className="sg-tag active">目前</span> : null}
                    {props.waiting.has(c.id) ? <span className="sg-tag wait">待核准</span> : null}
                  </div>
                  <div className="conv-meta">
                    <span>{props.modelName(c.provider, c.model)}</span>
                    <span className="num">{listTime(c.updatedAt, props.now)}</span>
                  </div>
                  {c.forkOf === undefined ? null : (
                    <div className="conv-meta">
                      <span>分叉自「{parentTitle(c.forkOf)}」</span>
                    </div>
                  )}
                </button>
                {props.archive === undefined ? null : (
                  <button
                    className="conv-archive-btn"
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
        )}
      </div>
      {props.onPlugin === undefined ? null : (
        <div className="sidebar-plugin">
          <button className="sg-btn sg-btn-ghost" type="button" onClick={props.onPlugin}>
            <Icon name="layers" size={15} />
            <span>Plugin</span>
          </button>
        </div>
      )}
      {props.cert === undefined ? null : (
        <div className="sidebar-footer">
          {/* The page is not told the link host the prototype shows here. */}
          <span>本機端連線</span>
          <span className={props.cert.tone === "" ? "sg-tag" : `sg-tag ${props.cert.tone}`}>
            {props.cert.text}
          </span>
        </div>
      )}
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
        {/* Kept in the page closed, off its left edge as before, and inert there: Tab and a
            screen reader skip it, while its shadow still edges the screen. */}
        <SheetContent
          side="left"
          showCloseButton={false}
          keepMounted
          inert={!props.drawerOpen}
          className={props.drawerOpen ? "sidebar mobile-open" : "sidebar"}
          aria-label="對話列表"
          render={<aside />}
        >
          {inner}
        </SheetContent>
      </Sheet>
    );
  return (
    <aside className={props.collapsed ? "sidebar collapsed" : "sidebar"} aria-label="對話列表">
      {inner}
    </aside>
  );
}
