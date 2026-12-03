import type { WireModel } from "@tars/protocol";
import { type RefObject, useState } from "react";
import { reasonText } from "../reasons.ts";
import { Panel } from "./Panel.tsx";
import { type EffortControl, useMenus } from "./RunSetup.tsx";
import { providerName } from "./StatusBar.tsx";

export interface Spend {
  readonly text: string;
  readonly stopped: boolean;
}

/** Beside a provider's name in either model menu: its spending, or a red tag once stopped. */
export function SpendText(props: { spend: Spend | undefined; className?: string }) {
  if (props.spend === undefined) return null;
  return props.spend.stopped ? (
    <span className="sg-tag error">{props.spend.text}</span>
  ) : (
    <span className={props.className ?? "mono provider-group-sub"}>{props.spend.text}</span>
  );
}

export interface ModelRef {
  readonly provider: string;
  readonly id: string;
}

const same = (a: ModelRef | undefined, b: ModelRef | undefined) =>
  a !== undefined && b !== undefined && a.provider === b.provider && a.id === b.id;

const COST = "新對話第一則請求以全價計費，之後才吃得到快取。";

export const windowText = (w: number) =>
  w >= 1_000_000 ? `${(w / 1_000_000).toLocaleString("en-US")}M` : `${Math.round(w / 1000)}K`;

/**
 * The prototype's model sheet (ui_spec 5.x): a new conversation's model, or another model to
 * fork this conversation into (`from`). A model the local end cannot use is shown, not
 * choosable, with the reason.
 */
export function ModelSheet(props: {
  models: readonly WireModel[];
  picked: ModelRef | undefined;
  from?: { readonly title: string; readonly model: ModelRef };
  onConfirm: (model: ModelRef) => void;
  onClose: () => void;
  phone: boolean;
  /** The composer's model button: on a wider screen the sheet rises from it. */
  at?: RefObject<HTMLButtonElement | null>;
  /** A provider's spending, from status; past its stop threshold its models cannot be chosen. */
  spend?: (provider: string) => Spend | undefined;
  /**
   * The effort of the model the next message goes to, named: on a phone this sheet is the only
   * way to it from the composer, the model picked here not yet confirmed.
   */
  effort?: { readonly control: EffortControl; readonly label: string };
}) {
  const menus = useMenus();
  const usable = (m: WireModel) =>
    m.unusable === undefined &&
    !same(m, props.from?.model) &&
    props.spend?.(m.provider)?.stopped !== true;
  const [choice, setChoice] = useState<ModelRef | undefined>(() => {
    const start =
      props.models.find((m) => same(m, props.picked)) ?? props.models.find((m) => m.isDefault);
    const pick = start !== undefined && usable(start) ? start : props.models.find(usable);
    // Only the ref: turn.submit's model is a strictObject, and a whole WireModel (label, window…)
    // makes the local end answer bad_message when the owner confirms the model already picked.
    return pick === undefined ? undefined : { provider: pick.provider, id: pick.id };
  });
  const providers = [...new Set(props.models.map((m) => m.provider))];
  const fork = props.from !== undefined;
  return (
    <Panel
      phone={props.phone}
      {...(props.at === undefined ? {} : { at: { ref: props.at, side: "top" as const } })}
      title={fork ? "以另一個模型接續對話" : "選擇模型"}
      titleId="model-sheet-title"
      wide
      onClose={props.onClose}
      foot={
        <>
          <span>模型綁在對話上；換模型會開新對話接續</span>
          <button
            className="sg-btn sg-btn-primary"
            type="button"
            disabled={choice === undefined}
            onClick={() => {
              if (choice !== undefined) props.onConfirm(choice);
            }}
          >
            {fork ? "建立接續對話" : "使用這個模型"}
          </button>
        </>
      }
    >
      {props.from === undefined ? null : (
        <div className="fork-banner">
          <span>
            來源對話：{props.from.title}（原模型{" "}
            {props.models.find(
              (m) => m.provider === props.from?.model.provider && m.id === props.from.model.id,
            )?.label ?? props.from.model.id}
            ）
          </span>
        </div>
      )}
      {props.models.length === 0 ? (
        <div className="task-notice warn">
          <div className="task-notice-body">
            <div className="task-notice-title">還沒有可用的模型</div>
            <div className="task-notice-desc">請在本機終端更新模型清單：tars models refresh</div>
          </div>
        </div>
      ) : (
        providers.map((p) => (
          <div className="provider-group" key={p} role="group" aria-label={providerName(p)}>
            <div className="provider-group-head">
              <span>{providerName(p)}</span>
              <SpendText spend={props.spend?.(p)} />
            </div>
            {props.models
              .filter((m) => m.provider === p)
              .map((m) => (
                <button
                  key={m.id}
                  className={same(m, choice) ? "model-option selected" : "model-option"}
                  type="button"
                  aria-pressed={same(m, choice)}
                  disabled={!usable(m)}
                  onClick={() => setChoice({ provider: m.provider, id: m.id })}
                >
                  <div>
                    <div className="model-option-name">
                      {m.label}
                      {m.isDefault ? <span className="sg-tag">預設</span> : null}
                      {same(m, props.from?.model) ? <span className="sg-tag">目前</span> : null}
                    </div>
                    <div className="mono model-option-id">
                      {m.unusable === undefined ? m.id : `${m.id}：${reasonText(m.unusable)}`}
                    </div>
                  </div>
                  {m.window === undefined ? null : (
                    <span className="mono model-option-ctx">{windowText(m.window)}</span>
                  )}
                </button>
              ))}
          </div>
        ))
      )}
      {props.effort === undefined ||
      props.effort.control.levels.length === 0 ||
      menus === undefined ? null : (
        <menus.default effort={props.effort.control} title={`推理強度（${props.effort.label}）`} />
      )}
      {fork ? (
        <div className="task-notice warn">
          <div className="task-notice-body">
            <div className="task-notice-title">從這個對話最後一則完整的回覆分叉</div>
            <div className="task-notice-desc">之前的內容照原樣帶過去。{COST}</div>
          </div>
        </div>
      ) : null}
    </Panel>
  );
}

/**
 * Above the composer while the next message will fork a conversation into another model: what it
 * costs, and a way back.
 */
export function ForkBanner(props: { title: string; label: string; onCancel: () => void }) {
  return (
    <div className="task-notice active" role="status">
      <div className="task-notice-body">
        <div className="task-notice-title">
          下一則訊息會用 {props.label} 開新對話，從「{props.title}」分叉
        </div>
        <div className="task-notice-desc">{COST}</div>
      </div>
      <button className="sg-btn sg-btn-sm" type="button" onClick={props.onCancel}>
        取消
      </button>
    </div>
  );
}
