import { type ReactNode, useEffect, useRef, useState } from "react";
import { type ServerMessage, TEXT_BYTES, type VoiceMode, type WireStatus } from "@tars/protocol";
import { ASKING, LISTENING, STOPPING, unavailable } from "../voice/text.ts";
import type { DraftEvent } from "../voice/drafts.ts";
import { useVoice, type Voice, type VoiceKind, type VoiceState } from "../voice/useVoice.ts";
import { Icon } from "./Icon.tsx";
import { InputGroup, InputGroupAddon, InputGroupTextarea } from "./ui/input-group.tsx";
import {
  type Builtin,
  type EffortMenu,
  menuFor,
  type Option,
  type Skill,
  slashOf,
  TAKES_ARG,
} from "./slash.ts";
import "./composer.css";

const n = (v: number) => v.toLocaleString("en-US");
const tooLong = (bytes: number) =>
  `訊息超過上限（${n(TEXT_BYTES)} 位元組），目前 ${n(bytes)} 位元組。請縮短內容，或改放進允許的本機檔案再請 TARS 讀取。`;

/** Voice input (D12): what the microphone needs from the page. */
export interface ComposerVoice {
  /** status.voice; absent from a local end without voice (or before status): no microphone. */
  readonly status: WireStatus["voice"];
  /** The connection is open and the local end online, as rendered. */
  readonly live: boolean;
  /** App's state after the last event (arrivals.ts). */
  readonly state: () => VoiceState;
  /** Sends a voice.* message; its id, or undefined when it could not go. */
  readonly send: (kind: VoiceKind, p: object) => string | undefined;
  readonly subscribe: (on: (m: ServerMessage | undefined) => void) => () => void;
  /** SMART unless given. */
  readonly mode?: VoiceMode;
  readonly micDelayMs?: number;
  /** A session began from the microphone at this viewport point (its centre): the halo's start. */
  readonly onPress?: (point: { readonly x: number; readonly y: number }) => void;
}

/** Why the microphone is off, as its title: the local end's reason in a few words (D12 7). */
const micTitle = (status: WireStatus["voice"], off: string | undefined) => {
  if (status?.ready === false)
    return status.reason === "no_key" ? "語音需要 Gemini 金鑰" : "語音未設定";
  return off ?? "語音輸入";
};

/** The draft on screen, held by App (state.drafts). */
export interface ComposerDraft {
  readonly text: string;
  /** The conversation on screen (NEW_SLOT: the new one): what the owner's edits name. */
  readonly slot: string;
  /** state.visits: changes each time a conversation is opened. */
  readonly visit: number;
  /** Where the last voice.end done left the caret; here: in the draft on screen. */
  readonly caret:
    | { readonly at: number; readonly finalNo: number; readonly here: boolean }
    | undefined;
  readonly edit: (e: DraftEvent) => void;
}

/**
 * The composer (mobile-01, 06, 11, desktop-01): the text, the / menu above it, and the toolbar
 * under it: the run setup (mode, model), the context ring, the microphone and the send button,
 * which stops the turn while one runs. Its text is App's draft for the conversation on screen.
 */
/**
 * A touch screen's keyboard has no Shift+Enter, so there its return key is the only way to a new
 * line and the send button sends. A tablet with a trackpad has a fine pointer and sends on Enter.
 * jsdom has no matchMedia: there it is a desktop.
 */
const touch = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

export function Composer(props: {
  /** Each change gives the text box the focus: a new conversation was started. */
  focus?: number;
  /** Why the composer is off; undefined when it is on. */
  blocked: string | undefined;
  /** Why a message cannot go yet (a turn runs, one is being sent); typing goes on. */
  busy: string | undefined;
  /** A turn runs in this conversation: the send button stops it. */
  canAbort: boolean;
  error: string | undefined;
  /** The local end's skills, for the / menu; undefined from a local end that does not say. */
  skills: readonly Skill[] | undefined;
  onSend: (text: string) => void;
  onAbort: () => void;
  /**
   * A built-in to run; `arg` is what follows its name (/wiki's keywords). What it gives back is
   * why it did not run, said under the box with the line kept.
   */
  onCommand: (name: Exclude<Builtin, "help">, arg: string) => string | undefined;
  /** The built-ins this page can run now; all but /wiki, /compact and /effort when absent. */
  builtins?: readonly Builtin[];
  /** /effort's levels, for the menu after `/effort `. */
  effort?: EffortMenu;
  /** The toolbar's left: RunSetup (the mode, the model); absent from an older local end. */
  setup?: ReactNode;
  /** The context ring (ContextRing), right of the room; hidden while recording. */
  ring?: ReactNode;
  voice?: ComposerVoice;
  draft: ComposerDraft;
  onVoicing?: (voicing: boolean) => void;
}) {
  const v = props.voice;
  const { text, edit, slot, visit, caret } = props.draft;
  // Where the owner acted: an edit after a command that moved the page still lands here.
  const from = { slot, visit };
  // Esc closes the menu until the text changes.
  const [closed, setClosed] = useState(false);
  const [index, setIndex] = useState(0);
  const [refused, setRefused] = useState<string | undefined>(undefined);
  const off = props.blocked !== undefined;
  const input = useRef<HTMLTextAreaElement>(null);

  const reset = () => {
    setClosed(false);
    setIndex(0);
    setRefused(undefined);
  };
  const change = (next: string) => {
    edit({ kind: "typed", text: next, from });
    reset();
  };
  const micOff = props.blocked ?? unavailable(v?.status, true, v?.live ?? false);
  const voice = useVoice({
    off: micOff,
    state: () => v?.state() ?? { live: false, writer: undefined, visit },
    ...(v?.mode === undefined ? {} : { mode: v.mode }),
    ...(v?.micDelayMs === undefined ? {} : { micDelayMs: v.micDelayMs }),
    send: (kind, p) => v?.send(kind, p),
    subscribe: (on) => v?.subscribe(on) ?? (() => undefined),
    onText: (session, said, done) => {
      edit({ kind: "voice_text", session, text: said, done });
      reset();
    },
    onEnd: (session) => edit({ kind: "voice_over", session }),
  });
  const pressMic = (mic: HTMLElement) => {
    const el = input.current;
    const session = voice.start();
    if (session === undefined) return;
    const b = mic.getBoundingClientRect();
    v?.onPress?.({ x: b.left + b.width / 2, y: b.top + b.height / 2 });
    edit({
      kind: "voice_start",
      session,
      start: el?.selectionStart ?? text.length,
      end: el?.selectionEnd ?? text.length,
      from,
    });
  };
  const caretNow = useRef(caret);
  caretNow.current = caret;
  const finalNo = caret?.finalNo;
  // A final text placed before this mount (the composer was off the page) is not placed again.
  const placed = useRef(finalNo);
  useEffect(() => {
    if (finalNo === undefined || finalNo === placed.current) return;
    placed.current = finalNo;
    const frame = requestAnimationFrame(() => {
      const now = caretNow.current;
      if (now?.here !== true) return;
      input.current?.focus();
      input.current?.setSelectionRange(now.at, now.at);
    });
    return () => cancelAnimationFrame(frame);
  }, [finalNo]);
  const listening = voice.phase.kind === "listening";
  // From the press on: the owner sees at once that the microphone is theirs, before it is ready.
  const live = listening || voice.phase.kind === "connecting";
  const voicing = live || voice.phase.kind === "stopping";
  const { onVoicing } = props;
  useEffect(() => {
    onVoicing?.(voicing);
  }, [onVoicing, voicing]);
  useEffect(() => () => onVoicing?.(false), [onVoicing]);

  useEffect(() => {
    if ((props.focus ?? 0) > 0) input.current?.focus();
  }, [props.focus]);
  // Our own turn says so with the stop button; another one's (another conversation's, or one
  // being sent) says why the send button is off.
  const waitReason = props.canAbort ? undefined : props.busy;
  const menu =
    closed || off ? undefined : menuFor(text, props.skills, props.builtins, props.effort);
  const levels = menu?.some((o) => o.group.startsWith("選擇推理強度")) === true;
  // A press outside the menu and the text box closes the menu (14-14), as Esc.
  const menuBox = useRef<HTMLDivElement>(null);
  const shown = menu !== undefined;
  useEffect(() => {
    if (!shown) return;
    const press = (e: PointerEvent) => {
      const at = e.target as Node;
      if ([menuBox, input].some((r) => r.current?.contains(at) === true)) return;
      setClosed(true);
    };
    document.addEventListener("pointerdown", press);
    return () => document.removeEventListener("pointerdown", press);
  }, [shown]);
  const enabled = menu?.filter((o) => o.enabled) ?? [];
  const selected = enabled[Math.min(index, enabled.length - 1)];

  const run = (name: Builtin, arg = "") => {
    if (name === "help") return change("/");
    const why = props.onCommand(name, arg);
    if (why === undefined) change("");
    else setRefused(why);
  };
  const apply = (o: Option) => {
    if (!o.enabled) return;
    if (o.level !== undefined) run("effort", o.level);
    else if (o.builtin && !TAKES_ARG.has(o.name as Builtin)) run(o.name as Builtin);
    else change(`/${o.name} `);
  };
  const send = () => {
    if (off || voicing || text.trim() === "") return;
    const s = slashOf(text.trim(), props.skills, props.builtins);
    if (s.kind === "builtin") return run(s.name, s.arg);
    if (s.kind === "refused") return setRefused(s.text);
    // Kept as typed until the turn is over.
    if (props.busy !== undefined) return;
    // A plain message goes as typed; a skill goes as the terminal words it.
    const out = s.text === text.trim() ? text : s.text;
    // The local end takes TEXT_BYTES of text, counted as UTF-8 (C4): said here, with both
    // numbers, before the message goes and comes back refused.
    const bytes = new TextEncoder().encode(out).length;
    if (bytes > TEXT_BYTES) return setRefused(tooLong(bytes));
    props.onSend(out);
    edit({ kind: "sent", from });
    reset();
  };
  const move = (by: number) => {
    const n = enabled.length;
    // From the index React holds, not this render's: keys can come faster than renders.
    if (n > 0) setIndex((i) => (Math.min(i, n - 1) + by + n) % n);
  };
  const optionId = (o: Option) => `slash-opt-${o.name.replace(/\s/g, "-")}`;

  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      {off || waitReason !== undefined ? (
        <p className="reason">{props.blocked ?? waitReason}</p>
      ) : null}
      {props.error === undefined && refused === undefined ? null : (
        <p className="err" role="alert">
          {refused ?? props.error}
        </p>
      )}
      {menu === undefined ? null : (
        <div
          id="slash-menu"
          ref={menuBox}
          className="menu slash"
          role="listbox"
          aria-label="指令與可用的 skills"
        >
          <div className="menu-scroll">
            {menu.length === 0 ? (
              <div className="grp">找不到符合的指令或 skill</div>
            ) : (
              menu.map((o, i) => (
                <div key={o.name} role="presentation">
                  {o.group === menu[i - 1]?.group ? null : <div className="grp">{o.group}</div>}
                  <button
                    id={optionId(o)}
                    className={o === selected ? "item sel" : "item"}
                    type="button"
                    role="option"
                    aria-selected={o === selected}
                    aria-disabled={!o.enabled}
                    title={
                      o.localOnly === true
                        ? "此 skill 僅限在本機終端 tars claude 執行"
                        : o.description
                    }
                    tabIndex={-1}
                    // Keep the focus in the text box.
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => apply(o)}
                  >
                    <b className="cmd">/{o.name}</b>
                    <span className="desc">{o.description}</span>
                    {o.args === undefined ? null : <span className="args">{o.args}</span>}
                    {o.localOnly === true ? <span className="tag">僅限本機</span> : null}
                    {o.checked === true ? <Icon name="check" size={14} /> : null}
                  </button>
                </div>
              ))
            )}
          </div>
          <div className="hint">
            <span>
              {!levels
                ? `共 ${menu.length} 項（往下捲動檢視 Skills 與本機限定）`
                : enabled.length > 0
                  ? "選取後自下一則訊息生效"
                  : "沒有可選的推理強度"}
            </span>
            <span className="keys">↑↓ 選擇 · Tab/Enter 套用 · Esc 關閉</span>
          </div>
        </div>
      )}
      {/* shadcn's Input Group: the box, the text that grows with its lines, the toolbar. */}
      <InputGroup className={live ? "box voice-halo" : "box"}>
        <InputGroupTextarea
          id="composer-input"
          ref={input}
          className="input"
          rows={1}
          role="combobox"
          aria-label="訊息"
          aria-autocomplete="list"
          aria-controls="slash-menu"
          aria-expanded={menu !== undefined}
          {...(menu !== undefined && selected !== undefined
            ? { "aria-activedescendant": optionId(selected) }
            : {})}
          placeholder="輸入訊息，或 / 開啟選單"
          value={text}
          disabled={off}
          readOnly={voicing}
          onChange={(e) => change(e.target.value)}
          onKeyDown={(e) => {
            // A key the IME takes, picking a word: Safari's last one, the Enter that ends it,
            // comes after compositionend with isComposing false and keyCode 229.
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (menu !== undefined) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                return move(e.key === "ArrowDown" ? 1 : -1);
              }
              if (e.key === "Escape") {
                e.preventDefault();
                return setClosed(true);
              }
              if (((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") && selected) {
                e.preventDefault();
                return apply(selected);
              }
            }
            if (e.key === "Enter" && !e.shiftKey && !touch()) {
              e.preventDefault();
              send();
            }
          }}
        />
        {v?.status === undefined ? null : <VoiceLine voice={voice} />}
        <InputGroupAddon align="block-end" className="tools">
          {props.setup}
          <span className="sp" />
          {voicing ? null : props.ring}
          {v?.status === undefined ? null : live ? (
            <button
              className="icon-btn mic live"
              type="button"
              aria-label="停止錄音"
              onClick={voice.stop}
            >
              <span className="disc">
                <Icon name="stop" size={14} />
              </span>
            </button>
          ) : (
            <button
              className="icon-btn mic"
              type="button"
              aria-label="語音輸入"
              title={micTitle(v.status, micOff)}
              disabled={micOff !== undefined || voice.phase.kind === "stopping"}
              aria-busy={voice.phase.kind === "stopping"}
              onClick={(e) => pressMic(e.currentTarget)}
            >
              <Icon name="mic" size={16} />
            </button>
          )}
          {props.canAbort ? (
            <button className="send" type="button" onClick={props.onAbort}>
              <span className="disc">
                <Icon name="stop" size={14} />
              </span>
              <span className="sr-only">停止</span>
            </button>
          ) : (
            <button
              className="send"
              type="submit"
              disabled={off || voicing || props.busy !== undefined || text.trim() === ""}
            >
              {/* An arrow, not the menus' chevron: this sends, it opens nothing. */}
              <span className="disc">
                <Icon name="send" size={16} />
              </span>
              <span className="sr-only">送出</span>
            </button>
          )}
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
}

/**
 * What the microphone is doing, in words, between the text and the toolbar (mobile-11). One live
 * region that stays, so what comes into it is read: connecting, listening, a note, a failure.
 */
function VoiceLine({ voice }: { voice: Voice }) {
  const { phase } = voice;
  return (
    <div className={phase.kind === "failed" ? "voice-line failed" : "voice-line"} role="status">
      {phase.kind === "listening" ? (
        <>
          <span className="voice-bars" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
            <i />
          </span>
          <span className="now">{LISTENING}</span>
        </>
      ) : phase.kind === "stopping" ? (
        <span>{STOPPING}</span>
      ) : phase.kind === "connecting" ? (
        <span>{ASKING}</span>
      ) : phase.kind === "idle" ? null : (
        <>
          <span className="said">{phase.text}</span>
          <button className="btn slim" type="button" onClick={voice.dismiss}>
            關閉
          </button>
        </>
      )}
    </div>
  );
}
