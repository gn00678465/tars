import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import {
  type ByokProviderState,
  endpointInput,
  originOf,
  type ProviderInfo,
} from "../../byok/providers.ts";
import { failureText, keyFailure } from "../../byok/text.ts";
import type { Byok } from "../../byok/useByok.ts";
import { KeyField } from "./KeyField.tsx";
import { StatusLine } from "./parts.tsx";

/**
 * 連線 > 進階. A key belongs to the host it was given for: a move to another host asks for that
 * host's key, and without one says that the present key goes.
 */
export function EndpointForm(props: {
  provider: ProviderInfo;
  state: ByokProviderState;
  locked: boolean;
  save: Byok["saveEndpoint"];
  onSaved: (text: string) => void;
}) {
  const { provider: info, state } = props;
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const leaving = useRef(new AbortController());
  const now = (state.baseUrl ?? `https://${info.endpoint}`).replace(/^https:\/\//, "");
  const [typed, setTyped] = useState(now);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  useEffect(() => {
    const left = new AbortController();
    leaving.current = left;
    return () => left.abort();
  }, []);
  // Saved here or elsewhere: the form shows the address in use.
  useEffect(() => setTyped(now), [now]);
  const input = endpointInput(info, typed);
  const same = input.ok && input.baseUrl === state.baseUrl;
  const moves =
    input.ok && state.key.state !== "none" && input.origin !== originOf(info, state.baseUrl);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!input.ok) return setError(input.text);
    const key = moves ? (field.current?.value.trim() ?? "") : "";
    const { signal } = leaving.current;
    setBusy(true);
    setError(undefined);
    const reply = await props.save({
      provider: info.id,
      revision: state.revision,
      baseUrl: input.baseUrl,
      signal,
      ...(key === "" ? {} : { key }),
    });
    if (reply.kind === "ok" && field.current !== null) field.current.value = "";
    if (reply.kind === "ok")
      props.onSaved(
        reply.keyCleared === true
          ? "端點已儲存。主機已改變，舊金鑰已刪除，請新增金鑰。"
          : "端點已儲存。",
      );
    if (signal.aborted) return;
    setBusy(false);
    if (reply.kind === "ok") return;
    if (key === "") return setError(failureText(reply));
    const f = keyFailure(reply);
    if (!f.keeps && field.current !== null) field.current.value = "";
    setError(f.text);
  };
  return (
    <form className="set-advanced" onSubmit={(e) => void submit(e)}>
      <label className="mcp-field-label" htmlFor={`${id}-url`}>
        端點位址（僅支援 HTTPS）
      </label>
      <div className="set-endpoint">
        <div className="set-url">
          <span aria-hidden="true">https://</span>
          <input
            id={`${id}-url`}
            className="mcp-input"
            inputMode="url"
            maxLength={2_048}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={error !== undefined}
            aria-describedby={`${id}-note`}
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value);
              setError(undefined);
            }}
          />
        </div>
        <button className="mcp-btn go" type="submit" disabled={props.locked || busy || same}>
          儲存端點
        </button>
      </div>
      <div id={`${id}-note`} aria-live="polite">
        {error === undefined ? (
          <p className="set-note">只接受 HTTPS 外部端點，不支援明文或區網位址。</p>
        ) : (
          <StatusLine tone="warn">{error}</StatusLine>
        )}
      </div>
      {moves ? (
        <>
          <StatusLine tone="warn">
            主機會改變：目前的金鑰不會送到新主機，儲存時會被刪除。
          </StatusLine>
          <KeyField
            field={field}
            label="新主機的金鑰（留空則只換端點）"
            placeholder="貼上 API 金鑰"
            disabled={busy}
            describedBy={`${id}-note`}
            invalid={false}
            onFilled={() => setError(undefined)}
          />
        </>
      ) : null}
      <p className="set-note">金鑰儲存在本機金鑰庫。</p>
    </form>
  );
}
