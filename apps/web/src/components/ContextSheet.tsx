import { COMPACT_FOCUS_CHARS, type WireContext } from "@tars/protocol";
import { type Ref, type RefObject, useState } from "react";
import { about, contextPct } from "../state.ts";
import { Panel } from "./Panel.tsx";
import { timeText } from "./time.ts";
import "./composer.css";

const share = (ratio: number) => `${Math.round(ratio * 100)}%`;

/** Tokens as the prototype says them: 68k, 1M. */
export const tokens = (n: number) =>
  n >= 1_000_000
    ? `${Number((n / 1_000_000).toFixed(1))}M`
    : n >= 1000
      ? `${Math.round(n / 1000)}k`
      : String(n);

/** The ring's and the bar's state: past the local end's warn or stop line it says so in warn. */
const toneOf = (c: WireContext) => {
  const ratio = c.contextUsed / c.contextLimit;
  return ratio >= c.stopRatio ? "error" : ratio >= c.warnRatio ? "warn" : "";
};

const R = 8;
const CIRC = 2 * Math.PI * R;

/**
 * The composer toolbar's ring (mobile-09, desktop-01): the share of the context used, drawn with
 * SVG attributes (CSP). It opens the Context sheet.
 */
export function ContextRing(props: {
  context: WireContext;
  onOpen: () => void;
  /** Whether the Context sheet is open. */
  open: boolean;
  ref?: Ref<HTMLButtonElement>;
}) {
  const c = props.context;
  const pct = Math.min(100, contextPct(c) ?? 0);
  return (
    <button
      ref={props.ref}
      className="ring"
      type="button"
      aria-label={`Context 已用 ${about(c)}${pct}%`}
      aria-haspopup="dialog"
      aria-expanded={props.open}
      onClick={props.onOpen}
    >
      <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
        <circle className="track" cx="10" cy="10" r={R} />
        <circle
          className={`fill ${toneOf(c)}`.trim()}
          cx="10"
          cy="10"
          r={R}
          strokeDasharray={`${((CIRC * pct) / 100).toFixed(1)} ${CIRC.toFixed(1)}`}
          transform="rotate(-90 10 10)"
        />
      </svg>
    </button>
  );
}

/**
 * Context (mobile-09): the context used of the window, and compaction now. The prototype's split
 * by layer is not drawn: the local end does not measure it. Compaction bills one model request.
 */
export function ContextSheet(props: {
  context: WireContext;
  /** Why a compaction cannot start now (a turn runs, offline); the button is off while set. */
  blocked: string | undefined;
  /** What to keep, as typed after /compact. */
  focus?: string;
  onCompact: (focus: string | undefined) => void;
  onClose: () => void;
  phone: boolean;
  /** The ring in the composer: on a wider screen the sheet rises from it. */
  at?: RefObject<HTMLButtonElement | null>;
}) {
  const [focus, setFocus] = useState(props.focus ?? "");
  const c = props.context;
  const pct = contextPct(c) ?? 0;
  const long = focus.trim().length > COMPACT_FOCUS_CHARS;
  const why =
    props.blocked ??
    (long
      ? `要保留的說明最多 ${COMPACT_FOCUS_CHARS} 字，目前 ${focus.trim().length} 字`
      : undefined);
  return (
    <Panel
      phone={props.phone}
      {...(props.at === undefined ? {} : { at: { ref: props.at, side: "top" as const } })}
      title="Context"
      titleId="context-title"
      onClose={props.onClose}
      foot={
        <div className="run-menu compact-acts">
          {why === undefined ? null : (
            <p className="note" role="status">
              {why}
            </p>
          )}
          <button
            className="btn"
            type="button"
            disabled={why !== undefined}
            onClick={() => props.onCompact(focus.trim() === "" ? undefined : focus.trim())}
          >
            壓縮對話
          </button>
        </div>
      }
    >
      <div className="run-menu context-menu">
        <p className="used">
          <b>
            {about(c)}
            {tokens(c.contextUsed)}
          </b>
          <span className="t-mid">
            {" "}
            ／ {tokens(c.contextLimit)} · {pct}%
          </span>
        </p>
        <svg
          className="meter"
          viewBox="0 0 100 8"
          preserveAspectRatio="none"
          role="progressbar"
          aria-label="Context 用量"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.min(100, pct)}
        >
          <rect className="track" width="100" height="8" rx="4" />
          <rect
            className={`fill ${toneOf(c)}`.trim()}
            width={Math.min(100, pct)}
            height="8"
            rx="4"
          />
        </svg>
        <dl className="facts-dl">
          {c.estimated === true ? (
            <div>
              <dt>估計</dt>
              <dd>壓縮後的估計，下一則訊息後更新</dd>
            </div>
          ) : null}
          <div>
            <dt>上回合快取命中</dt>
            <dd>{c.cacheHitPct === undefined ? "還沒有回合" : `${c.cacheHitPct}%`}</dd>
          </div>
          <div>
            <dt>上次壓縮</dt>
            <dd>
              {c.lastCompactedAt === undefined ? "還沒有壓縮過" : timeText(c.lastCompactedAt)}
            </dd>
          </div>
          <div>
            <dt>門檻</dt>
            <dd>
              {c.autoCompact ? `${share(c.compactRatio)} 自動壓縮` : "自動壓縮關閉"} ·{" "}
              {share(c.stopRatio)} 硬停
            </dd>
          </div>
        </dl>
        <label className="focus-field">
          <span className="note">要特別保留什麼（選填）</span>
          <input
            type="text"
            aria-invalid={long}
            placeholder="例如：保留備份快照日期與磁碟容量數字"
            value={focus}
            onChange={(e) => setFocus(e.target.value)}
          />
        </label>
      </div>
    </Panel>
  );
}
