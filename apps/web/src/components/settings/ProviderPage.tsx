import { type ReactNode, useState } from "react";
import {
  type ByokModel,
  type ByokProvider,
  type ByokProviderState,
  providerInfo,
} from "../../byok/providers.ts";
import { failureText, loadText } from "../../byok/text.ts";
import type { Byok, ByokReply } from "../../byok/useByok.ts";
import { AliasDialog } from "./AliasDialog.tsx";
import { EndpointForm } from "./EndpointForm.tsx";
import { KeyDialog } from "./KeyDialog.tsx";
import { ModelDialog } from "./ModelDialog.tsx";
import { ModelList } from "./ModelList.tsx";
import { Icon } from "../Icon.tsx";
import { Modal, Page, RowButton, Section, type Shell, StatusLine, useGone } from "./parts.tsx";

/** What is open over the page. An alias without a name is a new one, starting on `model`. */
export type Over =
  | { readonly kind: "key" | "delete" | "add-model" }
  | { readonly kind: "model"; readonly id: string }
  | { readonly kind: "alias"; readonly name?: string; readonly model: string };

const LINK: Record<ByokProviderState["key"]["state"], { dot: string; text: string }> = {
  set: { dot: "dot", text: "已連線 · API 金鑰" },
  none: { dot: "dot idle", text: "尚未設定金鑰" },
  unavailable: { dot: "dot off", text: "本機金鑰庫已鎖住，讀不到金鑰" },
};

const linkOf = (p: ByokProviderState) =>
  p.key.state === "set" && !p.enabled
    ? { dot: "dot idle", text: "未啟用 · API 金鑰" }
    : LINK[p.key.state];

export function ProviderPage(props: {
  shell: Shell;
  provider: ByokProvider;
  byok: Byok;
  modelsAt: string | undefined;
  added: boolean;
  onToast: (text: string) => void;
  onBack: () => void;
}) {
  const { byok, onToast, shell } = props;
  const { phone } = shell;
  const { data } = byok;
  const info = providerInfo(props.provider);
  const [over, setOver] = useState<Over | undefined>(undefined);
  const [advanced, setAdvanced] = useState(true);
  const [error, setError] = useState<string | undefined>(undefined);
  // An answer may come after its dialog was closed: it shuts that one, not the one open now.
  const close = () => setOver((now) => (now === over ? undefined : now));
  const gone = useGone();
  const state = data?.providers.find((p) => p.id === info.id);

  const run = async (write: () => Promise<ByokReply>, done?: string): Promise<ByokReply> => {
    setError(undefined);
    const reply = await write();
    if (reply.kind === "failed") setError(failureText(reply));
    else if (done !== undefined) onToast(done);
    return reply;
  };

  const page = (children: ReactNode) => (
    <Page
      shell={shell}
      title={`${info.name} 設定`}
      headless
      onBack={props.onBack}
      right={
        <a className="set-out" href={info.console.url} target="_blank" rel="noreferrer">
          {phone ? "Console" : info.console.name}
          <Icon name="external" size={14} />
        </a>
      }
    >
      {children}
    </Page>
  );

  if (data === undefined || state === undefined)
    return page(
      <div className="set-loading" role="status">
        <p>{loadText(byok)}</p>
        {byok.live && byok.failed !== undefined ? (
          <button className="mcp-btn" type="button" onClick={() => void byok.reload()}>
            重新載入
          </button>
        ) : null}
      </div>,
    );

  const models = data.models.filter((m) => m.provider === info.id);
  const locked = byok.busy || !byok.live;
  const link = linkOf(state);
  const model = over?.kind === "model" ? models.find((m) => m.id === over.id) : undefined;
  const refresh = async () => {
    const r = await run(() => byok.refresh(info.id));
    if (r.kind === "ok") onToast(refreshedText(r));
  };
  const toggle = (m: ByokModel, active: boolean) =>
    run(() =>
      byok.saveModels({
        revision: data.revision,
        models: [{ provider: info.id, id: m.id, active }],
      }),
    );

  return page(
    <>
      {props.added ? (
        <StatusLine tone="ok">已驗證並新增 {info.name}，以下為已偵測的模型清單。</StatusLine>
      ) : null}
      <div className="set-provider">
        <span className="set-badge" aria-hidden="true">
          {info.badge}
        </span>
        <div>
          <b>{info.name}</b>
          <p>
            <span className={link.dot} aria-hidden="true" />
            {link.text}
            {state.key.state === "set" && state.key.last4 !== undefined
              ? `（末四碼 ${state.key.last4}）`
              : ""}
          </p>
        </div>
      </div>
      <div aria-live="polite" className="set-live">
        {error === undefined ? null : <StatusLine tone="warn">{error}</StatusLine>}
        {byok.live ? null : <StatusLine tone="warn">本機端離線，連上後才能修改設定。</StatusLine>}
      </div>

      <ModelList
        models={models}
        aliases={data.aliases}
        locked={locked}
        hasKey={state.key.state === "set"}
        canAdd={info.byName === true}
        cut={data.modelsTotal > data.models.length}
        modelsAt={props.modelsAt}
        onToggle={(m, active) => void toggle(m, active)}
        onOver={setOver}
        onRefresh={() => void refresh()}
      />

      <Section title="連線">
        <div className="set-card">
          <RowButton
            name="金鑰"
            value={
              state.key.state === "none"
                ? "未設定 · 新增金鑰"
                : `已設定 · ${phone ? "更新" : "更新金鑰"}`
            }
            disabled={locked}
            onClick={() => setOver({ kind: "key" })}
          />
          <button
            className="set-row"
            type="button"
            aria-expanded={advanced}
            onClick={() => setAdvanced(!advanced)}
          >
            <span className="set-name">進階</span>
            <Icon name={advanced ? "chevron-up" : "chevron"} size={16} className="set-chev" />
          </button>
          {advanced ? (
            <EndpointForm
              provider={info}
              state={state}
              locked={locked}
              save={byok.saveEndpoint}
              onSaved={onToast}
            />
          ) : null}
        </div>
      </Section>

      <Section title="管理">
        <div className="set-card">
          <button
            className="set-row warn"
            type="button"
            disabled={locked || state.key.state === "none"}
            onClick={() => setOver({ kind: "delete" })}
          >
            <span className="set-name">刪除</span>
          </button>
        </div>
        <p className="set-note">「刪除」會移除此供應商與本機金鑰，既有對話紀錄會保留。</p>
      </Section>

      {over?.kind === "key" ? (
        <KeyDialog
          phone={phone}
          provider={info}
          byok={byok}
          onSaved={() => {
            close();
            setError(undefined);
            onToast(`${info.name} 金鑰已驗證並儲存。`);
          }}
          onClose={close}
        />
      ) : null}
      {over?.kind === "delete" ? (
        <DeleteDialog
          phone={phone}
          name={info.name}
          busy={byok.busy}
          onClose={close}
          onDelete={async () => {
            const r = await run(
              () => byok.deleteKey(info.id, state.revision),
              `已刪除 ${info.name} 與它的本機金鑰。`,
            );
            if (gone()) return;
            if (r.kind === "ok") props.onBack();
            else close();
          }}
        />
      ) : null}
      {model === undefined ? null : (
        <ModelDialog
          key={model.id}
          phone={phone}
          provider={info}
          model={model}
          aliases={data.aliases}
          revision={data.revision}
          locked={!byok.live}
          save={byok.saveModels}
          onAlias={(name) =>
            setOver({
              kind: "alias",
              model: model.id,
              ...(name === undefined ? {} : { name }),
            })
          }
          onSaved={() => {
            close();
            onToast("模型設定已儲存。");
          }}
          onClose={close}
        />
      )}
      {over?.kind === "alias" ? (
        <AliasDialog
          phone={phone}
          name={over.name}
          start={{ provider: info.id, id: over.model }}
          data={data}
          locked={!byok.live}
          save={byok.saveModels}
          onSaved={(text) => {
            close();
            onToast(text);
          }}
          onClose={close}
        />
      ) : null}
      {over?.kind === "add-model" ? (
        <AddModelDialog
          phone={phone}
          locked={!byok.live}
          add={(id) => byok.refresh(info.id, id)}
          onSaved={(id) => {
            close();
            onToast(`已新增 ${id}，開啟開關後就能在對話中選用。`);
          }}
          onClose={close}
        />
      ) : null}
    </>,
  );
}

function refreshedText(r: Extract<ByokReply, { kind: "ok" }>): string {
  const c = r.refreshed;
  if (c === undefined || c.added + c.updated + c.retired === 0) return "模型清單已是最新。";
  return `模型清單已更新：新增 ${c.added}、變更 ${c.updated}、下架 ${c.retired}。`;
}

function DeleteDialog(props: {
  phone: boolean;
  name: string;
  busy: boolean;
  onDelete: () => Promise<void>;
  onClose: () => void;
}) {
  return (
    <Modal
      phone={props.phone}
      title={`刪除 ${props.name}？`}
      onClose={props.onClose}
      foot={
        <>
          <button className="mcp-btn" type="button" onClick={props.onClose}>
            取消
          </button>
          <button
            className="mcp-btn warn"
            type="button"
            disabled={props.busy}
            onClick={() => void props.onDelete()}
          >
            刪除
          </button>
        </>
      }
    >
      <p className="mcp-text">
        會移除此供應商與本機金鑰，之後要用需重新輸入金鑰。端點、模型設定與既有對話紀錄會保留。
      </p>
    </Modal>
  );
}

function AddModelDialog(props: {
  phone: boolean;
  locked: boolean;
  add: (id: string) => Promise<ByokReply>;
  onSaved: (id: string) => void;
  onClose: () => void;
}) {
  const [id, setId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  return (
    <Modal
      phone={props.phone}
      full
      title="新增模型"
      sub="OpenRouter"
      onClose={props.onClose}
      foot={
        <>
          <button className="mcp-btn" type="button" onClick={props.onClose}>
            取消
          </button>
          <button
            className="mcp-btn go"
            type="submit"
            form="set-add-model"
            disabled={busy || props.locked || id.trim() === ""}
          >
            新增
          </button>
        </>
      }
    >
      <form
        id="set-add-model"
        className="mcp-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(undefined);
          const reply = await props.add(id.trim());
          setBusy(false);
          if (reply.kind === "ok") props.onSaved(id.trim());
          else setError(failureText(reply));
        }}
      >
        <div className="mcp-field">
          <label className="mcp-field-label" htmlFor="set-model-id">
            模型 ID
          </label>
          <input
            id="set-model-id"
            className="mcp-input"
            maxLength={128}
            placeholder="供應商/模型名稱"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={id}
            onChange={(e) => setId(e.target.value)}
          />
        </div>
        <p className="set-note">OpenRouter 的模型很多，這裡只加入你指定的。ID 請照官網的寫法。</p>
        <div aria-live="polite">
          {busy ? <StatusLine tone="busy">正在向 OpenRouter 查詢…</StatusLine> : null}
          {error === undefined ? null : <StatusLine tone="warn">{error}</StatusLine>}
        </div>
      </form>
    </Modal>
  );
}
