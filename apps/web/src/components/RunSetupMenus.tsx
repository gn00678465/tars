import type { WireModel } from "@tars/protocol";
import { type KeyboardEvent, type RefObject, useEffect, useRef, useState } from "react";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { reasonText } from "../reasons.ts";
import { Icon } from "./Icon.tsx";
import { type ForkFrom, type ModelRef, type Spend, usd } from "./ModelSheet.tsx";
import { Panel } from "./Panel.tsx";
import {
  type ApprovalMode,
  type EffortControl,
  effortShort,
  isModel,
  type ModeControl,
} from "./RunSetup.tsx";
import { providerName } from "./StatusBar.tsx";
import "./composer.css";

/**
 * The effort as the prototype's thick track (mobile-08): a stop for each level the model takes,
 * their names under it. Shown, not hidden, while it cannot be changed, with why.
 */
function EffortSlider(props: {
  effort: EffortControl;
  thumb: RefObject<HTMLInputElement | null>;
  /** Opened by /effort: the focus goes to the thumb once this is drawn. */
  focus: boolean;
}) {
  const { focus, thumb } = props;
  // Drawn after the menu opened when it was opened before its chunk came (useMenus): Base UI's
  // first focus missed it then.
  useEffect(() => {
    if (focus) thumb.current?.focus();
  }, [focus, thumb]);
  const e = props.effort;
  const at = Math.max(0, e.levels.indexOf(e.current ?? ""));
  const off = e.disabled !== undefined || e.levels.length < 2;
  return (
    // data-n places the stops and their names (composer.css): no style attribute (CSP).
    <div className="effort" data-n={e.levels.length}>
      <div className="ehead">
        <span>推理強度</span>
        <b>{e.current === undefined ? "不適用" : effortShort(e.current)}</b>
      </div>
      <Slider
        value={at}
        min={0}
        max={Math.max(1, e.levels.length - 1)}
        step={1}
        disabled={off}
        onValueChange={(v: number) => {
          const level = e.levels[v];
          if (level !== undefined && level !== e.current) e.onPick(level);
        }}
      >
        <SliderControl className="pslider">
          <SliderTrack className="prail">
            <SliderIndicator className="pfill" />
            <span className="pdots" aria-hidden="true">
              {e.levels.map((l, i) => (
                <i key={l} className={i < at ? "pdot in" : "pdot"} />
              ))}
            </span>
            <SliderThumb
              className="pthumb"
              aria-label="推理強度"
              getAriaValueText={(_t: string, v: number) => effortShort(e.levels[v] ?? "")}
              inputRef={thumb}
            />
          </SliderTrack>
        </SliderControl>
      </Slider>
      <div className="elabels" aria-hidden="true">
        {e.levels.map((l, i) => (
          <span key={l} className={i === at ? "on" : undefined}>
            {effortShort(l)}
          </span>
        ))}
      </div>
      <p className="note">越往右，想得越久，花費越多。</p>
      {e.movedFrom === undefined || e.current === undefined ? null : (
        <p className="note t-warn">
          這個模型不支援推理 {effortShort(e.movedFrom)}，改用 {effortShort(e.current)}
        </p>
      )}
      {e.disabled === undefined ? null : <p className="note">{e.disabled}</p>}
    </div>
  );
}

export const BOUND_NOTE = "推理強度可隨時調整；已有內容的對話若要換模型，請點回覆下方的分叉鈕。";

const matches = (m: WireModel, q: string) =>
  q === "" || [m.label, m.id, providerName(m.provider)].some((t) => t.toLowerCase().includes(q));

/**
 * The model menu (mobile-08, desktop-02): a sheet on a phone, a 340px popover over its button
 * elsewhere. Models grouped by provider with the provider's spending; a provider past its stop
 * line has its models faded and off. In a conversation with content the models are listed and
 * off, the effort still set here (D8 4). Opened from a reply's fork button it is 從此處分叉: a
 * pick forks from that reply (D8 1, 2).
 */
export function ModelMenu(props: {
  models: readonly WireModel[];
  current: ModelRef | undefined;
  spend: (provider: string) => Spend | undefined;
  /** The conversation has content: its model is fixed. */
  bound?: boolean;
  /** The level the next message goes with; absent from a local end that lists none. */
  effort?: EffortControl;
  fork?: ForkFrom;
  /** Opened by /effort: the focus starts on the slider. */
  toEffort?: boolean;
  phone: boolean;
  /** The button it rises from on a wider screen. */
  at?: RefObject<HTMLElement | null>;
  onChoose: (model: ModelRef, fork: ForkFrom | undefined) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const thumb = useRef<HTMLInputElement>(null);
  const q = query.trim().toLowerCase();
  const shown = props.models.filter((m) => matches(m, q));
  const providers = [...new Set(shown.map((m) => m.provider))];
  const bound = props.bound === true && props.fork === undefined;
  const e = props.effort;
  return (
    <Panel
      phone={props.phone}
      {...(props.at === undefined ? {} : { at: { ref: props.at, side: "top" as const } })}
      title={props.fork === undefined ? "模型" : "從此處分叉"}
      titleId="model-menu-title"
      onClose={props.onClose}
      foot={bound ? <p className="switch-banner">{BOUND_NOTE}</p> : null}
    >
      <div className="run-menu model-menu">
        <div className="menu">
          <label className="search">
            <Icon name="search" size={14} />
            <input
              type="search"
              aria-label="搜尋模型"
              placeholder="搜尋模型…"
              value={query}
              onChange={(ev) => setQuery(ev.target.value)}
            />
          </label>
          {props.models.length === 0 ? (
            <div className="empty">
              <p>還沒有可用的模型</p>
              <p className="note">請在本機終端更新模型清單：tars models refresh</p>
            </div>
          ) : shown.length === 0 ? (
            <p className="empty note">找不到符合的模型</p>
          ) : (
            providers.map((p) => {
              const spend = props.spend(p);
              const stopped = spend?.stopped === true;
              return (
                <div key={p} role="group" aria-label={providerName(p)}>
                  <div className="grp">
                    <span>{providerName(p)}</span>
                    {spend === undefined ? null : (
                      <span className={stopped ? "num t-warn" : "num"}>
                        {spend.period} ${spend.spentUsd.toFixed(2)}
                        {stopped ? " · 達上限" : ""}
                      </span>
                    )}
                  </div>
                  {shown
                    .filter((x) => x.provider === p)
                    .map((x) => {
                      const on = isModel(x, props.current);
                      const faded = stopped || x.unusable !== undefined;
                      return (
                        <button
                          key={x.id}
                          type="button"
                          className={["item", on ? "sel" : "", faded ? "off" : ""].join(" ").trim()}
                          aria-pressed={on}
                          disabled={bound || faded}
                          onClick={() =>
                            props.onChoose({ provider: x.provider, id: x.id }, props.fork)
                          }
                        >
                          <b>{x.label}</b>
                          {/* A stopped provider's tag says why; serve also marks its models
                              budget_stopped (mobile-08 draws the tag alone). */}
                          {x.unusable === undefined || stopped ? null : (
                            <span className="sub">{reasonText(x.unusable)}</span>
                          )}
                          <span className="sp" />
                          {stopped && spend !== undefined ? (
                            <span className="tag">
                              {props.phone
                                ? `超過${spend.period} ${usd(spend.capUsd)} 上限`
                                : `達${spend.period} ${usd(spend.capUsd)} 上限`}
                            </span>
                          ) : on ? (
                            <Icon name="check" size={14} />
                          ) : null}
                        </button>
                      );
                    })}
                </div>
              );
            })
          )}
        </div>
        {e === undefined || e.levels.length === 0 ? null : (
          <EffortSlider effort={e} thumb={thumb} focus={props.toEffort === true} />
        )}
      </div>
    </Panel>
  );
}

/** Manual and Auto as the mode menu says them (mobile-07). */
export const MODES: readonly { mode: ApprovalMode; name: string; rule: string }[] = [
  { mode: "manual", name: "Manual", rule: "每次執行寫入／外部或須核准的動作都先問你" },
  { mode: "auto", name: "Auto", rule: "這個對話裡你核准過的相同動作，不再出卡" },
];

const FULL_RULE =
  "這個對話一律直接執行，不出核准卡。危險操作仍會問你（例如 MCP 破壞性或定義變更、危險子指令）";
const SHARED = "Manual 與 Auto 所有裝置共用。";
const FULL_NOTE = "全面放行只對這個對話有效，本機端重啟後失效。";

/** Arrows move along a radio group's options, as a native one's do; picking stays a press. */
function roam(e: KeyboardEvent<HTMLElement>) {
  const by =
    e.key === "ArrowDown" || e.key === "ArrowRight"
      ? 1
      : e.key === "ArrowUp" || e.key === "ArrowLeft"
        ? -1
        : 0;
  if (by === 0) return;
  e.preventDefault();
  const all = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=radio]")];
  const at = all.indexOf(document.activeElement as HTMLElement);
  all[(at + by + all.length) % all.length]?.focus();
}

/**
 * 核准模式 (mobile-07): Manual and Auto, shared by every device; full access, only for this
 * conversation and only from a local end that says access; then this conversation's
 * allow-for-this-conversation rules, each with 撤銷. Picking full access asks first (onAskFull);
 * leaving it is sent straight away.
 */
export function ModeMenu(props: {
  mode: ModeControl;
  phone: boolean;
  at?: RefObject<HTMLElement | null>;
  onAskFull: () => void;
}) {
  const a = props.mode;
  const access = a.access;
  const full = access?.full === true;
  const chosen = full ? "full" : a.current;
  const close = () => a.onOpen(false);
  const pick = (c: ApprovalMode | "full") => {
    if (c === "full") return full ? close() : props.onAskFull();
    if (full) access?.onFull(false);
    if (c !== a.current) a.onPick(c);
    close();
  };
  const options: readonly { mode: ApprovalMode | "full"; name: string; rule: string }[] = [
    ...MODES,
    ...(access === undefined ? [] : [{ mode: "full" as const, name: "全面放行", rule: FULL_RULE }]),
  ];
  const allows = access?.allows ?? [];
  return (
    <Panel
      phone={props.phone}
      {...(props.at === undefined ? {} : { at: { ref: props.at, side: "top" as const } })}
      title="核准模式"
      titleId="mode-menu-title"
      onClose={close}
      foot={<p className="note">{access === undefined ? SHARED : SHARED + FULL_NOTE}</p>}
    >
      <div className="run-menu mode-menu">
        <div className="opts" role="radiogroup" aria-labelledby="mode-menu-title" onKeyDown={roam}>
          {options.map((o) => {
            const on = o.mode === chosen;
            return (
              <button
                key={o.mode}
                type="button"
                role="radio"
                aria-checked={on}
                tabIndex={on ? 0 : -1}
                className="opt"
                onClick={() => pick(o.mode)}
              >
                <span className="rad" aria-hidden="true" />
                <span className="opt-text">
                  <b>{o.name}</b>
                  <span className="rule">{o.rule}</span>
                </span>
              </button>
            );
          })}
        </div>
        {access === undefined || allows.length === 0 ? null : (
          <section className="allows" aria-labelledby="allows-title">
            <h3 id="allows-title">此對話皆允許（{allows.length}）</h3>
            <ul>
              {allows.map((r) => (
                <li key={r.id}>
                  <span className="label">{r.label}</span>
                  <button
                    className="btn ghost slim"
                    type="button"
                    aria-label={`撤銷「${r.label}」`}
                    onClick={() => access.onRevoke(r.id)}
                  >
                    撤銷
                  </button>
                </li>
              ))}
            </ul>
            <button className="btn slim" type="button" onClick={() => access.onRevoke("all")}>
              全部撤銷
            </button>
          </section>
        )}
      </div>
    </Panel>
  );
}

/** The default focus, as an approval card's 拒絕: Base UI leaves a focus already inside alone. */
/**
 * Asked each time full access is picked (mobile-07b): what it lets through and what it still
 * asks. Cancel is the default and sends nothing.
 */
export function FullAccessConfirm(props: {
  /** The conversation's name; undefined for the new conversation the next message starts. */
  title: string | undefined;
  phone: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Panel
      phone={props.phone}
      title="這個對話開啟「全面放行」？"
      titleId="full-access-title"
      initialFocus={cancel}
      onClose={props.onClose}
      foot={
        <div className="run-menu confirm-acts">
          <button ref={cancel} className="btn" type="button" onClick={props.onClose}>
            取消（預設）
          </button>
          <button className="btn go-ext" type="button" onClick={props.onConfirm}>
            開啟全面放行
          </button>
        </div>
      }
    >
      <ul className="run-menu facts">
        <li>之後不再出卡，只擋危險清單。</li>
        <li>若對話讀過外部網頁或搜尋結果，一般寫入也會直接送出不問你。</li>
        <li>MCP 破壞性或定義變更呼叫、腳本危險子指令與重送仍會問你。</li>
        <li>花費上限照樣擋。</li>
        <li>
          {props.title === undefined
            ? "只對這個新對話有效；本機端重開後回到原本模式。"
            : `只對「${props.title}」有效；本機端重開後回到原本模式。`}
        </li>
      </ul>
    </Panel>
  );
}
