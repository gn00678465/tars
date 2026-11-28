import { type RefObject, useEffect, useRef } from "react";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { Icon } from "./Icon.tsx";
import { SpendText, windowText } from "./ModelSheet.tsx";
import {
  type EffortControl,
  effortName,
  effortRange,
  isModel,
  type ApprovalMode,
  MODE_TITLE,
  type ModeControl,
  type ModelControl,
} from "./RunSetup.tsx";
import {
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@/components/ui/dropdown-menu";
import { Panel } from "./Panel.tsx";
import { reasonText } from "../reasons.ts";
import { providerName } from "./StatusBar.tsx";

/**
 * The effort as a slider whose stops are the levels the model takes. Shown, not hidden, while it
 * cannot be changed, with why.
 */
export default function EffortSlider(props: {
  effort: EffortControl;
  thumb?: RefObject<HTMLInputElement | null>;
  /** Whose levels these are, where the model shown beside it may be another. */
  title?: string;
  /** Opened for the effort (/effort): the focus goes to the thumb once this is drawn. */
  focus?: boolean;
}) {
  const { focus, thumb } = props;
  // Drawn after the card opened when it was opened before its chunk came (useMenus): Base UI's
  // first focus missed it then.
  useEffect(() => {
    if (focus === true) thumb?.current?.focus();
  }, [focus, thumb]);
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

/** The desktop card's model list: each provider with its spending, each model a row. */
export function ModelList(props: {
  model: ModelControl;
  chosen: RefObject<HTMLButtonElement | null>;
  /** The card opens on the model in use, as a select does; drawn late, it takes the focus then. */
  focus: boolean;
}) {
  const m = props.model;
  const { chosen, focus } = props;
  useEffect(() => {
    if (focus) chosen.current?.focus();
  }, [focus, chosen]);
  const providers = [...new Set(m.models.map((x) => x.provider))];
  return (
    <>
      {m.models.length === 0 ? (
        <div className="task-notice warn">
          <div className="task-notice-body">
            <div className="task-notice-title">還沒有可用的模型</div>
            <div className="task-notice-desc">請在本機終端更新模型清單：tars models refresh</div>
          </div>
        </div>
      ) : null}
      {providers.map((p) => {
        const spend = m.spend(p);
        return (
          <div className="model-menu-group" key={p} role="group" aria-label={providerName(p)}>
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
                  x.unusable === undefined ? effortRange(x.effortLevels) : reasonText(x.unusable),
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

/** The approval mode (M5 story 3) as said on its button and, with its rule, in its menu. */
export const MODES: readonly { mode: ApprovalMode; name: string; rule: string }[] = [
  { mode: "manual", name: "Manual", rule: "每個需要核准的動作都會詢問" },
  {
    mode: "auto",
    name: "Auto",
    rule: "同一對話內已核准過的相同動作、以及你在設定檔列出的唯讀子指令不再詢問；其他寫到外部或使用金鑰的動作仍會詢問",
  },
];

/** The desktop's mode menu: each mode with its rule, the one on checked. */
export function ModeItems(props: { mode: ModeControl }) {
  const a = props.mode;
  // Drawn after the menu opened when it was opened before its chunk came (useMenus): the focus
  // goes to the mode in use, as toChecked (RunSetup) does when the items were there first.
  const group = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const menu = group.current?.closest<HTMLElement>("[role=menu]");
    if (menu?.contains(document.activeElement) === true)
      menu.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, []);
  return (
    <DropdownMenuGroup ref={group} className="model-menu-group">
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
            className={mode === a.current ? "model-menu-option active" : "model-menu-option"}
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
  );
}
