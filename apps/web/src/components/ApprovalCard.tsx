import { useEffect, useId, useRef, useState } from "react";
import type { WireApproval } from "@tars/protocol";
import type { Card } from "../state.ts";
import { riskOf, RISK_TEXT } from "./approval-risk.ts";
import { Icon } from "./Icon.tsx";
import { Button } from "./ui/button.tsx";
import { clock, leftText, shortId, timeText } from "./time.ts";

type ScriptCard = Extract<WireApproval, { action: "run_script" }>;
type McpCard = Extract<WireApproval, { action: "mcp_call" }>;

/** Why an MCP call asks (M4 D7), one line each. */
const MCP_REASONS: Record<McpCard["reasons"][number], string> = {
  destructive: "工具標示會刪改資料",
  not_read_only: "工具沒有標示唯讀",
  changed: "工具定義和連線時釘選的不同",
};

const EFFECTS: Record<string, string> = {
  "read-only": "只讀",
  "local-write": "寫本機",
  "external-write": "寫外部",
};

/**
 * What a screen reader says when a card comes to wait (the prototype's approval-live-alert): the
 * script, its effect and where it connects, the fields an owner decides on first.
 */
export function announceText(
  a: WireApproval,
  /**
   * Behind the pager and not the card shown: where it is. The focus is in the card shown, so the
   * text names no button; Enter there decides that one, not this.
   */
  paged?: { at: number; of: number; way: "上" | "下" },
): string {
  const what = a.action === "mcp_call" ? mcpWhat(a) : scriptWhat(a);
  if (paged !== undefined)
    return `另有一張待核准（第 ${paged.at} 張，共 ${paged.of} 張）：${what}。按${paged.way}一張查看。`;
  return `需要核准：${what}。預設焦點在拒絕按鈕。`;
}

const mcpWhat = (a: McpCard) =>
  `呼叫 MCP 工具 ${seen(a.server)}/${seen(a.tool)}，${a.reasons.map((r) => MCP_REASONS[r]).join("、")}`;

function scriptWhat(a: ScriptCard): string {
  const hosts = a.domains.map((d) => (d === "*" ? "任意主機" : d)).join("、");
  // As the prototype: a space before a host name, none before Chinese.
  const where =
    a.domains.length === 0 ? "不連線" : `連線${hosts.startsWith("任意主機") ? "" : " "}${hosts}`;
  return `${a.actionText === undefined ? "" : `${seen(a.actionText)}：`}執行腳本 ${a.script}，影響${EFFECTS[a.effects] ?? a.effects}，${where}`;
}

// Everything that prints as nothing or as something else: control and format characters
// (zero-width, bidi overrides), line and paragraph separators, every space but U+0020, the
// general-purpose combining marks (e + U+0301 looks like é) and variation selectors. Not all of
// \p{M}: scripts such as Thai and the Indic ones need theirs to be read at all.
const UNSEEN_CLASS = /^[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]$/u;
const UNSEEN_RANGES: readonly (readonly [number, number])[] = [
  [0x00a0, 0x00a0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0x0300, 0x036f],
  [0x1ab0, 0x1aff],
  [0x1dc0, 0x1dff],
  [0x20d0, 0x20ff],
  [0xfe20, 0xfe2f],
  [0xfe00, 0xfe0f],
  [0xe0100, 0xe01ef],
];

function unseen(c: string, n: number): boolean {
  return UNSEEN_CLASS.test(c) || UNSEEN_RANGES.some(([lo, hi]) => n >= lo && n <= hi);
}

/** Anything unseen written as its \u code (A13: the card shows what it is). */
function seen(text: string): string {
  return Array.from(text, (c) => {
    const n = c.codePointAt(0) as number;
    if (!unseen(c, n)) return c;
    return n > 0xffff ? `\\u{${n.toString(16)}}` : `\\u${n.toString(16).padStart(4, "0")}`;
  }).join("");
}

/**
 * One argument as the script receives it: quoted, so its ends, an empty one and inner spaces
 * show (A13: the card is what runs).
 */
const argText = (arg: string) => seen(JSON.stringify(arg));

const STATUS: Record<string, [string, string]> = {
  approved: ["ok", "已核准"],
  denied: ["error", "已拒絕"],
  expired: ["error", "已過期"],
  cancelled: ["", "已取消"],
};

/**
 * A decided card's tag (B1, B2): the result, when, and which device, as the local end says.
 * Another device's decision leads with that it was made elsewhere. An older local end says
 * neither when nor who: a decision this page did not see acked is said to be elsewhere.
 */
function resolvedText(r: NonNullable<Card["resolved"]>, label: string): string {
  const time = r.at === undefined ? "" : `${clock(r.at)} `;
  if (r.source === "this") return `${label} · ${time}這台裝置`;
  if (r.source === "other_device") return `已在別處決定 · ${time}另一台裝置${label}`;
  // One that ran out or was cancelled was not decided anywhere.
  return r.here || (r.state !== "approved" && r.state !== "denied")
    ? label
    : `${label}（在別處決定）`;
}

/** How long a card waits (ui_spec 5.4): the bar's whole length. */
const WAIT_MS = 10 * 60_000;

/** How long after the ack a missing result is said to be missing (the protocol cannot ask). */
const RESULT_MS = 15_000;

const OUTCOME: Record<string, string> = {
  approved: "已核准並放行執行",
  denied: "已拒絕，沒有執行",
  expired: "10 分鐘內沒有回應，沒有執行",
  cancelled: "回合已中止，沒有執行",
};

const RESTART = "本機端重新啟動，這張卡已失效，沒有執行";

function Field(props: { k: string; mono?: boolean; children: React.ReactNode }) {
  return (
    <div className="approval-field">
      <dt className="approval-field-key">{props.k}</dt>
      <dd className={props.mono === true ? "approval-field-val mono" : "approval-field-val"}>
        {props.children}
      </dd>
    </div>
  );
}

/**
 * The prototype's two-part card (ui_spec 5.4): above, what the owner approved when the script
 * went in; below, what TARS passes this time. Deny comes first and has the focus; no shortcuts.
 */
export function ApprovalCard(props: {
  card: Card;
  /** The local end's clock now; undefined before its first status. */
  localNow: number | undefined;
  onDecide: (decision: "approved" | "denied") => void;
  /** Pinned above the composer while the page is on another conversation: says which. */
  /**
   * A card from another conversation: its title, and what tells two of the same title apart
   * (their time and model, or the card's own hash when the list does not have it).
   */
  origin?: {
    title: string;
    detail: string;
    onJump: () => void;
    onDismiss?: () => void;
    /**
     * Behind the dock's pager, which names the card: the bar keeps only 關閉 and 跳至該對話, on
     * one line, 關閉's place kept while it is not there so deciding moves neither.
     */
    paged?: boolean;
  };
  /** Why a decision cannot be sent now (offline); the buttons are off while it is set. */
  blocked?: string;
  /** Takes the focus when this becomes true; false for all but the oldest card to decide. */
  focus?: boolean;
  /** The focus comes without scrolling: it moves on from the card the user just decided. */
  quiet?: boolean;
  /** The page's clock, as the ack's time was taken. */
  pageNow?: number;
}) {
  const { approval: a, resolved, deciding } = props.card;
  // Acked but not resolved yet: the local end has the decision, a second one must not go.
  const waiting = resolved === undefined && props.card.acked === true;
  const off =
    resolved !== undefined || deciding !== undefined || waiting || props.blocked !== undefined;
  // A decision once sent may have been taken until the result says otherwise: only it may go
  // again, never the other one.
  const only = resolved === undefined ? props.card.choice : undefined;
  const missing =
    waiting &&
    props.card.ackedAt !== undefined &&
    props.pageNow !== undefined &&
    props.pageNow - props.card.ackedAt > RESULT_MS;
  const deny = useRef<HTMLButtonElement>(null);
  // Only the card App names gets the focus, each time it is named, and not from someone typing.
  useEffect(() => {
    if (props.focus === false) return;
    if (document.activeElement?.closest(".composer") != null) return;
    deny.current?.focus(props.quiet === true ? { preventScroll: true } : undefined);
  }, [props.focus]);
  const left = props.localNow === undefined ? undefined : a.expiresAt - props.localNow;
  const risk = riskOf(a);
  const mcp = a.action === "mcp_call";
  // A high-risk call is approved with words that say so, as a script writing outside is.
  const external = mcp ? risk === "high" : a.effects === "external-write";
  const [tone, label] =
    resolved === undefined
      ? waiting
        ? ["active", "等待結果…"]
        : deciding === undefined
          ? ["wait", "待核准"]
          : ["active", "送出決定中…"]
      : (STATUS[resolved.state] ?? ["", resolved.state]);
  const status = resolved === undefined ? label : resolvedText(resolved, label);
  const action = mcp ? "呼叫 MCP 工具" : "執行腳本";
  // M5 story 4: the script's own words, fixed when it went in, never the model's: its card line
  // for this call (values from the argv that runs), else its summary, else the action's name.
  // An MCP card has no words of the owner's to lead with: the server's are in the body.
  const words = mcp ? "" : (a.actionText ?? a.summary.trim());
  const title = mcp ? action : words === "" ? `${action} ${a.script}` : seen(words);
  const subtitle = mcp
    ? `${seen(a.server)}/${seen(a.tool)}${a.title === undefined ? "" : `（${seen(a.title)}）`}`
    : `${a.script} @ ${a.version}`;
  const ids = `核准 #${shortId(a.approvalId)} · sha256: ${a.hash.slice(0, 8)}`;
  const cls = ["approval-card", `risk-${risk}`];
  if (resolved !== undefined) cls.push("state-resolved");
  const hosts =
    mcp || a.domains.length === 0
      ? "無"
      : a.domains.map((d, i) => (
          <span key={i}>
            {i === 0 ? "" : "、"}
            {d === "*" ? (
              <span className="sg-tag warn">任意主機（*）</span>
            ) : (
              <span className="mono">{d}</span>
            )}
          </span>
        ));
  return (
    <article
      className={cls.join(" ")}
      role="region"
      aria-label={mcp ? "MCP 工具呼叫核准卡" : "腳本執行核准卡"}
    >
      {props.origin === undefined ? null : props.origin.paged === true ? (
        <div className="approval-origin-bar paged">
          <div className="approval-origin-actions">
            {props.origin.onDismiss === undefined ? (
              <span className="sg-btn sg-btn-sm origin-close reserved" aria-hidden="true" />
            ) : (
              <Button
                variant="ghost"
                className="sg-btn sg-btn-sm origin-close"
                aria-label="關閉"
                onClick={props.origin.onDismiss}
              >
                <Icon name="close" size={15} />
              </Button>
            )}
            <Button variant="ghost" className="sg-btn sg-btn-sm" onClick={props.origin.onJump}>
              跳至該對話
            </Button>
          </div>
        </div>
      ) : (
        // Alone in the dock a card is still to be decided: a decided one is shown only beside
        // one waiting, so behind the pager (owner, 2026-11-26).
        <div className="approval-origin-bar">
          <div className="approval-origin-text">
            <span>待核准（來自其他對話）</span>
            <span className="approval-origin-title">{props.origin.title}</span>
            <span className="approval-origin-detail mono">{props.origin.detail}</span>
          </div>
          <div className="approval-origin-actions">
            <Button variant="ghost" className="sg-btn sg-btn-sm" onClick={props.origin.onJump}>
              跳至該對話
            </Button>
          </div>
        </div>
      )}
      <div className="approval-head">
        <span className="approval-icon" aria-hidden="true">
          <Icon name="shield" size={16} />
        </span>
        <div className="approval-head-title">
          {/* An MCP card's title is the action itself. */}
          {mcp ? null : <span className="sr-only">{`${action}：`}</span>}
          {/* Whose words the title is: the script's, fixed when it went in. A summary that reads
              like a verdict (低風險、只讀) is then not taken for the card's own badge. */}
          {mcp || words === "" ? null : (
            <span className="approval-title-label">
              {a.actionText === undefined ? "腳本說明" : "本次動作"}
            </span>
          )}
          <span className="approval-title">{title}</span>
          <span className="approval-subtitle mono">{subtitle}</span>
        </div>
        <div className="approval-head-tags">
          {/* Words and a dot: the level is never colour alone. */}
          <span className={`approval-risk ${risk}`}>
            <span className="status-dot" aria-hidden="true" />
            {RISK_TEXT[risk]}
          </span>
          <span className={`sg-tag ${tone}`}>
            {resolved === undefined ? null : <span className="status-dot" aria-hidden="true" />}
            {status}
          </span>
        </div>
      </div>
      {resolved !== undefined ? (
        // Decided: folded to the result, what it did, and the ids the notification carried.
        <div className="approval-foot">
          <span className="compaction-meta">
            {resolved.restart === true ? RESTART : (OUTCOME[resolved.state] ?? "")}
          </span>
          <span className="approval-ids">{ids}</span>
        </div>
      ) : (
        <>
          {mcp ? <McpBody a={a} /> : <ScriptBody a={a} hosts={hosts} external={external} />}
          <div className="approval-foot">
            {/* The countdown, in words for everyone (without the page's clock, when it expires),
                and the ids a notification carries, so the two can be matched without opening. */}
            <dl className="approval-foot-meta">
              <dt className="sr-only">到期時間</dt>
              {left === undefined ? (
                <dd className="compaction-meta">{`到期 ${timeText(a.expiresAt)}`}</dd>
              ) : (
                <dd className="approval-countdown">{leftText(left)}</dd>
              )}
              <dt className="sr-only">核准編號、雜湊前 8 碼</dt>
              <dd className="approval-ids">{ids}</dd>
            </dl>
            <div className="approval-actions">
              {/* Deny comes first and has the focus; there are no keyboard shortcuts (A14). Base UI's
                  Button, not composite nor focusableWhenDisabled: off is the native disabled. */}
              <Button
                variant="ghost"
                className="sg-btn sg-btn-danger"
                ref={deny}
                disabled={off || only === "approved"}
                onClick={() => props.onDecide("denied")}
              >
                拒絕（預設）
              </Button>
              <Button
                variant="ghost"
                className={external ? "sg-btn sg-btn-warn-action" : "sg-btn sg-btn-approve"}
                disabled={off || only === "denied"}
                onClick={() => props.onDecide("approved")}
              >
                {waiting
                  ? "等待結果…"
                  : deciding !== undefined
                    ? "等待本機回應…"
                    : mcp
                      ? external
                        ? "確認核准呼叫"
                        : "核准呼叫"
                      : external
                        ? "確認核准寫外部"
                        : "核准執行"}
              </Button>
            </div>
          </div>
        </>
      )}
      {props.blocked === undefined || resolved !== undefined ? null : (
        <p className="composer-disabled-reason" role="status">
          {props.blocked}
        </p>
      )}
      {only === undefined || off ? null : (
        <p className="composer-disabled-reason" role="status">
          你剛才選的是「{only === "approved" ? "核准" : "拒絕"}」，
          {props.card.lost === true ? "連線中斷後沒有收到結果" : "還沒有收到結果"}
          ；只能重送同一個決定，或重新整理頁面確認
        </p>
      )}
      {missing ? (
        <p className="composer-disabled-reason" role="status">
          {mcp
            ? "還沒收到結果。工具可能已呼叫或已被拒絕，請重新整理頁面確認"
            : "還沒收到結果。腳本可能已執行或已被拒絕，請重新整理頁面確認"}
        </p>
      ) : null}
      {props.card.error === undefined ? null : (
        <p className="composer-inline-err" role="alert">
          {props.card.error}
        </p>
      )}
      {resolved === undefined && left !== undefined ? (
        <svg
          className="approval-progress"
          viewBox="0 0 100 2"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <rect width={Math.max(0, Math.min(100, (left / WAIT_MS) * 100)).toFixed(2)} height="2" />
        </svg>
      ) : null}
    </article>
  );
}

/** A script card's body: the badge's grounds, then 細節 with the argv and what went in. */
function ScriptBody(props: { a: ScriptCard; hosts: React.ReactNode; external: boolean }) {
  const { a, hosts, external } = props;
  // Which card 細節 is open for: kept while this card re-renders (countdown, ack), closed again
  // when the pager shows another card in this place.
  const [openFor, setOpenFor] = useState<string | undefined>(undefined);
  const open = openFor === a.approvalId;
  const detailsId = useId();
  return (
    <>
      {/* What the badge stands on, kept out of the details: a decision is never made with
          where it connects or what secret it uses hidden. One line of text, read whole. */}
      <p className="approval-summary">
        <span className="approval-summary-item">
          影響{" "}
          <span className={external ? "sg-tag warn" : "sg-tag"}>
            {EFFECTS[a.effects] ?? a.effects}
          </span>
        </span>
        <span className="approval-summary-sep"> · </span>
        <span className="approval-summary-item">連線 {hosts}</span>
        <span className="approval-summary-sep"> · </span>
        <span className="approval-summary-item">
          金鑰 <span className="mono">{a.secret ?? "無"}</span>
        </span>
      </p>
      {/* Above the buttons, never under them: a thread that follows its end keeps them in
          place, one read from the top moves them down, and either way no button comes to
          where 細節 was pressed. Closed, its content is hidden: out of the tab order. */}
      <div className="approval-details">
        {/* The owner's accepted risk (2026-11-26): the argv is behind 細節, closed at first,
            with nothing said in its place. */}
        <button
          type="button"
          className="approval-details-toggle"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={() => setOpenFor(open ? undefined : a.approvalId)}
        >
          <Icon name="chevron" size={14} />
          細節
        </button>
        <div id={detailsId} className="approval-details-body" hidden={!open}>
          <div className="approval-section approval-args">
            <div className="approval-section-label">這次 TARS 要帶的參數（純文字原樣顯示）</div>
            <dl>
              <dt className="sr-only">內容</dt>
              <dd className="approval-argv-wrap">
                {/* Safari drops a list's role when its markers are off (app.css draws the numbers). */}
                <ol className="argv approval-argv" role="list">
                  {a.argv.map((arg, i) => (
                    <li key={i}>
                      <code>{argText(arg)}</code>
                    </li>
                  ))}
                </ol>
              </dd>
            </dl>
          </div>
          {a.summary.trim() === "" ? null : (
            <dl className="approval-purpose">
              <dt className="approval-field-key">目的（入庫時的腳本說明）</dt>
              <dd className="approval-purpose-text">{seen(a.summary)}</dd>
            </dl>
          )}
          <div className="approval-section-label">入庫時你核可過的腳本屬性</div>
          <dl className="approval-grid">
            <Field k="對象與版本" mono>
              {`${a.script} @ ${a.version}`}
            </Field>
            <Field k="影響範圍">
              <span className={external ? "sg-tag warn" : "sg-tag"}>
                {EFFECTS[a.effects] ?? a.effects}
                {external ? "（高風險）" : ""}
              </span>
            </Field>
            <Field k="連線對象">{hosts}</Field>
            <Field k="用到的金鑰" mono>
              {a.secret ?? "無"}
            </Field>
          </dl>
          <dl className="approval-foot-meta">
            <dt className="sr-only">鍵盤</dt>
            <dd className="compaction-meta">無單鍵快捷鍵 · 預設焦點在拒絕</dd>
          </dl>
        </div>
      </div>
    </>
  );
}

/**
 * An MCP card's body (M4 D10.7): where the call goes, why it asks, the server's own description,
 * and the arguments whole. Nothing is behind 細節: the arguments are what the tool receives.
 */
function McpBody(props: { a: McpCard }) {
  const { a } = props;
  return (
    <div className="approval-mcp">
      <dl className="approval-grid">
        <Field k="server / 工具" mono>
          {`${seen(a.server)} / ${seen(a.tool)}`}
        </Field>
        {a.title === undefined ? null : <Field k="工具名稱">{seen(a.title)}</Field>}
        <Field k="server 網址" mono>
          {seen(a.serverUrl)}
        </Field>
      </dl>
      <div className="approval-section-label">為什麼要核准</div>
      <ul className="approval-reasons" role="list">
        {a.reasons.map((r) => (
          <li key={r}>{MCP_REASONS[r]}</li>
        ))}
      </ul>
      {a.description.trim() === "" ? null : (
        <dl className="approval-purpose">
          <dt className="approval-field-key">工具說明（MCP server 提供）</dt>
          <dd className="approval-purpose-text">{seen(a.description)}</dd>
        </dl>
      )}
      <div className="approval-section approval-args">
        <div className="approval-section-label">這次 TARS 要帶的參數（純文字原樣顯示）</div>
        <pre className="approval-mcp-args" tabIndex={0}>
          {seen(a.arguments)}
        </pre>
      </div>
    </div>
  );
}
