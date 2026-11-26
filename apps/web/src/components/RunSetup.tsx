import type { WireModel } from "@tars/protocol";
import { type FocusEvent, type Ref, useRef } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { Icon } from "./Icon.tsx";
import { type ModelRef, type Spend, SpendText, windowText } from "./ModelSheet.tsx";
import { reasonText } from "../reasons.ts";
import { providerName } from "./StatusBar.tsx";
import { Panel } from "./Panel.tsx";

/** The local end's levels, lowest first: how a level the model lacks is moved, as it moves it. */
const ORDER = ["low", "medium", "high", "xhigh", "max"];

const NAMES: Readonly<Record<string, string>> = {
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "極高",
  max: "最高",
};

const NOTES: Readonly<Record<string, string>> = {
  low: "回應最快，思考最少",
  medium: "預設平衡（建議）",
  high: "較仔細，花費較高",
  xhigh: "深度推理，等待較久",
  max: "最高推理上限",
};

/** What a level is for, as the prototype says it; none for a level the page does not know. */
export const effortNote = (level: string): string | undefined => NOTES[level];

/** A level the page does not know is shown by its name. */
export const effortName = (level: string) => NAMES[level] ?? level;

/**
 * The level a turn on a model with `levels` goes with, as the local end's effectiveEffort picks
 * it: the one wanted, else the nearest below, else the lowest. None when the model takes none.
 */
export function clampEffort(
  levels: readonly string[],
  wanted: string | undefined,
): string | undefined {
  if (levels.length === 0) return undefined;
  if (wanted === undefined) return levels.includes("medium") ? "medium" : levels[0];
  if (levels.includes(wanted)) return wanted;
  const below = levels.filter((l) => ORDER.indexOf(l) < ORDER.indexOf(wanted));
  return below.at(-1) ?? levels[0];
}

/** A model's levels as the prototype's menu says them: the lowest to the highest. */
function effortRange(levels: readonly string[] | undefined): string | undefined {
  if (levels === undefined) return undefined;
  const [low, high] = [levels[0], levels.at(-1)];
  if (low === undefined || high === undefined) return "不支援推理強度";
  return low === high ? `推理 ${effortName(low)}` : `推理 ${effortName(low)}–${effortName(high)}`;
}

interface ModelControl {
  readonly label: string;
  readonly models: readonly WireModel[];
  /** The model the next message goes to. */
  readonly current: ModelRef | undefined;
  readonly spend: (provider: string) => Spend | undefined;
  /** Under the list: what picking does here (switch, or continue in a new conversation). */
  readonly note: string;
  readonly open: boolean;
  /** On a phone this opens the model sheet instead. */
  readonly onOpen: (open: boolean) => void;
  readonly onChoose: (model: ModelRef) => void;
  /** Why the model cannot be changed now (offline, a turn running); undefined when it can. */
  readonly disabled?: string;
  /** The model button, which the desktop's model sheet rises from. */
  readonly trigger?: Ref<HTMLButtonElement>;
}

const isModel = (m: WireModel, r: ModelRef | undefined) =>
  r !== undefined && m.provider === r.provider && m.id === r.id;

export interface EffortControl {
  /** What the model takes, lowest first; empty when none. */
  readonly levels: readonly string[];
  /** The level the next message goes with. */
  readonly current: string | undefined;
  /** The level wanted, when the model does not take it and `current` is the nearest. */
  readonly movedFrom?: string;
  /** Why it cannot be changed now. */
  readonly disabled?: string;
  readonly open: boolean;
  readonly onOpen: (open: boolean) => void;
  readonly onPick: (level: string) => void;
}

export type ApprovalMode = "manual" | "auto";

/** The approval mode (M5 story 3) as said on its button and, with its rule, in its menu. */
export const MODES: readonly { mode: ApprovalMode; name: string; rule: string }[] = [
  { mode: "manual", name: "Manual", rule: "每個需要核准的動作都會詢問" },
  {
    mode: "auto",
    name: "Auto",
    rule: "同一對話內已核准過的相同動作不再詢問；寫到外部或使用金鑰的動作仍會詢問",
  },
];
const MODE_TITLE = "核准模式（所有裝置共用）";

/**
 * The page's approval mode, beside the model and the effort. What it shows is what status says;
 * a pick is sent and shows once status comes back.
 */
export interface ModeControl {
  readonly current: ApprovalMode;
  /** Why it cannot be switched now (offline). */
  readonly disabled?: string;
  readonly open: boolean;
  readonly onOpen: (open: boolean) => void;
  readonly onPick: (mode: ApprovalMode) => void;
}

const modeName = (m: ApprovalMode) => MODES.find((x) => x.mode === m)?.name ?? m;

/** The effort the button and the slider say: none for a model that takes no level. */
const shownEffort = (e: EffortControl | undefined) =>
  e === undefined || e.levels.length === 0 || e.current === undefined ? undefined : e.current;

/** The model and the effort for a screen reader: the bars say it only to the eye. */
const setupLabel = (model: string, e: EffortControl | undefined) => {
  const level = shownEffort(e);
  if (level === undefined) return `模型 ${model}`;
  const moved =
    e?.movedFrom === undefined
      ? ""
      : `（這個模型不支援推理 ${effortName(e.movedFrom)}，改用 ${effortName(level)}）`;
  return `模型 ${model}，推理強度 ${effortName(level)}${moved}`;
};

/** The reference's signal bars: one a level the model takes, lit up to the one picked. */
function EffortBars(props: { levels: readonly string[]; current: string }) {
  const lit = props.levels.indexOf(props.current) + 1;
  return (
    <span className="effort-bars" aria-hidden="true">
      {props.levels.map((l, i) => (
        <i key={l} className={i < lit ? "on" : undefined} />
      ))}
    </span>
  );
}

/**
 * The effort as a slider whose stops are the levels the model takes. Shown, not hidden, while it
 * cannot be changed, with why.
 */
export function EffortSlider(props: {
  effort: EffortControl;
  thumb?: Ref<HTMLInputElement>;
  /** Whose levels these are, where the model shown beside it may be another. */
  title?: string;
}) {
  const e = props.effort;
  const at = Math.max(0, e.levels.indexOf(e.current ?? ""));
  const off = e.disabled !== undefined || e.levels.length < 2;
  return (
    <div className="effort-slider">
      <div className="effort-slider-head">
        <span>{props.title ?? "推理強度"}</span>
        <span className="effort-slider-value">
          {e.current === undefined ? "不適用" : effortName(e.current)}
        </span>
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
        <SliderControl className="effort-slider-control">
          <SliderTrack className="effort-slider-track">
            <span className="effort-slider-ticks" aria-hidden="true">
              {e.levels.map((l) => (
                <i key={l} />
              ))}
            </span>
            <SliderIndicator className="effort-slider-fill" />
            <SliderThumb
              className="effort-slider-thumb"
              aria-label="推理強度"
              getAriaValueText={(_t: string, v: number) => effortName(e.levels[v] ?? "")}
              {...(props.thumb === undefined ? {} : { inputRef: props.thumb })}
            />
          </SliderTrack>
        </SliderControl>
      </Slider>
      <div className="effort-slider-ends" aria-hidden="true">
        <span>較快</span>
        <span>思考較久</span>
      </div>
      {e.movedFrom === undefined || e.current === undefined ? null : (
        <p className="effort-slider-note">
          這個模型不支援推理 {effortName(e.movedFrom)}，改用 {effortName(e.current)}
        </p>
      )}
      {e.disabled === undefined ? null : <p className="effort-slider-note">{e.disabled}</p>}
    </div>
  );
}

/**
 * The composer's run setup, left of the send button: one button for the model and its effort,
 * then the approval mode. On a desktop the first opens a card upward (the model list, then the
 * effort slider) and the mode a menu; a phone gets sheets instead (ModelSheet, ModeSheet), so its
 * buttons are plain.
 */
export function RunSetup(props: {
  compact: boolean;
  model: ModelControl;
  effort: EffortControl | undefined;
  /** Just picked: says when it applies. */
  toast: boolean;
  /** Absent from a local end that does not say the mode. */
  mode?: ModeControl;
}) {
  const m = props.model;
  const e = props.effort;
  const a = props.mode;
  const chosen = useRef<HTMLButtonElement>(null);
  const thumb = useRef<HTMLInputElement>(null);
  const level = shownEffort(e);
  const slider = e !== undefined && e.levels.length > 0;
  const modeDropped = a !== undefined && a.open && !props.compact && a.disabled === undefined;
  // The shield and the name say it on a phone, where the word 核准 is left out for room; a
  // screen reader hears the whole of it.
  const modeSeg =
    a === undefined
      ? undefined
      : {
          className: "run-seg",
          disabled: a.disabled !== undefined,
          title: a.disabled ?? "切換核准模式",
          "aria-label": `核准模式：${modeName(a.current)}`,
          children: (
            <>
              <Icon name="shield" size={14} />
              <span className="run-seg-label">核准</span>
              <span>{modeName(a.current)}</span>
              <span className="chev-up">
                <Icon name="chevron" />
              </span>
            </>
          ),
        };
  // /effort opens the same card as the button, with the focus on the slider.
  const fromEffort = e?.open === true && !m.open;
  const dropped = (m.open || e?.open === true) && !props.compact && m.disabled === undefined;
  const close = () => {
    m.onOpen(false);
    e?.onOpen(false);
  };
  const providers = [...new Set(m.models.map((x) => x.provider))];
  const modelSeg = {
    className: "run-seg",
    disabled: m.disabled !== undefined,
    title: m.disabled ?? "選擇模型與推理強度",
    "aria-label": setupLabel(m.label, e),
    children: (
      <>
        <span className="run-model">{m.label}</span>
        {level === undefined || e === undefined ? null : (
          <>
            <EffortBars levels={e.levels} current={level} />
            <span className="run-effort">{effortName(level)}</span>
          </>
        )}
        {e?.movedFrom === undefined || level === undefined ? null : (
          <span className="status-dot warn" aria-hidden="true" />
        )}
        <span className="chev-up">
          <Icon name="chevron" />
        </span>
      </>
    ),
  };
  return (
    <>
      <div
        className="run-setup"
        role="group"
        aria-label={
          (e === undefined ? "模型" : "模型與推理強度") + (a === undefined ? "" : "、核准模式")
        }
      >
        <div className="model-anchor">
          {props.compact ? (
            <button
              ref={m.trigger}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={m.open}
              onClick={() => m.onOpen(true)}
              {...modelSeg}
            />
          ) : (
            // Modal, as the sheets: the page behind takes no presses, and Tab stays in the card.
            <Popover
              open={dropped}
              modal
              onOpenChange={(o: boolean) => (o ? m.onOpen(true) : close())}
            >
              <PopoverTrigger ref={m.trigger} {...modelSeg} />
              <PopoverContent
                className="model-popover sg-popover"
                side="top"
                align="start"
                sideOffset={8}
                aria-label="選擇模型與推理強度"
                initialFocus={() => (fromEffort ? thumb.current : chosen.current) ?? true}
              >
                {m.models.length === 0 ? (
                  <div className="task-notice warn">
                    <div className="task-notice-body">
                      <div className="task-notice-title">還沒有可用的模型</div>
                      <div className="task-notice-desc">
                        請在本機終端更新模型清單：tars models refresh
                      </div>
                    </div>
                  </div>
                ) : null}
                {providers.map((p) => {
                  const spend = m.spend(p);
                  return (
                    <div
                      className="model-menu-group"
                      key={p}
                      role="group"
                      aria-label={providerName(p)}
                    >
                      <div className="model-menu-head">
                        <span>{providerName(p)}</span>
                        <SpendText spend={spend} className="mono" />
                      </div>
                      {m.models
                        .filter((x) => x.provider === p)
                        .map((x) => {
                          const on = isModel(x, m.current);
                          // Off, yet in the Tab order: reached, it says why it cannot be picked.
                          const off = !on && (x.unusable !== undefined || spend?.stopped === true);
                          const sub = [
                            x.window === undefined ? undefined : `context ${windowText(x.window)}`,
                            x.unusable === undefined
                              ? effortRange(x.effortLevels)
                              : reasonText(x.unusable),
                          ].filter((t) => t !== undefined);
                          return (
                            <button
                              key={x.id}
                              ref={on ? chosen : undefined}
                              type="button"
                              className={on ? "model-menu-option active" : "model-menu-option"}
                              aria-pressed={on}
                              aria-disabled={off}
                              onClick={() => {
                                if (!off) m.onChoose({ provider: x.provider, id: x.id });
                              }}
                            >
                              <span className="model-menu-main">
                                <span className="model-menu-name">{x.label}</span>
                                <span className="model-menu-sub">{sub.join(" · ")}</span>
                              </span>
                              {on ? <Icon name="check" /> : null}
                            </button>
                          );
                        })}
                    </div>
                  );
                })}
                <p className="model-menu-note">{m.note}</p>
                {!slider || e === undefined ? null : <EffortSlider effort={e} thumb={thumb} />}
                {/* Base UI keeps the focus in a popover only with a close part; it shows when
                    the keyboard reaches it, after the slider. */}
                <PopoverClose className="model-card-close">關閉</PopoverClose>
              </PopoverContent>
            </Popover>
          )}
        </div>
        {a === undefined || modeSeg === undefined ? null : (
          <div className="mode-anchor">
            {props.compact ? (
              <button
                type="button"
                aria-haspopup="dialog"
                aria-expanded={a.open}
                onClick={() => a.onOpen(!a.open)}
                {...modeSeg}
              />
            ) : (
              <DropdownMenu open={modeDropped} onOpenChange={a.onOpen}>
                <DropdownMenuTrigger {...modeSeg} />
                <DropdownMenuContent
                  className="model-popover mode-popover sg-popover"
                  side="top"
                  align="start"
                  sideOffset={8}
                  aria-label={MODE_TITLE}
                  onFocus={toChecked}
                >
                  <DropdownMenuGroup className="model-menu-group">
                    <DropdownMenuLabel className="model-menu-head">{MODE_TITLE}</DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      className="model-menu-group"
                      value={a.current}
                      onValueChange={(v: string) => {
                        if (v !== a.current) a.onPick(v as ApprovalMode);
                        a.onOpen(false);
                      }}
                    >
                      {MODES.map(({ mode, name, rule }) => (
                        <DropdownMenuRadioItem
                          key={mode}
                          value={mode}
                          className={
                            mode === a.current ? "model-menu-option active" : "model-menu-option"
                          }
                          nativeButton
                          render={<button type="button" />}
                        >
                          <span className="model-menu-main">
                            <span className="model-menu-name">{name}</span>
                            <span className="model-menu-sub">{rule}</span>
                          </span>
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}
      </div>
      {/* After the buttons, in the row's room: it comes and goes without moving them. */}
      <span className="effort-toast" role="status" hidden={!props.toast}>
        下一則訊息起生效
      </span>
    </>
  );
}

/** The phone's approval mode sheet, as the effort's. */
export function ModeSheet(props: { mode: ModeControl }) {
  const close = () => props.mode.onOpen(false);
  return (
    <Panel
      phone
      title={MODE_TITLE}
      titleId="mode-sheet-title"
      onClose={close}
      foot={
        <>
          <span>切換後所有裝置一起生效</span>
          <button className="sg-btn" type="button" onClick={close}>
            關閉
          </button>
        </>
      }
    >
      {MODES.map(({ mode, name, rule }) => {
        const on = mode === props.mode.current;
        return (
          <button
            key={mode}
            className={on ? "model-option selected" : "model-option"}
            type="button"
            aria-pressed={on}
            onClick={() => {
              if (!on) props.mode.onPick(mode);
              close();
            }}
          >
            <div>
              <div className="model-option-name">{name}</div>
              <div className="model-option-id">{rule}</div>
            </div>
            {on ? <Icon name="check" /> : null}
          </button>
        );
      })}
    </Panel>
  );
}

/**
 * Base UI's menu takes the focus to its first item on opening; the prototype's starts on the
 * chosen one, as a select does. Once per opening: the popup is a new element each time.
 */
function toChecked(e: FocusEvent<HTMLDivElement>) {
  const menu = e.currentTarget;
  // The popup itself may take the focus first; the move is on the first item that does.
  if (menu.dataset.started !== undefined || e.target.getAttribute("role") !== "menuitemradio")
    return;
  menu.dataset.started = "";
  const chosen = menu.querySelector<HTMLElement>(
    '[aria-checked="true"]:not([aria-disabled="true"])',
  );
  if (chosen !== null && chosen !== e.target) chosen.focus();
}

/** The phone's effort sheet (the prototype's overlay "effort"), opened by /effort. */
export function EffortSheet(props: { effort: EffortControl; modelLabel: string }) {
  const close = () => props.effort.onOpen(false);
  return (
    <Panel
      phone
      title={`選擇推理強度（${props.modelLabel}）`}
      titleId="effort-sheet-title"
      onClose={close}
      foot={
        <>
          <span>選取後自下一則訊息生效</span>
          <button className="sg-btn" type="button" onClick={close}>
            關閉
          </button>
        </>
      }
    >
      <EffortSlider effort={props.effort} />
    </Panel>
  );
}
