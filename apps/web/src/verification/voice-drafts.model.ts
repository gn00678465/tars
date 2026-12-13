/**
 * The voice-drafts oracle's independent model: what the page should show after each step of a
 * history, from the laws V1-V8 (verification/voice-drafts/VoiceDrafts.tla) and the voice
 * contract (packages/protocol voice.*), without production's reducer or hook.
 *
 * It keeps a different shape from production on purpose. Production keeps one text map and a
 * "writing" pointer that renames and leaves move; here each session is a record that holds its
 * owner, the text around its insertion point, and whether it may still write; and which drafts
 * hold the pull is read from the conversations the page can open, not from the drafts' keys.
 */

export const NEW = "new";

export type Action =
  /** The owner types: the step's token goes at the end of the box. */
  | { readonly k: "type" }
  | { readonly k: "erase" }
  | { readonly k: "send" }
  /** The sidebar: 新對話 (pick 0) or a listed conversation. */
  | { readonly k: "open"; readonly pick: number }
  /** A conversation the list does not show: a reload's kept one, a notice's link. */
  | { readonly k: "visit"; readonly pick: number }
  /** The list's first CONV_LIST rows push a conversation out; it is not archived. */
  | { readonly k: "hide"; readonly pick: number }
  /** The first message from the new conversation is answered with its id. */
  | { readonly k: "ack" }
  /** The list came again with every conversation not archived (one pushed out comes back). */
  | { readonly k: "refresh" }
  | { readonly k: "archive"; readonly pick: number }
  | { readonly k: "press"; readonly at: "start" | "mid" | "end" }
  | { readonly k: "stop" }
  /** The browser answers every microphone prompt it holds. */
  | { readonly k: "mic"; readonly deny: boolean }
  /** A voice message from the local end, to the latest session (back 0) or the one before. */
  | {
      readonly k: "srv";
      readonly m: "ready" | "text" | "done" | "empty" | "failed" | "nack";
      readonly back: 0 | 1;
    }
  | { readonly k: "live"; readonly on: boolean }
  /** One animation frame. */
  | { readonly k: "frame" }
  /** The page's end wait (10 s) passes. */
  | { readonly k: "wait" }
  /** A page change and a voice message in one React update (one act). */
  | { readonly k: "batch"; readonly move: Move; readonly msg: Srv };

export type Srv = Extract<Action, { k: "srv" }>;
export type Move = Extract<Action, { k: "open" | "visit" | "archive" | "ack" | "live" }>;

export type Phase = "idle" | "connecting" | "listening" | "stopping" | "note" | "failed";

/** What the driver reads off the page after each step. */
export interface Obs {
  readonly slot: string;
  readonly text: string;
  readonly phase: Phase;
  /** voice.stop messages, per session in start order. */
  readonly stops: readonly number[];
  readonly tracks: number;
  readonly contexts: number;
  readonly sent: readonly string[];
  /** The caret's place when this step focused the box; null when it did not. */
  readonly focus: number | null;
  /** The last onDraft: a pull from the top would not reload. */
  readonly pull: boolean;
}

/** Facts about the step that pick what a law compares. */
export interface StepFacts {
  readonly action: Action["k"];
  /** Sessions whose conversation the page left while they ran, by number. */
  readonly left: readonly number[];
  /** A server message for a session that is no longer the one under way. */
  readonly stale: boolean;
  /** The new conversation got its id here, in the visit it was sent from. */
  readonly renamed: boolean;
  /** The shown conversation's draft was sent and nothing was typed there since. */
  readonly sentHere: boolean;
  readonly reach: readonly string[];
}

export interface Expected {
  readonly obs: readonly Obs[];
  readonly facts: readonly StepFacts[];
}

export const typedToken = (step: number) => `t${step}`;
export const heardToken = (session: number, step: number) => `[${session}.${step}]`;

interface Step {
  readonly reach: string[];
  stale: boolean;
  renamed: boolean;
  focus: number | null;
}

interface Session {
  readonly no: number;
  owner: string;
  readonly before: string;
  readonly after: string;
  ready: boolean;
  /** A microphone prompt is out for it. */
  asked: boolean;
  granted: boolean;
  stopping: boolean;
  /** Audio torn down: stopped, or over. */
  released: boolean;
  stops: number;
  wrote: boolean;
  /** Was under way when the page left its conversation. */
  left: boolean;
}

const VOICING: readonly Phase[] = ["connecting", "listening", "stopping"];
const BASE = ["c1", "c2"];
/** A conversation on the local end the list does not show at first. */
export const OFF = ["c3"];

export function model(plan: readonly Action[]): Expected {
  let slot = NEW;
  let visit = 0;
  const texts = new Map<string, string>();
  let listed = [...BASE];
  const archived = new Set<string>();
  const created: string[] = [];
  let awaiting: number | undefined;
  let live = true;
  const sessions: Session[] = [];
  let current: Session | undefined;
  let phase: Phase = "idle";
  let caret: { slot: string; at: number } | undefined;
  const sent: string[] = [];
  const sentClean = new Set<string>();
  const obs: Obs[] = [];
  const facts: StepFacts[] = [];

  const textOf = (k: string) => texts.get(k) ?? "";
  const setText = (k: string, t: string) => {
    if (t === "") texts.delete(k);
    else texts.set(k, t);
  };
  const voicing = () => VOICING.includes(phase);
  const end = (s: Session, p: Phase) => {
    s.released = true;
    current = undefined;
    phase = p;
  };
  /** voice.stop goes once per session, and only over a live connection. */
  const stopOnce = (s: Session) => {
    if (live && s.stops === 0) s.stops = 1;
  };
  const write = (s: Session, heard: string) => {
    s.wrote = true;
    setText(s.owner, s.before + heard + s.after);
    sentClean.delete(s.owner);
  };
  const leave = (to: string) => {
    if (current !== undefined) {
      current.left = true;
      stopOnce(current);
      end(current, "note");
    } else if (phase === "failed") phase = "idle";
    slot = to;
    visit += 1;
  };

  const apply = (a: Action, i: number, step: Step): void => {
    const { reach } = step;
    switch (a.k) {
      case "type":
        if (!voicing()) {
          setText(slot, textOf(slot) + typedToken(i));
          sentClean.delete(slot);
        }
        break;
      case "erase":
        if (!voicing()) setText(slot, "");
        break;
      case "send":
        if (!voicing() && textOf(slot).trim() !== "") {
          sent.push(textOf(slot));
          setText(slot, "");
          sentClean.add(slot);
          if (slot === NEW) awaiting = visit;
          if (sessions.some((s) => s.owner === slot && s.left)) reach.push("send-after-left-voice");
        }
        break;
      case "open": {
        const to = [NEW, ...listed][a.pick % (listed.length + 1)] ?? NEW;
        if (to === slot) visit += 1;
        else {
          if (voicing()) reach.push("leave-while-voicing");
          if (phase === "stopping") reach.push("leave-while-stopping");
          if (textOf(slot) !== "" && slot === NEW) reach.push("new-draft-left");
          leave(to);
        }
        break;
      }
      case "ack":
        if (awaiting !== undefined) {
          const id = `x${created.length + 1}`;
          created.push(id);
          if (slot === NEW && awaiting === visit) {
            if (voicing()) reach.push("rename-while-voicing");
            setText(id, textOf(NEW));
            setText(NEW, "");
            if (sentClean.delete(NEW)) sentClean.add(id);
            for (const s of sessions) if (s.owner === NEW && !s.released) s.owner = id;
            if (caret?.slot === NEW) caret = { ...caret, slot: id };
            slot = id;
            step.renamed = true;
          }
          awaiting = undefined;
        }
        break;
      case "visit": {
        const off = [...BASE, ...OFF, ...created].filter(
          (c) => !archived.has(c) && !listed.includes(c) && c !== slot,
        );
        const to = off[a.pick % Math.max(off.length, 1)];
        if (to === undefined) break;
        if (voicing()) reach.push("leave-while-voicing");
        leave(to);
        break;
      }
      case "hide": {
        const c = listed[a.pick % Math.max(listed.length, 1)];
        if (c === undefined) break;
        if (textOf(c) !== "") reach.push("hidden-draft");
        listed = listed.filter((x) => x !== c);
        break;
      }
      case "refresh": {
        const back = [...BASE, ...OFF, ...created].filter((c) => !archived.has(c));
        if (back.some((c) => !listed.includes(c) && textOf(c) !== "")) reach.push("draft-relisted");
        listed = back;
        break;
      }
      case "archive": {
        const c = listed[a.pick % Math.max(listed.length, 1)];
        if (c === undefined) break;
        if (textOf(c) !== "") reach.push("archived-draft");
        listed = listed.filter((x) => x !== c);
        archived.add(c);
        if (slot === c) leave(NEW);
        break;
      }
      case "press": {
        if (!live || voicing()) break;
        const t = textOf(slot);
        const at = a.at === "start" ? 0 : a.at === "end" ? t.length : Math.floor(t.length / 2);
        const s: Session = {
          no: sessions.length + 1,
          owner: slot,
          before: t.slice(0, at),
          after: t.slice(at),
          ready: false,
          asked: true,
          granted: false,
          stopping: false,
          released: false,
          stops: 0,
          wrote: false,
          left: false,
        };
        sessions.push(s);
        current = s;
        phase = "connecting";
        break;
      }
      case "stop":
        if (current !== undefined && (phase === "connecting" || phase === "listening")) {
          current.stopping = true;
          current.released = true;
          stopOnce(current);
          phase = "stopping";
        }
        break;
      case "mic":
        for (const s of sessions) {
          if (!s.asked) continue;
          s.asked = false;
          if (s !== current) continue;
          if (a.deny) {
            reach.push("mic-denied");
            stopOnce(s);
            end(s, "failed");
          } else if (!s.stopping) {
            s.granted = true;
            if (s.ready) phase = "listening";
          }
        }
        break;
      case "srv": {
        const s = sessions[sessions.length - 1 - a.back];
        if (s === undefined) break;
        if (s !== current) {
          step.stale = true;
          if (s.left && current !== undefined) reach.push("stale-after-leave");
          break;
        }
        const heard = heardToken(s.no, i);
        switch (a.m) {
          case "ready":
            s.ready = true;
            if (s.granted && !s.stopping) phase = "listening";
            break;
          case "text":
            write(s, heard);
            break;
          case "done":
            write(s, heard);
            caret = { slot: s.owner, at: s.before.length + heard.length };
            reach.push("done-final");
            end(s, "idle");
            break;
          case "empty":
            end(s, s.wrote ? "idle" : "note");
            break;
          case "failed":
            write(s, heard);
            reach.push("failed-end");
            end(s, "failed");
            break;
          case "nack":
            end(s, "failed");
            break;
        }
        break;
      }
      case "live":
        if (!a.on && live && current !== undefined) {
          reach.push("disconnect-while-voicing");
          end(current, "failed");
        }
        live = a.on;
        break;
      case "frame":
      case "wait":
        if (a.k === "wait" && current?.stopping === true) end(current, "failed");
        if (caret !== undefined) {
          if (caret.slot === slot) step.focus = Math.min(caret.at, textOf(slot).length);
          else reach.push("caret-elsewhere");
          caret = undefined;
        }
        break;
      case "batch":
        // A message handled in the update that also moves the page lands before the move: React
        // renders the new place only after the handler ran (VoiceDrafts.tla, batch semantics).
        if (
          current !== undefined &&
          (a.move.k === "open" || a.move.k === "visit" || a.move.k === "archive")
        )
          reach.push("batch-move-message");
        apply(a.msg, i, step);
        apply(a.move, i, step);
        break;
    }
  };

  plan.forEach((a, i) => {
    const step: Step = { reach: [], stale: false, renamed: false, focus: null };
    apply(a, i, step);
    const { reach, stale, renamed, focus } = step;
    const held = [...texts].filter(([, t]) => t !== "").map(([c]) => c);
    const back = (c: string) => c === slot || c === NEW || listed.includes(c);
    if (held.some((c) => !back(c))) reach.push("unreachable-draft");
    obs.push({
      slot,
      text: textOf(slot),
      phase,
      stops: sessions.map((s) => s.stops),
      tracks: current?.granted === true && !current.released ? 1 : 0,
      contexts: current !== undefined && !current.released ? 1 : 0,
      sent: [...sent],
      focus,
      pull: held.some(back) || voicing(),
    });
    facts.push({
      action: a.k,
      left: sessions.filter((s) => s.left).map((s) => s.no),
      stale,
      renamed,
      sentHere: sentClean.has(slot),
      reach,
    });
  });
  return { obs, facts };
}
