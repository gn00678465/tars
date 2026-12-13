import { useId } from "react";
import type { Point } from "../../halo/Halo.tsx";
import {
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

export default function EffectsPage(props: {
  phone: boolean;
  onBack?: () => void;
  onMenu?: () => void;
  onPreview: (point: Point | null) => void;
}) {
  const { phone } = props;
  const [fx, save] = useEffectSettings();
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
          <h1 id={`${id}-title`}>特效設定</h1>
          {phone ? null : <p>只存在這個瀏覽器，換裝置要重新設定</p>}
        </div>
      </header>
      <div className="mcp-scroll">
        <div className="mcp-col">
          <section className="mcp-section" aria-labelledby={`${id}-palette`}>
            <div className="mcp-sec">
              <h2 id={`${id}-palette`}>配色</h2>
              <button
                className="mcp-btn pill"
                type="button"
                onClick={(e) =>
                  props.onPreview(fx.origin === "mic-radial" ? centreOf(e.currentTarget) : null)
                }
              >
                預覽
              </button>
            </div>
            <Choices
              options={PALETTES}
              text={PALETTE_TEXT}
              value={fx.palette}
              onPick={(palette) => save({ palette })}
              labelledBy={`${id}-palette`}
              swatch
            />
          </section>
          <section className="mcp-section" aria-labelledby={`${id}-origin`}>
            <h2 className="mcp-sec" id={`${id}-origin`}>
              光環起點
            </h2>
            <Choices
              options={ORIGINS}
              text={ORIGIN_TEXT}
              value={fx.origin}
              onPick={(origin) => save({ origin })}
              labelledBy={`${id}-origin`}
            />
          </section>
          <section className="mcp-section" aria-labelledby={`${id}-transcription`}>
            <h2 className="mcp-sec" id={`${id}-transcription`}>
              轉寫模式
            </h2>
            <Choices
              options={TRANSCRIPTIONS}
              text={TRANSCRIPTION_TEXT}
              value={fx.transcription}
              onPick={(transcription) => save({ transcription })}
              labelledBy={`${id}-transcription`}
            />
          </section>
          {phone ? <p className="mcp-footnote">只存在這個瀏覽器，換裝置要重新設定</p> : null}
        </div>
      </div>
    </main>
  );
}
