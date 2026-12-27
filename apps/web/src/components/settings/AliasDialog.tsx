import type { ByokAlias, ByokResult } from "@tars/protocol";
import { type FormEvent, useId, useState } from "react";
import type { ByokModel, ByokProvider } from "../../byok/providers.ts";
import { PROVIDERS } from "../../byok/providers.ts";
import { failureText } from "../../byok/text.ts";
import type { Byok } from "../../byok/useByok.ts";
import { Modal, StatusLine } from "./parts.tsx";

const refOf = (m: { readonly provider: ByokProvider; readonly id: string }) =>
  `${m.provider}/${m.id}`;

/** One alias, the others kept: the local end takes the whole list. */
export function AliasDialog(props: {
  phone: boolean;
  /** undefined: a new one. */
  name: string | undefined;
  start: { readonly provider: ByokProvider; readonly id: string };
  data: ByokResult;
  locked: boolean;
  save: Byok["saveModels"];
  onSaved: (text: string) => void;
  onClose: () => void;
}) {
  const { data, name: before } = props;
  const form = useId();
  const [name, setName] = useState(before ?? "");
  const [target, setTarget] = useState(refOf(props.start));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const active = data.models.filter((m) => m.status === "active" || refOf(m) === target);
  const save = async (aliases: ByokAlias[], text: string) => {
    setBusy(true);
    setError(undefined);
    const reply = await props.save({ revision: data.revision, aliases });
    setBusy(false);
    if (reply.kind === "ok") props.onSaved(text);
    else setError(failureText(reply));
  };
  const others = data.aliases.filter((a) => a.name !== before);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const m: ByokModel | undefined = active.find((x) => refOf(x) === target);
    if (m === undefined) return;
    if (others.some((a) => a.name === name)) return setError(`別名「${name}」已經存在。`);
    void save(
      [...others, { name, provider: m.provider, model: m.id }],
      `別名「${name}」已指向 ${m.label}。`,
    );
  };
  return (
    <Modal
      phone={props.phone}
      full
      title={before === undefined ? "新增別名" : "編輯別名"}
      {...(before === undefined ? {} : { sub: before })}
      onClose={props.onClose}
      foot={
        <>
          {before === undefined ? null : (
            <button
              className="mcp-btn set-remove"
              type="button"
              disabled={busy || props.locked}
              onClick={() => void save(others, `別名「${before}」已刪除。`)}
            >
              刪除別名
            </button>
          )}
          <button className="mcp-btn" type="button" onClick={props.onClose}>
            取消
          </button>
          <button
            className="mcp-btn go"
            type="submit"
            form={form}
            disabled={busy || props.locked || name === ""}
          >
            儲存別名
          </button>
        </>
      }
    >
      <form id={form} className="mcp-form" onSubmit={submit}>
        {before === undefined ? (
          <div className="mcp-field">
            <label className="mcp-field-label" htmlFor={`${form}-name`}>
              別名
            </label>
            <input
              id={`${form}-name`}
              className="mcp-input"
              maxLength={32}
              pattern="[a-z0-9][a-z0-9\-]{0,31}"
              title="小寫英數與連字號，開頭不能是連字號"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
        ) : null}
        <div className="mcp-field">
          <label className="mcp-field-label" htmlFor={`${form}-target`}>
            指向模型
          </label>
          <span className="mcp-select set-select">
            <select
              id={`${form}-target`}
              value={target}
              onChange={(e) => setTarget(e.target.value)}
            >
              {PROVIDERS.map((p) => {
                const own = active.filter((m) => m.provider === p.id);
                return own.length === 0 ? null : (
                  <optgroup key={p.id} label={p.name}>
                    {own.map((m) => (
                      <option key={m.id} value={refOf(m)}>
                        {m.label}
                      </option>
                    ))}
                  </optgroup>
                );
              })}
            </select>
          </span>
        </div>
        <p className="set-note">既有對話會維持原本使用的模型，不影響歷史紀錄。</p>
        <div aria-live="polite">
          {error === undefined ? null : <StatusLine tone="warn">{error}</StatusLine>}
        </div>
      </form>
    </Modal>
  );
}
