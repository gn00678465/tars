import { Button } from "@base-ui/react/button";
import type { WireApproval } from "@tars/protocol";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { Card } from "../state.ts";
import {
  ANY_HOST,
  EFFECTS,
  MCP_REASONS,
  RISK_TEXT,
  riskOf,
  seen,
  targetsOf,
} from "./approval-risk.ts";
import "./dock.css";
import { Icon } from "./Icon.tsx";
import { mmss, shortId, timeText } from "./time.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";

type ScriptCard = Extract<WireApproval, { action: "run_script" }>;
type McpCard = Extract<WireApproval, { action: "mcp_call" }>;

/** How long a card waits (ui_spec 5.4): the bar's whole length. */
const WAIT_MS = 10 * 60_000;

/** How long after the ack a missing result is said to be missing (the protocol cannot ask). */
const RESULT_MS = 15_000;

const RISK_CLASS = { high: "risk hi", medium: "risk", low: "risk lo" } as const;

/**
 * One argument as the script receives it: quoted, so its ends, an empty one and inner spaces
 * show (A13: the card is what runs).
 */
const argText = (arg: string) => seen(JSON.stringify(arg));

/**
 * The card's title (M5 story 4): a script's own words, fixed when it went in, never the model's:
 * its card line for this call, else its summary, else the action's name. An MCP call has the
 * server's title for the tool.
 */
export function cardTitle(a: WireApproval): string {
  if (a.action === "mcp_call") return a.title === undefined ? "呼叫 MCP 工具" : seen(a.title);
  const words = a.actionText ?? a.summary.trim();
  return words === "" ? `執行腳本 ${a.script}` : seen(words);
}

/** Under the title: which server and tool, or which script at which version. */
export const cardSubtitle = (a: WireApproval) =>
  a.action === "mcp_call" ? `${seen(a.server)} · ${seen(a.tool)}` : `${a.script} @ ${a.version}`;

/** The summary's 目標 as one line of text, for the dock's bar. */
export function targetText(a: WireApproval): string {
  const all = targetsOf(a);
  return all.length === 0 ? "不連線" : all.join("、");
}

/**
 * The approval card in the dock (mobile-03, 04, 04b; desktop-01): what is asked, the grounds of
 * its risk on one line, 細節 closed, the time left, then deny before approve. Deny has the focus;
 * no key decides alone (A14). Decided, the dock drops the card and the thread keeps a record
 * line; the dock draws the frame and the pager around it.
 */
export function ApprovalCard(props: {
  card: Card;
  /** The local end's clock now; undefined before its first status. */
  localNow: number | undefined;
  /** scope: approved for this conversation too (M5-D9), offered only on an allowConversation card. */
  onDecide: (decision: "approved" | "denied", scope?: "conversation") => void;
  /** Phone: the two buttons share the width at 44px; else they sit right at 36px. */
  phone: boolean;
  /** Why a decision cannot be sent now (offline); the buttons are off while it is set. */
  blocked?: string;
  /** Takes the focus when this becomes true; false for all but the card App names. */
  focus?: boolean;
  /** The page's clock, as the ack's time was taken. */
  pageNow?: number;
}) {
  const { approval: a, deciding, resolved } = props.card;
  // Acked but not resolved yet: the local end has the decision, a second one must not go.
  const waiting = resolved === undefined && props.card.acked === true;
  const off =
    resolved !== undefined || deciding !== undefined || waiting || props.blocked !== undefined;
  // A decision once sent may have been taken until the result says otherwise: only it may go
  // again, never the other one, and with the scope it went with.
  const only = resolved === undefined ? props.card.choice : undefined;
  const missing =
    waiting &&
    props.card.ackedAt !== undefined &&
    props.pageNow !== undefined &&
    props.pageNow - props.card.ackedAt > RESULT_MS;
  const deny = useRef<HTMLButtonElement>(null);
  // Only the card App names gets the focus, each time it is named, and not from someone typing.
  // Without scrolling: the dock is always in sight above the composer.
  useEffect(() => {
    if (props.focus === false) return;
    if (document.activeElement?.closest(".composer") != null) return;
    deny.current?.focus({ preventScroll: true });
  }, [props.focus]);
  const left = props.localNow === undefined ? undefined : a.expiresAt - props.localNow;
  const risk = riskOf(a);
  const mcp = a.action === "mcp_call";
  // Approving a high-risk call is in the warning colour, as a script writing outside is.
  const external = mcp ? risk === "high" : a.effects === "external-write";
  const [tone, status] = waiting
    ? ["", "等待結果…"]
    : deciding === undefined
      ? ["wait", "待核准"]
      : ["", "送出決定中…"];
  // Whose words the title is: a summary that reads like a verdict (低風險、只讀) is then not
  // taken for the card's own badge.
  const label =
    !mcp && a.actionText === undefined && a.summary.trim() !== "" ? "腳本說明" : "本次動作";
  const resend = only === "approved" ? props.card.scope : undefined;
  const approveOff = off || only === "denied";
  const allow = waiting
    ? "等待結果…"
    : deciding !== undefined
      ? "等待本機回應…"
      : resend === "conversation"
        ? "此對話皆允許"
        : "允許一次";
  return (
    <article
      className="approval"
      role="region"
      aria-label={mcp ? "MCP 工具呼叫核准卡" : "腳本執行核准卡"}
    >
      <div className="chead">
        <span className="ic" aria-hidden="true">
          <Icon name="shield" size={16} />
        </span>
        <div className="t">
          <div className="label">{label}</div>
          <div className="ctitle">
            {/* An MCP card's title, and a script's without words, name the action already. */}
            {mcp || (a.actionText ?? a.summary.trim()) === "" ? null : (
              <span className="sr-only">執行腳本：</span>
            )}
            {cardTitle(a)}
          </div>
          <div className="csub">{cardSubtitle(a)}</div>
        </div>
        <div className="tags">
          {/* Words and a dot: the level is never colour alone. */}
          <span className={RISK_CLASS[risk]}>{RISK_TEXT[risk]}</span>
          <span className={tone === "wait" ? "tag wait" : "tag"}>{status}</span>
        </div>
      </div>
      <Body a={a} />
      <div className="foot">
        {/* The countdown (without the page's clock, when it expires), and the ids a
            notification carries, so the two can be matched without opening 細節. */}
        {left === undefined ? (
          <span>{`到期 ${timeText(a.expiresAt)}`}</span>
        ) : (
          <span className="left">{`剩 ${mmss(left)}`}</span>
        )}
        <span className="ids">{`核准 #${shortId(a.approvalId)} · sha256: ${a.hash.slice(0, 8)}`}</span>
      </div>
      {left === undefined ? null : (
        // CSP: the width is an SVG attribute, not a style.
        <svg className="prog" viewBox="0 0 100 2" preserveAspectRatio="none" aria-hidden="true">
          <rect className="prog-track" width="100" height="2" />
          <rect
            className="prog-fill"
            width={Math.max(0, Math.min(100, (left / WAIT_MS) * 100)).toFixed(2)}
            height="2"
          />
        </svg>
      )}
      <div className={props.phone ? "btns phone" : "btns desk"}>
        {/* Deny comes first and has the focus; there are no keyboard shortcuts (A14). Base UI's
            Button, not focusableWhenDisabled: off is the native disabled. */}
        <Button
          className="btn deny"
          ref={deny}
          disabled={off || only === "approved"}
          onClick={() => props.onDecide("denied")}
        >
          拒絕（預設）
        </Button>
        <div className={`split${external ? " ext" : ""}${approveOff ? " off" : ""}`}>
          <Button
            className="act"
            disabled={approveOff}
            onClick={() => props.onDecide("approved", resend)}
          >
            {allow}
          </Button>
          {a.allowConversation === true ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                className="caret-btn"
                aria-label="展開更多允許選項"
                disabled={off || only !== undefined}
              >
                <Icon name="chevron" size={16} />
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="end" className="split-menu">
                <DropdownMenuItem
                  className="sopt"
                  onClick={() => props.onDecide("approved", "conversation")}
                >
                  <span className="sopt-text">
                    <b>此對話皆允許</b>
                    <span>僅限此對話同動作（危險操作除外）</span>
                  </span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>
      {props.blocked === undefined ? null : (
        <p className="note" role="status">
          {props.blocked}
        </p>
      )}
      {only === undefined || off ? null : (
        <p className="note" role="status">
          你剛才選的是「{only === "approved" ? "允許" : "拒絕"}」，
          {props.card.lost === true ? "連線中斷後沒有收到結果" : "還沒有收到結果"}
          ；只能重送同一個決定，或重新整理頁面確認
        </p>
      )}
      {missing ? (
        <p className="note" role="status">
          {mcp
            ? "還沒收到結果。工具可能已呼叫或已被拒絕，請重新整理頁面確認"
            : "還沒收到結果。腳本可能已執行或已被拒絕，請重新整理頁面確認"}
        </p>
      ) : null}
      {props.card.error === undefined ? null : (
        // The card stays to be decided: the line says what did not happen (not_allowed and
        // the like), the buttons still work.
        <p className="card-err" role="alert">
          {props.card.error}
        </p>
      )}
    </article>
  );
}

/**
 * The part that scrolls: the summary line and 細節. Its height is bounded so the buttons stay
 * in sight; until its end is reached, it fades out at the bottom.
 */
function Body(props: { a: WireApproval }) {
  const { a } = props;
  // Which card 細節 is open for: kept while this card re-renders (countdown, ack), closed again
  // when the pager shows another card in this place.
  const [openFor, setOpenFor] = useState<string | undefined>(undefined);
  const open = openFor === a.approvalId;
  const detailsId = useId();
  const scroll = useRef<HTMLDivElement>(null);
  const [end, setEnd] = useState(true);
  const check = () => {
    const el = scroll.current;
    if (el !== null) setEnd(el.scrollHeight - el.scrollTop - el.clientHeight <= 1);
  };
  useLayoutEffect(check);
  useEffect(() => {
    const el = scroll.current;
    if (el === null || typeof ResizeObserver !== "function") return;
    const watch = new ResizeObserver(check);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  return (
    <div className={end ? "cbody at-end" : "cbody"} ref={scroll} onScroll={check}>
      <Summary a={a} />
      {/* Above the buttons, never under them: no button comes to where 細節 was pressed.
          Closed, its content is hidden: out of the tab order. */}
      <button
        type="button"
        className="toggle"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => setOpenFor(open ? undefined : a.approvalId)}
      >
        <Icon name="chevron-right" size={14} />
        細節
      </button>
      <div id={detailsId} className="details" hidden={!open}>
        {a.action === "mcp_call" ? <McpDetails a={a} /> : <ScriptDetails a={a} />}
        <p className="note">無單鍵快捷鍵 · 預設焦點在拒絕</p>
      </div>
    </div>
  );
}

/**
 * What the badge stands on, never behind 細節: the effect, where the call goes, and the secret it
 * uses. One line of text, read whole.
 */
function Summary(props: { a: WireApproval }) {
  const { a } = props;
  const targets = targetsOf(a);
  const mcp = a.action === "mcp_call";
  const effect = mcp
    ? a.reasons.some((r) => r !== "changed")
      ? "寫外部"
      : undefined
    : (EFFECTS[a.effects] ?? a.effects);
  // A script's unknown effect is taken as high, as riskOf takes it.
  const warn = mcp || a.effects === "external-write" || EFFECTS[a.effects] === undefined;
  return (
    <p className="sum">
      {effect === undefined ? null : <span className={warn ? "tag w" : "tag"}>{effect}</span>}
      {effect === undefined ? "" : " · "}
      目標{" "}
      {targets.length === 0 ? (
        <span className="target-pill">不連線</span>
      ) : (
        targets.map((t, i) => (
          <span key={i}>
            {i === 0 ? "" : " "}
            <span className={t === ANY_HOST ? "target-pill any" : "target-pill"}>{t}</span>
          </span>
        ))
      )}
      {!mcp && a.secret !== null ? ` · 金鑰 ${a.secret}` : ""}
      {mcp ? (
        a.reasons.includes("changed") ? (
          <>
            {" · "}
            <span className="tag w">定義已變更</span>
          </>
        ) : (
          " · 定義已驗證"
        )
      ) : null}
      {!mcp && a.dangerous === true ? (
        <>
          {" · "}
          <span className="tag w">危險子指令</span>
        </>
      ) : null}
    </p>
  );
}

/** 細節 of a script card: its purpose, the argv whole, then what the owner approved it with. */
function ScriptDetails(props: { a: ScriptCard }) {
  const { a } = props;
  const external = a.effects === "external-write";
  const hosts = targetsOf(a);
  return (
    <>
      {a.summary.trim() === "" ? null : (
        <section className="purpose">
          <h4>目的（入庫時的腳本說明）</h4>
          <p className="purpose-text">{seen(a.summary)}</p>
        </section>
      )}
      <h4>這次 TARS 要帶的參數（純文字原樣顯示）</h4>
      {/* Safari drops a list's role when its markers are off (dock.css draws the numbers). */}
      <ol className="argv" role="list">
        {a.argv.map((arg, i) => (
          <li key={i}>
            <code>{argText(arg)}</code>
          </li>
        ))}
      </ol>
      <h4>入庫時你核可過的腳本屬性</h4>
      <dl className="grid">
        <dt>對象與版本</dt>
        <dd>{`${a.script} @ ${a.version}`}</dd>
        <dt>影響範圍</dt>
        <dd className={external ? "t-warn" : undefined}>
          {EFFECTS[a.effects] ?? a.effects}
          {external ? "（高風險）" : ""}
        </dd>
        <dt>連線對象</dt>
        <dd>{hosts.length === 0 ? "無" : hosts.join("、")}</dd>
        <dt>用到的金鑰</dt>
        <dd>{a.secret ?? "無"}</dd>
      </dl>
    </>
  );
}

/**
 * 細節 of an MCP card (M4 D10.7): where the call goes, why it asks, the server's own description,
 * and the arguments whole.
 */
function McpDetails(props: { a: McpCard }) {
  const { a } = props;
  return (
    <>
      <dl className="grid">
        <dt>server / 工具</dt>
        <dd>{`${seen(a.server)} / ${seen(a.tool)}`}</dd>
        {a.title === undefined ? null : (
          <>
            <dt>工具名稱</dt>
            <dd>{seen(a.title)}</dd>
          </>
        )}
        <dt>server 網址</dt>
        <dd>{seen(a.serverUrl)}</dd>
      </dl>
      <h4>為什麼要核准</h4>
      <ul className="reasons" role="list">
        {a.reasons.map((r) => (
          <li key={r}>{MCP_REASONS[r]}</li>
        ))}
      </ul>
      {a.description.trim() === "" ? null : (
        <section className="purpose">
          <h4>工具說明（MCP server 提供）</h4>
          <p className="purpose-text">{seen(a.description)}</p>
        </section>
      )}
      <h4>這次 TARS 要帶的參數（純文字原樣顯示）</h4>
      <pre className="mcp-args" tabIndex={0}>
        {seen(a.arguments)}
      </pre>
    </>
  );
}
