import { type ReactNode, type RefObject, useEffect, useId, useRef } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Icon, type IconName } from "../Icon.tsx";
import "../plugin/plugin.css";
import "./settings.css";

/** ☰ where the sidebar is not shown. */
export interface Shell {
  readonly phone: boolean;
  readonly onMenu?: () => void;
}

export function Page(props: {
  shell: Shell;
  title: string;
  sub?: string;
  /** Drawn in the column instead of the bar: the title is then only the page's name. */
  headless?: boolean;
  onBack?: () => void;
  right?: ReactNode;
  children: ReactNode;
}) {
  const { phone, onMenu } = props.shell;
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const drilled = props.onBack !== undefined;
  // The press that led here often took its own button away with it.
  useEffect(() => {
    if (drilled || document.activeElement === document.body)
      heading.current?.focus({ preventScroll: true });
  }, [drilled]);
  return (
    <main className={phone ? "mcp-page set-page phone" : "mcp-page set-page"} aria-labelledby={id}>
      <header className="mcp-top">
        {onMenu === undefined ? null : (
          <button className="icon-btn" type="button" aria-label="展開對話列表" onClick={onMenu}>
            <Icon name="menu" size={20} />
          </button>
        )}
        {props.onBack === undefined ? null : <Back label="設定" onClick={props.onBack} />}
        <div className={props.headless === true ? "sr-only" : "mcp-title"}>
          <h1 id={id} ref={heading} tabIndex={-1}>
            {props.title}
          </h1>
          {props.sub === undefined || phone ? null : <p>{props.sub}</p>}
        </div>
        {props.right === undefined ? null : <div className="set-right">{props.right}</div>}
      </header>
      <div className="mcp-scroll">
        <div className="mcp-col">{props.children}</div>
      </div>
    </main>
  );
}

function Back(props: { label: string; onClick: () => void }) {
  return (
    <button
      className="set-back"
      type="button"
      aria-label={`回到${props.label}`}
      onClick={props.onClick}
    >
      <Icon name="arrow-left" size={16} />
      <span>{props.label}</span>
    </button>
  );
}

export function Section(props: { title: string; right?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section className="set-section" aria-labelledby={id}>
      <div className="set-sec">
        <h2 id={id}>{props.title}</h2>
        {props.right}
      </div>
      {props.children}
    </section>
  );
}

export function RowButton(props: {
  icon?: IconName;
  badge?: string;
  name: ReactNode;
  value?: ReactNode;
  plain?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}) {
  return (
    <button className="set-row" type="button" disabled={props.disabled} onClick={props.onClick}>
      {props.icon === undefined && props.badge === undefined ? null : (
        <span className="set-ic" aria-hidden="true">
          {props.icon === undefined ? props.badge : <Icon name={props.icon} size={16} />}
        </span>
      )}
      <span className="set-name">{props.name}</span>
      {props.value === undefined ? null : <span className="set-value">{props.value}</span>}
      {props.plain === true ? null : <Icon name="chevron-right" size={16} className="set-chev" />}
    </button>
  );
}

export function Switch(props: {
  label: string;
  on: boolean;
  disabled?: boolean;
  /** Takes no press for now, and keeps the keyboard where it is. */
  waiting?: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <button
      className="set-switch"
      type="button"
      role="switch"
      aria-checked={props.on}
      aria-label={props.label}
      disabled={props.disabled}
      aria-disabled={props.waiting === true ? true : undefined}
      onClick={() => (props.waiting === true ? undefined : props.onChange(!props.on))}
    >
      <span aria-hidden="true" />
    </button>
  );
}

export function SearchField(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="set-search">
      <Icon name="search" size={16} />
      <input
        className="mcp-input"
        type="search"
        aria-label={props.label}
        placeholder={props.label}
        autoComplete="off"
        spellCheck={false}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
      />
      {props.value === "" ? null : (
        <button
          className="mcp-icon-btn"
          type="button"
          aria-label="清除搜尋"
          onClick={() => props.onChange("")}
        >
          <Icon name="close" size={14} />
        </button>
      )}
    </div>
  );
}

export type Tone = "busy" | "ok" | "warn";

export function StatusLine(props: { tone: Tone; children: ReactNode }) {
  return (
    <div className={`set-status ${props.tone}`}>
      <span
        className={props.tone === "ok" ? "dot" : props.tone === "warn" ? "dot off" : "dot idle"}
        aria-hidden="true"
      />
      <span>{props.children}</span>
    </div>
  );
}

/** A dialog over the page; on a phone a sheet from the bottom, or the whole screen (`full`). */
export function Modal(props: {
  phone: boolean;
  title: string;
  sub?: string;
  full?: boolean;
  initialFocus?: RefObject<HTMLElement | null>;
  onBack?: () => void;
  /** The list this was opened from, named on a way back that closes the dialog. */
  from?: string;
  onClose: () => void;
  foot?: ReactNode;
  children: ReactNode;
}) {
  const kind = props.phone ? (props.full === true ? " phone full" : " phone sheet") : "";
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : props.onClose())}>
      <DialogContent
        showCloseButton={false}
        className={`set-modal${kind}`}
        initialFocus={props.initialFocus ?? true}
      >
        <div className="set-modal-head">
          {props.from === undefined ? null : <Back label={props.from} onClick={props.onClose} />}
          {props.onBack === undefined ? null : (
            <button
              className="mcp-icon-btn"
              type="button"
              aria-label="返回上一步"
              onClick={props.onBack}
            >
              <Icon name="arrow-left" size={18} />
            </button>
          )}
          <div className="set-modal-title">
            <DialogTitle>{props.title}</DialogTitle>
            {props.sub === undefined ? null : <p>{props.sub}</p>}
          </div>
          <button className="mcp-icon-btn" type="button" aria-label="關閉" onClick={props.onClose}>
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className="set-modal-body">{props.children}</div>
        {props.foot === undefined ? null : <div className="set-modal-foot">{props.foot}</div>}
      </DialogContent>
    </Dialog>
  );
}

/** Says whether the component was unmounted meanwhile. */
export function useGone(): () => boolean {
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);
  return () => gone.current;
}

export const includes = (query: string, ...texts: readonly string[]): boolean => {
  const q = query.trim().toLowerCase();
  return q === "" || texts.some((t) => t.toLowerCase().includes(q));
};
