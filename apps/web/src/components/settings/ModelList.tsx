import type { ByokAlias } from "@tars/protocol";
import { useId, useState } from "react";
import type { ByokModel } from "../../byok/providers.ts";
import { Icon } from "../Icon.tsx";
import { includes, SearchField, Switch } from "./parts.tsx";
import type { Over } from "./ProviderPage.tsx";

const byName = (a: ByokModel, b: ByokModel) =>
  Number(a.status === "retired") - Number(b.status === "retired") ||
  a.label.localeCompare(b.label, "en", { numeric: true });

export const aliasesOf = (aliases: readonly ByokAlias[], m: ByokModel) =>
  aliases.filter((a) => a.provider === m.provider && a.model === m.id);

/** A model an alias points at cannot be turned off until the alias moves. */
export function ModelList(props: {
  models: readonly ByokModel[];
  aliases: readonly ByokAlias[];
  locked: boolean;
  hasKey: boolean;
  canAdd: boolean;
  /** The local list is longer than one answer holds. */
  cut: boolean;
  modelsAt: string | undefined;
  onToggle: (model: ByokModel, active: boolean) => void;
  onOver: (over: Over) => void;
  onRefresh: () => void;
}) {
  const { models, locked } = props;
  const [open, setOpen] = useState(true);
  const [query, setQuery] = useState("");
  const [guarded, setGuarded] = useState<string | undefined>(undefined);
  const id = useId();
  const shown = models.filter((m) => includes(query, m.label, m.id)).toSorted(byName);
  return (
    <section className="set-card" aria-label="模型">
      <button
        className="set-row"
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <Icon name={open ? "chevron-up" : "chevron"} size={16} className="set-chev" />
        <span className="set-name">{open ? "隱藏模型" : "顯示模型"}</span>
        <span className="set-value num">{models.length}</span>
      </button>
      <div id={id} hidden={!open}>
        {models.length === 0 ? null : (
          <div className="set-find">
            <SearchField label="搜尋模型" value={query} onChange={setQuery} />
          </div>
        )}
        {shown.length === 0 ? (
          <p className="set-none">
            {models.length > 0
              ? "找不到符合的模型"
              : props.hasKey
                ? props.canAdd
                  ? "還沒有模型，請用「新增模型」加入。"
                  : "還沒有模型，請重新整理模型。"
                : "設定金鑰後才會列出模型。"}
          </p>
        ) : (
          <ul className="set-models" aria-label="模型清單" tabIndex={-1}>
            {shown.map((m) => {
              const names = aliasesOf(props.aliases, m);
              const on = m.status === "active";
              const first = names[0];
              return (
                <li key={m.id}>
                  <div className="set-model">
                    <button
                      className={on ? "set-model-name" : "set-model-name off"}
                      type="button"
                      onClick={() => props.onOver({ kind: "model", id: m.id })}
                    >
                      <span className="set-label" title={m.id}>
                        {m.label}
                      </span>
                      {m.isDefault ? <span className="mcp-tag">預設</span> : null}
                      {m.status === "retired" ? <span className="mcp-tag">已下架</span> : null}
                      {names.map((a) => (
                        <span key={a.name} className="mcp-tag">
                          別名：{a.name}
                        </span>
                      ))}
                    </button>
                    <Switch
                      label={`啟用 ${m.label}`}
                      on={on}
                      disabled={m.status === "retired" && !on}
                      waiting={locked}
                      onChange={(next) => {
                        if (!next && first !== undefined) return setGuarded(m.id);
                        setGuarded(undefined);
                        props.onToggle(m, next);
                      }}
                    />
                    <Icon name="chevron-right" size={16} className="set-chev" />
                  </div>
                  {guarded === m.id && first !== undefined ? (
                    <div className="set-guard" role="alert">
                      <span>別名「{first.name}」正指向此模型，停用前請先變更別名。</span>
                      <button
                        className="mcp-btn"
                        type="button"
                        onClick={() =>
                          props.onOver({ kind: "alias", name: first.name, model: m.id })
                        }
                      >
                        變更別名
                      </button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {props.canAdd ? (
          <button
            className="set-row deep"
            type="button"
            disabled={locked || !props.hasKey}
            onClick={() => props.onOver({ kind: "add-model" })}
          >
            <Icon name="plus" size={16} />
            <span className="set-name">新增模型</span>
            <Icon name="chevron-right" size={16} className="set-chev" />
          </button>
        ) : null}
        {props.cut ? (
          <p className="set-none">
            清單太長，這裡沒有全部列出。其餘的請在本機終端用 tars models 管理。
          </p>
        ) : null}
      </div>
      {props.modelsAt === undefined ? null : (
        <div className="set-row static">
          <span className="set-name">模型清單更新日期（所有供應商）</span>
          <span className="set-value num">{props.modelsAt}</span>
        </div>
      )}
      <button
        className="set-row"
        type="button"
        disabled={locked || !props.hasKey}
        onClick={props.onRefresh}
      >
        <Icon name="refresh" size={16} />
        <span className="set-name">重新整理模型</span>
      </button>
    </section>
  );
}
