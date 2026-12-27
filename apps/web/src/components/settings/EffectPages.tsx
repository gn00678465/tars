import { useId, useState } from "react";
import type { Point } from "../../halo/Halo.tsx";
import {
  type EffectSettings,
  type HaloOrigin,
  type HaloPalette,
  ORIGINS,
  PALETTES,
  type Transcription,
  TRANSCRIPTIONS,
  useEffectSettings,
} from "../../settings/effects.ts";
import { Page, type Shell } from "./parts.tsx";
import "./effects.css";

const PALETTE_TEXT: Record<HaloPalette, { name: string; sub: string }> = {
  aurora: { name: "極光", sub: "Aurora" },
  halo: { name: "日暈", sub: "Halo" },
  frost: { name: "霜影", sub: "Frost" },
  spark: { name: "星芒", sub: "Spark" },
};

const ORIGIN_TEXT: Record<HaloOrigin, { name: string; sub: string }> = {
  "bottom-arc": { name: "底部弧形", sub: "從畫面底部以弧形往上掃" },
  "mic-radial": { name: "麥克風擴散", sub: "從麥克風按鈕往外擴散" },
};

const TRANSCRIPTION_TEXT: Record<Transcription, { name: string; sub: string }> = {
  SMART: { name: "SMART 順稿", sub: "去掉贅字與重複，整理成通順的句子" },
  VERBATIM: { name: "逐字 VERBATIM", sub: "照說出的內容逐字寫下" },
};

type Setting = keyof EffectSettings;

interface Group<T extends string> {
  title: string;
  options: readonly T[];
  text: Record<T, { name: string; sub: string }>;
  patch: (v: T) => Partial<EffectSettings>;
  swatch?: true;
}

const GROUPS: { [K in Setting]: Group<EffectSettings[K]> } = {
  palette: {
    title: "配色",
    options: PALETTES,
    text: PALETTE_TEXT,
    patch: (palette) => ({ palette }),
    swatch: true,
  },
  origin: {
    title: "光環起點",
    options: ORIGINS,
    text: ORIGIN_TEXT,
    patch: (origin) => ({ origin }),
  },
  transcription: {
    title: "轉寫模式",
    options: TRANSCRIPTIONS,
    text: TRANSCRIPTION_TEXT,
    patch: (transcription) => ({ transcription }),
  },
};

/** Native radios, so the arrow keys move between the choices. */
function Choices<T extends string>(props: {
  options: readonly T[];
  text: Record<T, { name: string; sub: string }>;
  value: T;
  onPick: (v: T) => void;
  labelledBy: string;
  swatch?: boolean;
}) {
  const name = useId();
  return (
    <div
      className={props.swatch === true ? "fx-choices swatches" : "fx-choices"}
      role="radiogroup"
      aria-labelledby={props.labelledBy}
    >
      {props.options.map((v) => (
        <label key={v} className="fx-choice" data-halo-border="">
          <input
            className="sr-only"
            type="radio"
            name={name}
            value={v}
            checked={v === props.value}
            onChange={() => props.onPick(v)}
          />
          {props.swatch === true ? (
            <span className="fx-swatch" data-palette={v} aria-hidden="true">
              <i />
              <i />
              <i />
              <i />
            </span>
          ) : null}
          <span className="fx-text">
            <span className="fx-name">{props.text[v].name}</span>
            <span className="fx-sub">{props.text[v].sub}</span>
          </span>
          <span className="fx-mark" aria-hidden="true" />
        </label>
      ))}
    </div>
  );
}

const centreOf = (el: Element): Point => {
  const b = el.getBoundingClientRect();
  return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
};

function SettingGroup<K extends Setting>(props: {
  setting: K;
  heading: "h2" | "h3";
  onPreview?: (point: Point | null) => void;
}) {
  const { onPreview, heading: Heading } = props;
  const [fx, save] = useEffectSettings();
  const group: Group<EffectSettings[K]> = GROUPS[props.setting];
  const id = useId();
  return (
    <div className="mcp-section">
      <div className="mcp-sec">
        <Heading id={id}>{group.title}</Heading>
        {onPreview === undefined ? null : (
          <button
            className="mcp-btn pill"
            type="button"
            onClick={(e) =>
              onPreview(fx.origin === "mic-radial" ? centreOf(e.currentTarget) : null)
            }
          >
            預覽
          </button>
        )}
      </div>
      <Choices
        options={group.options}
        text={group.text}
        value={fx[props.setting]}
        onPick={(v) => save(group.patch(v))}
        labelledBy={id}
        swatch={group.swatch === true}
      />
    </div>
  );
}

const NOTE = "只存在這個瀏覽器，換裝置要重新設定";

export function ThemePage(props: {
  shell: Shell;
  onPreview: (point: Point | null) => void;
  onBack: () => void;
}) {
  const [fx] = useEffectSettings();
  const [previews, setPreviews] = useState(0);
  const id = useId();
  const { name, sub } = PALETTE_TEXT[fx.palette];
  return (
    <Page shell={props.shell} title="主題設定" sub={`光環特效${NOTE}`} onBack={props.onBack}>
      <section className="fx-domain" aria-labelledby={id}>
        <h2 className="fx-divider" id={id}>
          光環特效
        </h2>
        <SettingGroup
          setting="palette"
          heading="h3"
          onPreview={(point) => {
            setPreviews((n) => n + 1);
            props.onPreview(point);
          }}
        />
        <SettingGroup setting="origin" heading="h3" />
        <p className="fx-now" role="status">
          <span className={previews === 0 ? "dot idle" : "dot"} aria-hidden="true" />
          <span>
            {previews === 0 ? "待命" : "已預覽"} · 目前組合：{name} {sub} ·{" "}
            {ORIGIN_TEXT[fx.origin].name}
          </span>
          <span className="fx-count">
            {previews === 0 ? "尚未觸發預覽" : `已觸發 ${previews} 次`}
          </span>
        </p>
      </section>
      {props.shell.phone ? <p className="mcp-footnote">光環特效{NOTE}。</p> : null}
    </Page>
  );
}

export function VoicePage(props: { shell: Shell; onBack: () => void }) {
  return (
    <Page shell={props.shell} title="語音輸入" onBack={props.onBack}>
      <SettingGroup setting="transcription" heading="h2" />
      <p className="mcp-footnote">{NOTE}。</p>
    </Page>
  );
}
