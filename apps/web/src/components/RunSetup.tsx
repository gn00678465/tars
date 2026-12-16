import type { WireModel } from "@tars/protocol";
import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icon.tsx";
import type { ModelRef, Spend } from "./ModelSheet.tsx";
import "./composer.css";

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

/** The level as the toolbar and the slider say it (mobile-08, desktop-01): medium is med. */
export const effortShort = (level: string) => (level === "medium" ? "med" : level);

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

const MAKERS = new Set(["Claude", "Anthropic", "OpenAI", "Google"]);
const VERSION = /^v?\d+(\.\d+)*$/i;

/**
 * The model button's name (desktop-01): the maker's word in front is left out, as the menu
 * groups by provider. The phone's (M5-D18) also leaves out a version at the end, so
 * "Claude Sonnet 5.5" is "Sonnet 5.5" on a desktop and "Sonnet" on a phone; a version inside the
 * name ("Gemini 4 Hydrogen") stays, as the name would say nothing without it.
 */
export function modelName(label: string, compact: boolean): string {
  const words = label.split(" ").filter((w) => w !== "");
  if (words.length > 1 && MAKERS.has(words[0] ?? "")) words.shift();
  if (compact) while (words.length > 1 && VERSION.test(words.at(-1) ?? "")) words.pop();
  return words.join(" ");
}

export interface ModelControl {
  /** The model's label as the local end lists it; the button shortens it. */
  readonly label: string;
  readonly models: readonly WireModel[];
  /** The model the next message goes to. */
  readonly current: ModelRef | undefined;
  readonly spend: (provider: string) => Spend | undefined;
  /**
   * The conversation has content: its model is fixed, the list shows but cannot be picked from;
   * another model is a fork from a reply (D8 4).
   */
  readonly bound: boolean;
  readonly open: boolean;
  readonly onOpen: (open: boolean) => void;
  readonly onChoose: (model: ModelRef) => void;
  /** Why the model and effort cannot be changed now (the local end out of reach). */
  readonly disabled?: string;
}

export const isModel = (m: WireModel, r: ModelRef | undefined) =>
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
  /** Opened by /effort: the model menu, with the focus on the slider. */
  readonly open: boolean;
  readonly onOpen: (open: boolean) => void;
  readonly onPick: (level: string) => void;
}

export type ApprovalMode = "manual" | "auto";

/**
 * Full access and the allow-for-this-conversation rules (M5-D2, D9): only from a local end whose
 * status says access.
 */
export interface AccessControl {
  /** On for this conversation (conv.access), or asked for the new one the next message starts. */
  readonly full: boolean;
  /** This conversation's rules; none for a new one. */
  readonly allows: readonly { readonly id: string; readonly label: string }[];
  /** The conversation's name, for the confirmation; undefined for a new conversation. */
  readonly title: string | undefined;
  /** true only after the owner confirmed it; false straight away. */
  readonly onFull: (full: boolean) => void;
  readonly onRevoke: (rule: string) => void;
}

/**
 * The page's approval mode. What it shows is what status says; a pick is sent and shows once
 * status comes back.
 */
export interface ModeControl {
  readonly current: ApprovalMode;
  /** Why it cannot be switched now (offline). */
  readonly disabled?: string;
  readonly open: boolean;
  readonly onOpen: (open: boolean) => void;
  readonly onPick: (mode: ApprovalMode) => void;
  readonly access?: AccessControl;
}

const modeName = (m: ApprovalMode) => (m === "auto" ? "Auto" : "Manual");

type Menus = typeof import("./RunSetupMenus.tsx");
let menus: Menus | undefined;
const loadMenus = () => import("./RunSetupMenus.tsx").then((x) => (menus = x));

/**
 * The menus and the slider, with Base UI's: only an open menu draws them, so they are not in the
 * first load (bundle.test.ts); fetched once the page is up, so they are there when one opens.
 * Drawn from the module itself, not by React.lazy: a lazy part suspends on its first drawing even
 * with its chunk in, and React shows what a Suspense boundary held back no sooner than 300 ms
 * after the fallback, so a menu's first opening showed it empty, then grown and out of place.
 */
export function useMenus(): Menus | undefined {
  const [m, setM] = useState(menus);
  useEffect(() => {
    if (m === undefined) void loadMenus().then(setM);
  }, [m]);
  return m;
}

/** The effort the button and the slider say: none for a model that takes no level. */
const shownEffort = (e: EffortControl | undefined) =>
  e === undefined || e.levels.length === 0 || e.current === undefined ? undefined : e.current;

/** The model and the effort for a screen reader. */
const setupLabel = (model: string, e: EffortControl | undefined) => {
  const level = shownEffort(e);
  if (level === undefined) return `模型 ${model}`;
  const moved =
    e?.movedFrom === undefined
      ? ""
      : `（這個模型不支援推理 ${effortShort(e.movedFrom)}，改用 ${effortShort(level)}）`;
  return `模型 ${model}，推理強度 ${effortShort(level)}${moved}`;
};

/**
 * The composer's toolbar, left: the approval mode, then the model with its effort (desktop-01).
 * Each opens its menu: a sheet on a phone, a popover over the button elsewhere (Panel). Full
 * access is asked for each time it is picked (mobile-07b), and shown on the mode button as long
 * as it is on.
 */
export function RunSetup(props: {
  compact: boolean;
  model: ModelControl;
  effort: EffortControl | undefined;
  /** Absent from a local end that does not say the mode. */
  mode?: ModeControl;
}) {
  const m = props.model;
  const e = props.effort;
  const a = props.mode;
  const menus = useMenus();
  const modeButton = useRef<HTMLButtonElement>(null);
  const modelButton = useRef<HTMLButtonElement>(null);
  const [confirming, setConfirming] = useState(false);
  const full = a?.access?.full === true;
  const level = shownEffort(e);
  const name = modelName(m.label, props.compact);
  const modelOpen = (m.open || e?.open === true) && m.disabled === undefined;
  const closeModel = () => {
    m.onOpen(false);
    e?.onOpen(false);
  };
  return (
    <>
      {a === undefined ? null : (
        <button
          ref={modeButton}
          type="button"
          className={full ? "pill mode warn-active" : "pill mode"}
          disabled={a.disabled !== undefined}
          title={a.disabled ?? "切換核准模式"}
          aria-label={`核准模式：${full ? "全面放行" : modeName(a.current)}`}
          aria-haspopup="dialog"
          aria-expanded={a.open}
          onClick={() => a.onOpen(!a.open)}
        >
          {/* The phone leaves the shield out for room (M5-D18). */}
          {props.compact || full ? null : <Icon name="shield" size={14} />}
          <span>{full ? "全面放行中" : modeName(a.current)}</span>
          <Icon name="chevron" size={14} />
        </button>
      )}
      <button
        ref={modelButton}
        type="button"
        className="pill model"
        disabled={m.disabled !== undefined}
        title={m.disabled ?? "選擇模型與推理強度"}
        aria-label={setupLabel(name, e)}
        aria-haspopup="dialog"
        aria-expanded={modelOpen}
        onClick={() => m.onOpen(true)}
      >
        <span className="ell">
          {level === undefined ? name : `${name} · ${effortShort(level)}`}
        </span>
        {e?.movedFrom === undefined || level === undefined ? null : (
          <span className="dot off" aria-hidden="true" />
        )}
        <Icon name="chevron" size={14} />
      </button>
      {menus === undefined ? null : (
        <>
          {a !== undefined && a.open && a.disabled === undefined ? (
            <menus.ModeMenu
              mode={a}
              phone={props.compact}
              at={modeButton}
              onAskFull={() => {
                a.onOpen(false);
                setConfirming(true);
              }}
            />
          ) : null}
          {confirming && a?.access !== undefined ? (
            <menus.FullAccessConfirm
              title={a.access.title}
              phone={props.compact}
              onConfirm={() => {
                setConfirming(false);
                a.access?.onFull(true);
              }}
              onClose={() => setConfirming(false)}
            />
          ) : null}
          {modelOpen ? (
            <menus.ModelMenu
              models={m.models}
              current={m.current}
              spend={m.spend}
              bound={m.bound}
              {...(e === undefined ? {} : { effort: e })}
              toEffort={e?.open === true && !m.open}
              phone={props.compact}
              at={modelButton}
              onChoose={(model) => {
                closeModel();
                if (m.current?.provider !== model.provider || m.current.id !== model.id)
                  m.onChoose(model);
              }}
              onClose={closeModel}
            />
          ) : null}
        </>
      )}
    </>
  );
}
