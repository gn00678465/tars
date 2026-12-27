import { useState } from "react";
import { type ByokProvider, PROVIDERS, providerInfo } from "../../byok/providers.ts";
import type { Byok } from "../../byok/useByok.ts";
import { KeyDialog } from "./KeyDialog.tsx";
import { includes, Modal, RowButton, SearchField } from "./parts.tsx";

export function AddItem(props: {
  phone: boolean;
  byok: Byok | undefined;
  onMcp?: () => void;
  /** A provider that has its key: its page, in place of the key form. */
  onExisting: (provider: ByokProvider) => void;
  onAdded: (provider: ByokProvider) => void;
  onClose: () => void;
}) {
  const { phone, byok, onMcp, onClose } = props;
  const [step, setStep] = useState<"menu" | "providers" | ByokProvider>("menu");
  const [query, setQuery] = useState("");
  const go = (to: typeof step) => {
    setQuery("");
    setStep(to);
  };
  if (step === "menu") {
    const items = [
      ...(byok === undefined
        ? []
        : [
            <RowButton
              key="模型供應商 provider"
              icon="layers"
              name="模型供應商"
              onClick={() => go("providers")}
            />,
          ]),
      ...(onMcp === undefined
        ? []
        : [
            <RowButton
              key="MCP 伺服器 remote"
              icon="globe"
              name="MCP 伺服器"
              value="Remote MCP"
              onClick={onMcp}
            />,
          ]),
      <RowButton
        key="Skill 技能"
        icon="puzzle"
        name="Skill"
        value="在電腦終端管理"
        plain
        disabled
      />,
    ].filter((row) => includes(query, row.key ?? ""));
    return (
      <Modal phone={phone} title="在此新增" onClose={onClose}>
        <SearchField label="搜尋" value={query} onChange={setQuery} />
        <p className="set-group">項目</p>
        {items.length === 0 ? <NoMatch /> : <div className="set-card inset">{items}</div>}
      </Modal>
    );
  }
  if (step === "providers") {
    const shown = PROVIDERS.filter((p) => includes(query, p.name, p.id));
    return (
      <Modal phone={phone} title="選擇模型供應商" onBack={() => go("menu")} onClose={onClose}>
        <SearchField label="搜尋模型供應商" value={query} onChange={setQuery} />
        <p className="set-group">模型供應商</p>
        {shown.length === 0 ? (
          <NoMatch />
        ) : (
          <div className="set-card inset">
            {shown.map((p) => {
              const has = byok?.data?.providers.find((x) => x.id === p.id)?.key.state === "set";
              return (
                <RowButton
                  key={p.id}
                  badge={p.badge}
                  name={p.name}
                  {...(has ? { value: "已設定" } : {})}
                  onClick={() => (has ? props.onExisting(p.id) : go(p.id))}
                />
              );
            })}
          </div>
        )}
      </Modal>
    );
  }
  if (byok === undefined) return null;
  return (
    <KeyDialog
      phone={phone}
      provider={providerInfo(step)}
      byok={byok}
      adding={{ onBack: () => go("providers"), onDone: () => props.onAdded(step) }}
      onClose={onClose}
    />
  );
}

const NoMatch = () => <p className="set-none">找不到符合的項目</p>;
