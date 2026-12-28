import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import type { ProviderInfo } from "../../byok/providers.ts";
import { keyFailure, loadText } from "../../byok/text.ts";
import type { Byok } from "../../byok/useByok.ts";
import { Icon } from "../Icon.tsx";
import { KeyField } from "./KeyField.tsx";
import { Modal, StatusLine, type Tone } from "./parts.tsx";

const PASSED = "驗證通過，已偵測到可用模型，按「繼續」進入供應商設定頁。";
const PASSED_EMPTY = "驗證通過，按「繼續」進入供應商設定頁新增模型。";
const PASSED_NO_LIST =
  "驗證通過，金鑰已儲存，但還沒有取得模型清單。按「繼續」後可在供應商設定頁重新整理。";

type Phase =
  | { readonly kind: "idle" | "checking" }
  | { readonly kind: "passed" | "failed"; readonly text: string };

const TONE: Record<"passed" | "failed", Tone> = { passed: "ok", failed: "warn" };

/** A provider's key: the third step of 在此新增 (`adding`), or 更新金鑰 on its page. */
export function KeyDialog(props: {
  phone: boolean;
  provider: ProviderInfo;
  byok: Byok;
  adding?: { readonly onBack: () => void; readonly onDone: () => void };
  onSaved?: () => void;
  onClose: () => void;
}) {
  const { provider: info, byok, adding } = props;
  const form = useId();
  const statusId = useId();
  const field = useRef<HTMLInputElement>(null);
  const go = useRef<HTMLButtonElement>(null);
  const leaving = useRef(new AbortController());
  const [filled, setFilled] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  useEffect(() => {
    const left = new AbortController();
    leaving.current = left;
    return () => left.abort();
  }, []);
  const passed = phase.kind === "passed";
  // The field and the button are off while the key is checked, and lose the keyboard.
  useEffect(() => {
    if (phase.kind === "passed") go.current?.focus();
    if (phase.kind === "failed") field.current?.focus();
  }, [phase.kind]);
  const state = byok.data?.providers.find((p) => p.id === info.id);
  const checking = phase.kind === "checking";

  const empty = () => {
    if (field.current !== null) field.current.value = "";
    setFilled(false);
  };
  const host = state?.baseUrl == null ? undefined : new URL(state.baseUrl).host;
  const goesTo = useRef(state?.baseUrl);
  // A key typed for one host is not sent to another.
  useEffect(() => {
    const before = goesTo.current;
    goesTo.current = state?.baseUrl;
    if (before === undefined || before === state?.baseUrl) return;
    if (field.current !== null) field.current.value = "";
    setFilled(false);
    setPhase({
      kind: "failed",
      text: "端點剛在別處改過，已清空金鑰。請確認目的主機後重新貼上。",
    });
  }, [state?.baseUrl]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (passed) return adding?.onDone();
    const key = field.current?.value.trim() ?? "";
    if (key === "" || state === undefined || checking) return;
    setPhase({ kind: "checking" });
    const { signal } = leaving.current;
    const reply = await byok.setKey({
      provider: info.id,
      revision: state.revision,
      baseUrl: state.baseUrl,
      key,
      signal,
    });
    if (signal.aborted) return;
    if (reply.kind === "failed") {
      // The endpoint moved meanwhile, and the effect above has said so.
      if (goesTo.current !== state.baseUrl) return;
      const f = keyFailure(reply);
      if (!f.keeps) empty();
      return setPhase({ kind: "failed", text: f.text });
    }
    empty();
    const listed = byok.data?.models.some((m) => m.provider === info.id) === true;
    const list = adding !== undefined || !listed ? await byok.refresh(info.id) : undefined;
    if (signal.aborted) return;
    if (adding === undefined) return props.onSaved?.();
    setPhase({
      kind: "passed",
      text: list?.kind !== "ok" ? PASSED_NO_LIST : info.byName === true ? PASSED_EMPTY : PASSED,
    });
  };

  const title =
    adding === undefined
      ? `${state?.key.state === "none" ? "新增" : "更新"} ${info.name} API 金鑰`
      : "輸入 API 金鑰";
  return (
    <Modal
      phone={props.phone}
      full={adding === undefined}
      title={title}
      {...(adding === undefined ? { sub: "驗證通過後寫入本機金鑰庫" } : {})}
      initialFocus={field}
      {...(adding === undefined ? {} : { onBack: adding.onBack })}
      onClose={props.onClose}
      foot={
        <>
          {passed ? null : (
            <button className="mcp-btn" type="button" onClick={props.onClose}>
              {checking ? "關閉" : "取消"}
            </button>
          )}
          <button
            ref={go}
            className="mcp-btn go"
            type="submit"
            form={form}
            disabled={checking || (!passed && (!filled || state === undefined || !byok.live))}
          >
            {adding === undefined ? "驗證並儲存" : "繼續"}
          </button>
        </>
      }
    >
      <form id={form} className="mcp-form" onSubmit={(e) => void submit(e)}>
        {adding === undefined ? null : (
          <div className="set-picked">
            <span className="set-ic" aria-hidden="true">
              {info.badge}
            </span>
            <span className="set-name">{info.name} API key</span>
            <Icon name="check" size={16} />
          </div>
        )}
        <KeyField
          field={field}
          label={`輸入 ${info.name} API 金鑰`}
          placeholder="貼上 API 金鑰"
          disabled={checking || passed}
          describedBy={statusId}
          invalid={phase.kind === "failed"}
          onFilled={(f) => {
            setFilled(f);
            if (phase.kind === "failed") setPhase({ kind: "idle" });
          }}
        />
        <div className="set-tip">
          {host === undefined ? null : <p>金鑰會送到自訂端點 {host}。</p>}
          <p>建議改用有額度上限的專用金鑰，金鑰將加密儲存於本機金鑰庫。</p>
          <a href={info.console.url} target="_blank" rel="noreferrer">
            前往 {info.console.name} 取得金鑰
            <Icon name="external" size={14} />
          </a>
        </div>
        <div id={statusId} role="status" aria-live="polite">
          {checking ? (
            <>
              <StatusLine tone="busy">正在連線驗證金鑰…</StatusLine>
              <p className="set-note">關閉視窗不會中止驗證，通過的金鑰仍會儲存。</p>
            </>
          ) : null}
          {phase.kind === "passed" || phase.kind === "failed" ? (
            <StatusLine tone={TONE[phase.kind]}>{phase.text}</StatusLine>
          ) : null}
          {phase.kind === "idle" && !byok.live ? (
            <StatusLine tone="warn">本機端離線，連上後才能驗證金鑰。</StatusLine>
          ) : phase.kind === "idle" && state === undefined ? (
            <StatusLine tone="busy">{loadText(byok)}</StatusLine>
          ) : null}
        </div>
      </form>
    </Modal>
  );
}
