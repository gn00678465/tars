import { useId } from "react";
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
import { Icon } from "../Icon.tsx";
import "../plugin/plugin.css";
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
  preview?: true;
}

const GROUPS: { [K in Setting]: Group<EffectSettings[K]> } = {
  palette: {
    title: "配色",
    options: PALETTES,
    text: PALETTE_TEXT,
    patch: (palette) => ({ palette }),
    swatch: true,
    preview: true,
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

const DOMAINS: readonly { key: string; title: string; groups: readonly Setting[] }[] = [
  { key: "halo", title: "光環特效", groups: ["palette", "origin"] },
  { key: "voice", title: "語音輸入", groups: ["transcription"] },
];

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
            <span className="fx-swatch" data-palette={v} aria-hidden="true" />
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
  onPreview: (point: Point | null) => void;
}) {
  const [fx, save] = useEffectSettings();
  const group: Group<EffectSettings[K]> = GROUPS[props.setting];
  const id = useId();
  return (
    <div className="mcp-section">
      <div className="mcp-sec">
        <h3 id={id}>{group.title}</h3>
        {group.preview === true ? (
          <button
            className="mcp-btn pill"
            type="button"
            onClick={(e) =>
              props.onPreview(fx.origin === "mic-radial" ? centreOf(e.currentTarget) : null)
            }
          >
            預覽
          </button>
        ) : null}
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

export default function EffectsPage(props: {
  phone: boolean;
  onBack?: () => void;
  onMenu?: () => void;
  onPreview: (point: Point | null) => void;
}) {
  const { phone } = props;
  const id = useId();
  return (
    <main
      className={phone ? "mcp-page fx-page phone" : "mcp-page fx-page"}
      aria-labelledby={`${id}-title`}
    >
      <header className="mcp-top">
        {props.onBack === undefined ? null : (
          <button className="mcp-icon-btn" type="button" aria-label="返回" onClick={props.onBack}>
            <svg
              className="mcp-glyph"
              width={18}
              height={18}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m15 18-6-6 6-6" />
            </svg>
          </button>
        )}
        {props.onMenu === undefined ? null : (
          <button
            className="icon-btn"
            type="button"
            aria-label="展開對話列表"
            onClick={props.onMenu}
          >
            <Icon name="menu" size={20} />
          </button>
        )}
        <div className="mcp-title">
          <h1 id={`${id}-title`}>設定</h1>
          {phone ? null : <p>只存在這個瀏覽器，換裝置要重新設定</p>}
        </div>
      </header>
      <div className="mcp-scroll">
        <div className="mcp-col">
          {DOMAINS.map((d) => (
            <section key={d.key} className="fx-domain" aria-labelledby={`${id}-${d.key}`}>
              <h2 className="fx-divider" id={`${id}-${d.key}`}>
                {d.title}
              </h2>
              {d.groups.map((g) => (
                <SettingGroup key={g} setting={g} onPreview={props.onPreview} />
              ))}
            </section>
          ))}
          {phone ? <p className="mcp-footnote">只存在這個瀏覽器，換裝置要重新設定</p> : null}
        </div>
      </div>
    </main>
  );
}
