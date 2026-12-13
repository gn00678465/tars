import { type ReactNode, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { type ServerMessage, TEXT_BYTES, type VoiceMode, type WireStatus } from "@tars/protocol";
import { ASKING, LISTENING, STOPPING, unavailable } from "../voice/text.ts";
import { emptyDrafts, movement, NEW_SLOT, type Place, reduceDrafts } from "../voice/drafts.ts";
import { useVoice, type Voice, type VoiceKind } from "../voice/useVoice.ts";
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
  /** The connection is open and the local end online. */
  readonly live: boolean;
  /** Sends a voice.* message; its id, or undefined when it could not go. */
  readonly send: (kind: VoiceKind, p: object) => string | undefined;
  /** Every message from the local end, until the returned function is called. */
  readonly subscribe: (on: (m: ServerMessage) => void) => () => void;
  /** SMART unless given. */
  readonly mode?: VoiceMode;
  readonly micDelayMs?: number;
}

/** Why the microphone is off, as its title: the local end's reason in a few words (D12 7). */
const micTitle = (status: WireStatus["voice"], off: string | undefined) => {
  if (status?.ready === false)
    return status.reason === "no_key" ? "語音需要 Gemini 金鑰" : "語音未設定";
  return off ?? "語音輸入";
};

const NEW_PLACE: Place = { visit: 0, slot: NEW_SLOT };

/**
 * The composer (mobile-01, 06, 11, desktop-01): the text, the / menu above it, and the toolbar
 * under it: the run setup (mode, model), the context ring, the microphone and the send button,
 * which stops the turn while one runs. Never remounted per conversation: it keeps each one's
 * unsent text, in memory only.
 */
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
  /** The conversation on screen, whose draft the box shows (voice/drafts.ts). */
  place?: Place;
  /** The conversations the list shows, once it came: a draft for one gone from it is dropped. */
  listed?: readonly string[];
  /** Whether any draft holds text or voice is under way, each time that changes. */
  onDraft?: (draft: boolean) => void;
}) {
  const v = props.voice;
  const place = props.place ?? NEW_PLACE;
  const [drafts, dispatch] = useReducer(reduceDrafts, undefined, () =>
    emptyDrafts(place, setOf(props.listed)),
  );
  // Taken in the render that sees them, so no message of a session can reach a draft the page
  // already left (React's "storing information from previous renders").
  if (!sameIds(drafts.listed, props.listed))
    dispatch({ kind: "listed", listed: setOf(props.listed) });
  if (drafts.place.visit !== place.visit || drafts.place.slot !== place.slot)
    dispatch({ kind: "moved", place });
  const text = drafts.texts.get(place.slot) ?? "";
  const slotNow = useRef(place.slot);
  slotNow.current = place.slot;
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
    dispatch({ kind: "typed", text: next });
    reset();
  };
  const micOff = props.blocked ?? unavailable(v?.status, true, v?.live ?? false);
  const voice = useVoice({
    off: micOff,
    live: v?.live ?? false,
    ...(v?.mode === undefined ? {} : { mode: v.mode }),
    ...(v?.micDelayMs === undefined ? {} : { micDelayMs: v.micDelayMs }),
    send: (kind, p) => v?.send(kind, p),
    subscribe: (on) => v?.subscribe(on) ?? (() => undefined),
    onText: (session, said, done) => {
      dispatch({ kind: "voice_text", session, text: said, done });
      reset();
    },
    onEnd: (session) => dispatch({ kind: "voice_over", session }),
  });
  const pressMic = () => {
    const el = input.current;
    const session = voice.start();
    if (session === undefined) return;
    dispatch({
      kind: "voice_start",
      session,
      start: el?.selectionStart ?? text.length,
      end: el?.selectionEnd ?? text.length,
    });
  };
  // Leaving the conversation a session began in ends it, before the page paints.
  const was = useRef(place);
  const { left } = voice;
  useLayoutEffect(() => {
    if (movement(was.current, place) === "leave") left();
    was.current = place;
  }, [place, left]);
  // One frame per final text: a rename moves the caret's slot, and must not move the caret again.
  const caretNow = useRef(drafts.caret);
  caretNow.current = drafts.caret;
  const caretSeq = drafts.caret?.seq;
  useEffect(() => {
    if (caretSeq === undefined) return;
    const frame = requestAnimationFrame(() => {
      const caret = caretNow.current;
      if (caret === undefined || slotNow.current !== caret.slot) return;
      input.current?.focus();
      input.current?.setSelectionRange(caret.at, caret.at);
    });
    return () => cancelAnimationFrame(frame);
  }, [caretSeq]);
  const listening = voice.phase.kind === "listening";
  const voicing = listening || voice.phase.kind === "connecting" || voice.phase.kind === "stopping";
  const unsent = drafts.texts.size > 0 || voicing;
  const { onDraft } = props;
  useEffect(() => {
    onDraft?.(unsent);
  }, [onDraft, unsent]);
  // Unmounted (the plugin or scripts page), its drafts are gone: no pull is held for them.
  useEffect(() => () => onDraft?.(false), [onDraft]);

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
    dispatch({ kind: "sent" });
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
      <InputGroup className={listening ? "box voice-halo" : "box"}>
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
            if (e.key === "Enter" && !e.shiftKey) {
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
          {v?.status === undefined ? null : listening || voice.phase.kind === "connecting" ? (
            <button
              className="icon-btn mic live"
              type="button"
              aria-label="停止錄音"
              onClick={voice.stop}
            >
              <Icon name="stop" size={16} />
            </button>
          ) : (
            <button
              className="icon-btn mic"
              type="button"
              aria-label="語音輸入"
              title={micTitle(v.status, micOff)}
              disabled={micOff !== undefined || voice.phase.kind === "stopping"}
              aria-busy={voice.phase.kind === "stopping"}
              onClick={pressMic}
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
          <span>{LISTENING}</span>
        </>
      ) : phase.kind === "stopping" ? (
        <span>{STOPPING}</span>
      ) : phase.kind === "connecting" ? (
        <span>{ASKING}</span>
      ) : phase.kind === "idle" ? null : (
        <>
          <span className="said">{phase.text}</span>
          <button className="btn ghost slim" type="button" onClick={voice.dismiss}>
            關閉
          </button>
        </>
      )}
    </div>
  );
}

const setOf = (ids: readonly string[] | undefined) =>
  ids === undefined ? undefined : new Set<string>(ids);
const sameIds = (had: ReadonlySet<string> | undefined, ids: readonly string[] | undefined) =>
  had === undefined || ids === undefined
    ? had === ids
    : had.size === ids.length && ids.every((id) => had.has(id));
