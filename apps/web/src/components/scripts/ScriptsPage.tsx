import {
  SCRIPT_REVIEW_BYTES,
  type ScriptDecideOutcome,
  type ScriptNotApproved,
} from "@tars/protocol";
import { type FormEvent, useId, useState } from "react";
import type { ScriptsDecide } from "../../scripts/requests.ts";
import {
  SCRIPTS_REREADS,
  type ScriptsEvent,
  type ScriptsReread,
  type ScriptsResult,
  type ScriptsState,
  type ScriptsUnsettled,
} from "../../scripts/state.ts";
import "../plugin/plugin.css";
import "./scripts.css";

const STATE = { "awaiting-approve": "待核可", "awaiting-review": "尚無審查報告" } as const;

function outcomeText(
  name: string,
  o: Exclude<ScriptDecideOutcome, { kind: "repeated" }> | ScriptNotApproved,
): string {
  switch (o.kind) {
    case "approved":
      return [
        `已核可 ${name}（版本 ${o.version}）並放進腳本庫${o.reused ? "，沿用腳本庫裡已有的這個版本" : ""}。`,
        o.pending === "newer" ? "閱讀期間又有新的送審，它要另外核可。" : "",
        o.pending === "stuck" ? "待審目錄沒能移除，再核可一次就會清掉。" : "",
      ].join("");
    case "already-approved":
      return `${name} 版本 ${o.version} 已經在腳本庫。`;
    case "declined":
      return o.reason === "declined"
        ? `沒有核可 ${name}，它仍在待核可清單。`
        : "輸入的名稱不符，沒有核可。";
    case "changed":
      return "顯示之後送審內容或相關資料有變，沒有核可。請重新閱讀下方的新內容。";
    case "expired":
      return "這次顯示已失效（超過 30 分鐘、換了連線，或已經決定過），沒有核可。請重新閱讀。";
    case "refused":
      return `沒有核可：${o.message}`;
    case "interrupted":
      return `沒有核可：tars serve 在這次核可完成前結束，${name} 沒有成為可執行的版本。請重新閱讀後再決定。`;
  }
}

function foundText(name: string, found: Extract<ScriptsResult, { found: unknown }>["found"]) {
  switch (found.kind) {
    case "approved":
      return `已核可入庫：${name}（版本 ${found.version}）${
        found.current === found.version
          ? ""
          : found.current === null
            ? "，但現在讀不到腳本庫的目前版本"
            : `，目前版本已是 ${found.current}`
      }。`;
    case "not-approved":
      return outcomeText(name, found.outcome);
    case "unknown":
      return `沒有核可：本機端沒有收到這次決定，${name} 沒有變動。請重新閱讀後再決定。`;
  }
}

const resultText = (r: ScriptsResult) =>
  "outcome" in r
    ? outcomeText(r.name, r.outcome)
    : "found" in r
      ? foundText(r.name, r.found)
      : r.nack === "busy"
        ? "另一個核可正在進行，請稍後再試。"
        : `沒有核可：本機端拒絕了這個請求（${r.nack}）。`;

const good = (r: ScriptsResult) =>
  "outcome" in r
    ? r.outcome.kind === "approved" || r.outcome.kind === "already-approved"
    : "found" in r && r.found.kind === "approved";

const unsettledText = (u: ScriptsUnsettled) =>
  u.later === "approving"
    ? `仍在處理：本機端還在核可 ${u.name}，完成後這裡會顯示結果。`
    : u.later === "refused"
      ? `還不能確認 ${u.name} 的結果，稍後會再向本機端查詢。`
      : `送出的決定沒有收到回覆，正在向本機端查詢 ${u.name} 的實際狀態…`;

function rereadText(name: string, r: ScriptsReread): string {
  if (r.times >= SCRIPTS_REREADS)
    return `審查資料連續 ${r.times} 次沒有完整收到，已停止重新取得。請回到清單再開一次 ${name}，或在終端執行 tars script approve ${name}。`;
  switch (r.why) {
    case "broken":
      return "審查資料收到的段落缺漏或順序不對，已捨棄，正在重新取得…";
    case "timeout":
      return "審查資料等太久沒有收齊，正在重新取得…";
    case "dropped":
      return "連線中斷過，本機端已不認得先前的顯示，正在重新取得審查資料…";
  }
}

/**
 * 入庫核可 from the page: the submissions waiting, one's review as the owner's terminal shows it,
 * and the confirmation, which takes the script's name typed in full. Out of the first load.
 */
export default function ScriptsPage(props: {
  scripts: ScriptsState;
  phone: boolean;
  decide: ScriptsDecide;
  dispatch: (e: ScriptsEvent) => void;
  onBack: () => void;
}) {
  const { scripts, phone, decide, dispatch } = props;
  const id = useId();
  const [typed, setTyped] = useState("");
  const [wrong, setWrong] = useState(false);
  const { selected, review, result, list, reread } = scripts;
  const busy = Object.values(scripts.pending).includes("decide");
  // Its answer lost: no review and no form until the local end says what became of it.
  const unsettled = busy ? undefined : scripts.unsettled;
  const pick = (name: string | undefined) => {
    setTyped("");
    setWrong(false);
    dispatch({ type: "select", name });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (selected === undefined || review?.kind !== "ready" || busy) return;
    if (typed.trim() !== selected) {
      setWrong(true);
      document.getElementById(`${id}-typed`)?.focus();
      return;
    }
    decide({ decision: "approve", name: selected, digest: review.digest, typed });
    setTyped("");
  };
  return (
    <main className={phone ? "mcp-page phone" : "mcp-page"} aria-labelledby={`${id}-title`}>
      <header className="mcp-top">
        {phone || selected !== undefined ? (
          <button
            className="mcp-icon-btn"
            type="button"
            aria-label={selected === undefined ? "返回" : "回到待核可清單"}
            onClick={() => (selected === undefined ? props.onBack() : pick(undefined))}
          >
            <svg
              className="mcp-glyph"
              width={18}
              height={18}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m15 18-6-6 6-6" />
            </svg>
          </button>
        ) : null}
        <div className="mcp-title">
          <h1 id={`${id}-title`}>{selected ?? "待核可腳本"}</h1>
          {phone ? null : <p>入庫核可：讀完差異、試跑與審查報告，輸入腳本名稱才會放進腳本庫</p>}
        </div>
      </header>
      <div className="mcp-scroll">
        <div className="mcp-col">
          <div role="status">
            {unsettled !== undefined ? (
              <p className="mcp-notice warn">{unsettledText(unsettled)}</p>
            ) : result === undefined ? null : (
              <p className={good(result) ? "mcp-notice" : "mcp-notice warn"}>
                {resultText(result)}
              </p>
            )}
          </div>
          {unsettled !== undefined && selected !== undefined ? null : selected === undefined ? (
            <section className="mcp-section" aria-labelledby={`${id}-list`}>
              <h2 className="mcp-sec" id={`${id}-list`}>
                送審中
              </h2>
              {list === undefined ? (
                <p className="mcp-empty">讀取中…</p>
              ) : list.scripts.length === 0 ? (
                <p className="mcp-empty">沒有待核可的腳本。</p>
              ) : (
                <ul className="mcp-list">
                  {list.scripts.map((s) => (
                    <li key={s.name}>
                      <button className="mcp-row link" type="button" onClick={() => pick(s.name)}>
                        <div className="mcp-row-text">
                          <div className="mcp-row-head">
                            <span className="mcp-name">{s.name}</span>
                            <span
                              className={
                                s.state === "awaiting-approve" ? "mcp-tag ok" : "mcp-tag warn"
                              }
                            >
                              {STATE[s.state]}
                            </span>
                          </div>
                          <span className="mcp-sub">{`版本 ${s.version}`}</span>
                          <p className="mcp-text">{s.summary}</p>
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {list !== undefined && list.broken > 0 ? (
                <p className="mcp-notice warn">
                  {`另有 ${list.broken} 個送審讀不出來；請在終端執行 tars script list 查看。`}
                </p>
              ) : null}
            </section>
          ) : review === undefined || review.kind === "asked" || review.kind === "receiving" ? (
            <>
              {reread === undefined ? null : (
                <p className="mcp-notice warn">{rereadText(selected, reread)}</p>
              )}
              {reread !== undefined && reread.times >= SCRIPTS_REREADS ? null : (
                <p className="mcp-empty">
                  {review?.kind === "receiving"
                    ? `讀取中…（第 ${review.receiving.texts.length}／${review.receiving.parts} 段）`
                    : "讀取中…"}
                </p>
              )}
            </>
          ) : review.kind === "ready" ? (
            <section className="mcp-section" aria-labelledby={`${id}-review`}>
              <h2 className="mcp-sec" id={`${id}-review`}>
                {`審查資料（版本 ${review.version}）`}
              </h2>
              <pre className="script-review" tabIndex={0} aria-labelledby={`${id}-review`}>
                {review.text}
              </pre>
              <form className="script-confirm" onSubmit={submit} aria-labelledby={`${id}-review`}>
                <label className="mcp-field-label" htmlFor={`${id}-typed`}>
                  {`輸入腳本名稱 ${selected} 以核可入庫`}
                </label>
                <input
                  id={`${id}-typed`}
                  className="mcp-input"
                  name="typed"
                  type="text"
                  required
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint="done"
                  value={typed}
                  aria-invalid={wrong ? true : undefined}
                  aria-describedby={`${id}-hint`}
                  onChange={(e) => {
                    setTyped(e.target.value);
                    setWrong(false);
                  }}
                />
                <p className={wrong ? "mcp-error" : "mcp-dim"} id={`${id}-hint`}>
                  {wrong
                    ? `名稱不符：要完整輸入 ${selected}。`
                    : "核可後這個版本就能執行；不想放行就按「不核可」。網頁核可不能先試跑，要試跑請在終端執行 tars script approve。"}
                </p>
                <div className="script-acts">
                  <button className="mcp-btn go pill" type="submit" disabled={busy}>
                    {busy ? "核可中…" : "核可入庫"}
                  </button>
                  <button
                    className="mcp-btn pill"
                    type="button"
                    disabled={busy}
                    onClick={() => decide({ decision: "decline", name: selected })}
                  >
                    不核可
                  </button>
                </div>
              </form>
            </section>
          ) : (
            <p className="mcp-notice warn">
              {review.kind === "already-approved"
                ? `${selected} 版本 ${review.version} 已經在腳本庫。`
                : review.kind === "too-large"
                  ? `審查資料有 ${review.bytes} 位元組，超過網頁的上限 ${SCRIPT_REVIEW_BYTES} 位元組；請在終端執行 tars script approve ${selected}。`
                  : `無法顯示：${review.message}`}
            </p>
          )}
        </div>
      </div>
    </main>
  );
}
