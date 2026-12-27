import type { ByokAlias, ByokModelEdit } from "@tars/protocol";
import { type FormEvent, useId, useState } from "react";
import type { ByokModel, ProviderInfo } from "../../byok/providers.ts";
import { failureText } from "../../byok/text.ts";
import type { Byok } from "../../byok/useByok.ts";
import { aliasesOf } from "./ModelList.tsx";
import { Modal, StatusLine, Switch } from "./parts.tsx";

/** "200,000", "200k" and "1M" as a count; undefined for anything else. */
export function tokensOf(text: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(text.replace(/[,\s]/g, ""));
  if (m === null) return undefined;
  const unit = { "": 1, k: 1_000, m: 1_000_000 }[(m[2] ?? "").toLowerCase()] ?? 1;
  const exact = Number(m[1]) * unit;
  // 4.1 * 1_000_000 is a hair under 4,100,000.
  const n = Math.round(exact);
  return Number.isSafeInteger(n) && n > 0 && Math.abs(exact - n) < 1e-6 ? n : undefined;
}

const grouped = (n: number | undefined) => (n === undefined ? "" : n.toLocaleString("en-US"));

export function ModelDialog(props: {
  phone: boolean;
  provider: ProviderInfo;
  model: ByokModel;
  aliases: readonly ByokAlias[];
  revision: string;
  locked: boolean;
  save: Byok["saveModels"];
  /** Opens an alias of this model, or a new one for it. */
  onAlias: (name: string | undefined) => void;
  onSaved: () => void;
  onClose: () => void;
}) {
  // As it was opened: what differs from it is the owner's, though the list may be reread meanwhile.
  const [m] = useState(props.model);
  const retired = props.model.status === "retired";
  const id = useId();
  const [label, setLabel] = useState(m.label);
  const [context, setContext] = useState(grouped(m.contextWindow));
  const [output, setOutput] = useState(grouped(m.maxOutput));
  const [reasoning, setReasoning] = useState(m.reasoning);
  const [active, setActive] = useState(m.status === "active");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const names = aliasesOf(props.aliases, m);
  const guard = names[0];

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const contextWindow = tokensOf(context);
    const maxOutput = tokensOf(output);
    if (label.trim() === "") return setError("名稱不能空白。");
    if (context !== grouped(m.contextWindow) && contextWindow === undefined)
      return setError("Context 視窗要是大於 0 的整數，例如 200,000 或 200k。");
    if (output !== grouped(m.maxOutput) && maxOutput === undefined)
      return setError("最大輸出要是大於 0 的整數，例如 64,000 或 64k。");
    const edit: ByokModelEdit = {
      provider: m.provider,
      id: m.id,
      ...(label.trim() === m.label ? {} : { label: label.trim() }),
      ...(contextWindow === undefined || contextWindow === m.contextWindow
        ? {}
        : { contextWindow }),
      ...(maxOutput === undefined || maxOutput === m.maxOutput ? {} : { maxOutput }),
      ...(reasoning === m.reasoning ? {} : { reasoning }),
      ...(active === (m.status === "active") ? {} : { active }),
    };
    if (Object.keys(edit).length === 2) return props.onClose();
    setBusy(true);
    setError(undefined);
    const reply = await props.save({ revision: props.revision, models: [edit] });
    setBusy(false);
    if (reply.kind === "ok") props.onSaved();
    else setError(failureText(reply));
  };

  const text = (
    key: string,
    name: string,
    value: string,
    onChange: (v: string) => void,
    numeric: boolean,
  ) => (
    <div className="set-detail">
      <label htmlFor={`${id}-${key}`}>{name}</label>
      <input
        id={`${id}-${key}`}
        className="mcp-input"
        maxLength={128}
        autoComplete="off"
        spellCheck={false}
        {...(numeric ? { placeholder: "未知" } : {})}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );

  return (
    <Modal
      phone={props.phone}
      full
      title={m.label}
      sub={`${props.provider.name} · ${m.id}`}
      onClose={props.onClose}
      foot={
        <>
          <button className="mcp-btn" type="button" onClick={props.onClose}>
            取消
          </button>
          <button
            className="mcp-btn go"
            type="submit"
            form={`${id}-form`}
            disabled={busy || props.locked}
          >
            {props.phone ? "儲存" : "儲存變更"}
          </button>
        </>
      }
    >
      <form id={`${id}-form`} onSubmit={(e) => void submit(e)}>
        {text("label", "名稱", label, setLabel, false)}
        {text("context", "Context 視窗", context, setContext, true)}
        {text("output", "最大輸出", output, setOutput, true)}
        <div className="set-detail">
          <span>推理</span>
          <Switch label="推理" on={reasoning} disabled={busy} onChange={setReasoning} />
        </div>
        <div className="set-detail">
          <span>狀態</span>
          <div className="set-seg" role="group" aria-label="模型狀態">
            <button
              type="button"
              aria-pressed={active}
              disabled={busy || (retired && !active)}
              onClick={() => setActive(true)}
            >
              已啟用
            </button>
            <button
              type="button"
              aria-pressed={!active}
              disabled={busy || guard !== undefined}
              onClick={() => setActive(false)}
            >
              未啟用
            </button>
          </div>
        </div>
        <div className="set-detail">
          <span>別名</span>
          <div className="set-aliases">
            {names.map((a) => (
              <button
                key={a.name}
                className="mcp-btn"
                type="button"
                aria-label={`編輯別名 ${a.name}`}
                onClick={() => props.onAlias(a.name)}
              >
                {a.name}
              </button>
            ))}
            {props.model.status === "active" ? (
              <button className="mcp-btn" type="button" onClick={() => props.onAlias(undefined)}>
                新增別名
              </button>
            ) : names.length === 0 ? (
              <span className="mcp-dim">啟用後才能設定</span>
            ) : null}
          </div>
        </div>
        {guard === undefined ? null : (
          <p className="set-note">別名「{guard.name}」正指向此模型，停用前請先變更別名。</p>
        )}
        <div aria-live="polite">
          {error === undefined ? null : <StatusLine tone="warn">{error}</StatusLine>}
        </div>
      </form>
    </Modal>
  );
}
