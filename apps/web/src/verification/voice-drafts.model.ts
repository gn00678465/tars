/**
 * The voice-drafts oracle's independent model: what the page should show after each step of a
 * history, from the laws V1-V8 (verification/voice-drafts/VoiceDrafts.tla), the voice contract
 * (packages/protocol voice.*) and the page's documented behaviour, without production's code.
 *
 * It keeps a different shape from production on purpose. Production keeps one text map, a
 * "writing" pointer and a request origin in App's reducer; here each session is a record that holds
 * its own conversation, the text around its insertion point and whether it may still write, and
 * the conversation a reply names is decided from the history of visits.
 *
 * A step is one React update: its events land in the order given, and each one's effects on the
 * voice session (ending a session that lost its writing, a lost connection) come with it, as
 * App's reducer and useVoice take every event when it arrives. Only what the browser does later
 * (the worklet's flush, the microphone's answer) waits for the end of the step.
 *
 * Marks (the coverage states) name the events of the step they need; a mark counts only once the
 * driver reports each of those events delivered to App (the oracle's `reached`).
 */

export const NEW = "new";

/**
 * ack names the turn and its conversation; plain is an ack before the turn exists (its turn
 * message follows); started is the turn message; nack refuses it.
 */
export type Reply = "ack" | "plain" | "started" | "nack";

export type Action =
  /** The owner types: the step's token goes at the end of the box. */
  | { readonly k: "type" }
  | { readonly k: "erase" }
  | { readonly k: "send" }
  /** The owner types /new over the line and sends it: the built-in, not a message. */
  | { readonly k: "slash" }
  /** Enter in the box: an IME composing takes it. */
  | { readonly k: "enter" }
  | { readonly k: "ime"; readonly on: boolean }
  /** The sidebar: 新對話 (pick 0) or a listed conversation; the same one opens it again. */
  | { readonly k: "open"; readonly pick: number }
  /** A newer conversation pushes a listed one off the list; it is not archived. */
  | { readonly k: "hide"; readonly pick: number }
  /** The list comes again with every conversation not archived. */
  | { readonly k: "refresh" }
  | { readonly k: "archive"; readonly pick: number }
  /** The local end answers the message on its way: ack or turn started name its conversation. */
  /** A nack gives one of REPLY_NACKS. */
  | { readonly k: "reply"; readonly how: Reply; readonly reason: number }
  /** The turn last started ends (turn completed), in its conversation. */
  | { readonly k: "completed" }
  /** status says no turn runs. */
  | { readonly k: "idle" }
  /**
   * The scripts page opens (the composer unmounts); back is the way to the conversations a
   * desktop page has, the sidebar: the conversation marked current, or 新對話 when none is.
   */
  | { readonly k: "away" }
  | { readonly k: "back" }
  /**
   * The page loads again, back on the conversation it was on (kept.ts), listed or not: the list
   * comes as the local end has it.
   */
  | { readonly k: "reload" }
  | { readonly k: "press"; readonly at: "start" | "mid" | "end" }
  /** 停止; held: the worklet's last part comes only after FLUSH_WAIT_MS. */
  | { readonly k: "stop"; readonly held: boolean }
  /** The browser answers every microphone prompt it holds. */
  | { readonly k: "mic"; readonly deny: boolean }
  /**
   * A voice message from the local end, to the latest session (back 0) or the one before; a nack
   * gives one of NACK_REASONS.
   */
  | {
      readonly k: "srv";
      readonly m: "ready" | "text" | "done" | "empty" | "failed" | "nack";
      readonly back: 0 | 1;
      readonly reason: number;
    }
  /** The local end goes offline or comes back (relay.status). */
  | { readonly k: "live"; readonly on: boolean }
  /** One animation frame. */
  | { readonly k: "frame" }
  /** FLUSH_WAIT_MS pass. */
  | { readonly k: "tick" }
  /** The page's end wait (10 s) passes. */
  | { readonly k: "wait" }
  /**
   * One React update (one act), in this order: the local end's messages, the connection's changes
   * and at most one of the owner's clicks, since React renders between two clicks.
   */
  | { readonly k: "batch"; readonly acts: readonly Batched[] };

export type Srv = Extract<Action, { k: "srv" }>;
export type Batched = Extract<
  Action,
  {
    k:
      | "open"
      | "archive"
      | "reply"
      | "completed"
      | "idle"
      | "away"
      | "back"
      | "press"
      | "stop"
      | "srv"
      | "live"
      | "hide";
  }
>;
/** The owner's clicks: one at most in a batch. */
export const CLICKS: readonly Action["k"][] = ["open", "away", "back", "press", "stop"];

export const REPLY_NACKS = ["busy", "bad_message", "too_large", "conv_archived"] as const;
export const NACK_REASONS = ["busy", "bad_message", "not_allowed", "too_large"] as const;

export type Phase = "idle" | "connecting" | "listening" | "stopping" | "note" | "failed";

/** What the driver reads off the page after each step. */
export interface Obs {
  /** The top bar's title, or "scripts" when the scripts page is up. */
  readonly where: string;
  /** The box, null when the composer is not on the page. */
  readonly text: string | null;
  readonly phase: Phase | null;
  /** voice.stop messages, per session in start order. */
  readonly stops: readonly number[];
  readonly tracks: number;
  readonly contexts: number;
  readonly sent: readonly string[];
  /** The caret's place when this step focused the box; null when it did not. */
  readonly focus: number | null;
  /** A pull from the top would not reload; null off the conversations. */
  readonly pull: boolean | null;
}

/** A coverage state, and the events of its step (index in the batch, 0 alone) it needs delivered. */
export interface Mark {
  readonly name: string;
  readonly needs: readonly number[];
}

/** Facts about the step that pick what a law compares. */
export interface StepFacts {
  readonly action: Action["k"];
  /** Sessions whose conversation the page left while they could write, by number. */
  readonly left: readonly number[];
  /** A server message for a session that is no longer the one under way. */
  readonly stale: boolean;
  readonly renamed: boolean;
  /** The shown conversation's draft was sent and nothing was typed there since. */
  readonly sentHere: boolean;
  /** A voice message or a lost connection reached the session writing on screen. */
  readonly ends: boolean;
  /**
   * The page gave the box the focus without a caret to place: 新對話, the archive of the
   * conversation on screen, or the box mounting again after one of those.
   */
  readonly boxFocus: boolean;
  readonly reach: readonly Mark[];
}

export interface Expected {
  readonly obs: readonly Obs[];
  readonly facts: readonly StepFacts[];
}

export const typedToken = (step: number) => `t${step}`;
export const heardToken = (session: number, step: number) => `[${session}.${step}]`;

/** The local end's conversations: listed at first, then the ones messages create. */
export const BASE = [
  { id: "c1", title: "甲" },
  { id: "c2", title: "乙" },
  { id: "c3", title: "丙" },
] as const;
export const createdTitle = (n: number) => `新${n}`;
export const createdId = (n: number) => `x${n}`;
/** The title the top bar gives a conversation the list does not have. */
export const UNLISTED = "另一個對話";
export const NEW_TITLE = "新對話";

interface Session {
  readonly no: number;
  /** The conversation it began in; follows the rename. */
  conv: string;
  readonly before: string;
  readonly after: string;
  /** The page still lets it write: on its conversation since it began. */
  writes: boolean;
  /** Under way on the audio side (the hook's session). */
  current: boolean;
  ready: boolean;
  /** A microphone prompt is out for it. */
  asked: boolean;
  granted: boolean;
  stopping: boolean;
  /** Its last audio part is held by the worklet. */
  flushHeld: boolean;
  /** 停止 asked the worklet for its last part this step; it comes after the step. */
  flushSoon: boolean;
  /** voice.stop went, or could not: its end wait runs. */
  stopped: boolean;
  /** Audio torn down: the flush done, or over. */
  released: boolean;
  stops: number;
  /** Any text came for it, written or not. */
  heard: boolean;
  left: boolean;
}

interface Sent {
  readonly from: string;
  /** The visit of `from` it went in. */
  readonly visit: number;
  /** A plain ack came: the local end runs it, its turn message to come. */
  acked: boolean;
}

const VOICING: readonly Phase[] = ["connecting", "listening", "stopping"];

export function model(plan: readonly Action[]): Expected {
  let page: "chat" | "away" = "chat";
  let slot = NEW;
  let visit = 0;
  /** The visit the composer last saw (a fresh composer sees the one it mounts in). */
  let seenVisit = 0;
  let texts = new Map<string, string>();
  let listed: string[] = BASE.map((c) => c.id);
  const archived = new Set<string>();
  const created: string[] = [];
  let pending: Sent | undefined;
  /** The conversation of the turn last started, until it ends. */
  let turnIn: string | undefined;
  /** A started turn shown on screen: the send button waits for it. */
  let busy = false;
  let live = true;
  let composing = false;
  /** 新對話 presses and archives of the conversation on screen since the page loaded. */
  let started = 0;
  const sessions: Session[] = [];
  let phase: Phase = "idle";
  let caret: { conv: string; at: number; frame: boolean } | undefined;
  const sent: string[] = [];
  let sentClean = new Set<string>();
  const obs: Obs[] = [];
  const facts: StepFacts[] = [];

  const textOf = (k: string) => texts.get(k) ?? "";
  const setText = (k: string, t: string) => {
    if (t === "") texts.delete(k);
    else texts.set(k, t);
  };
  const current = () => sessions.find((s) => s.current);
  const voicing = () => page === "chat" && VOICING.includes(phase);
  const shown = () => page === "chat";
  const titleOf = (id: string) =>
    BASE.find((c) => c.id === id)?.title ??
    (created.includes(id) ? createdTitle(created.indexOf(id) + 1) : undefined);
  const where = () =>
    page === "away"
      ? "scripts"
      : slot === NEW
        ? NEW_TITLE
        : listed.includes(slot)
          ? (titleOf(slot) ?? UNLISTED)
          : UNLISTED;
  /** voice.stop goes once per session, and only over a live connection. */
  const stopOnce = (s: Session) => {
    if (s.stopped) return;
    s.stopped = true;
    if (live) s.stops += 1;
  };
  const release = (s: Session) => {
    s.released = true;
    s.flushHeld = false;
  };
  const end = (s: Session, p: Phase) => {
    s.current = false;
    s.writes = false;
    release(s);
    if (shown()) phase = p;
  };
  const write = (s: Session, heard: string) => {
    s.heard = true;
    if (!s.writes) return false;
    setText(s.conv, s.before + heard + s.after);
    sentClean.delete(s.conv);
    return true;
  };
  /** The page is no longer where a session writes: its text stays as it is now. */
  const leaveWriting = (keep: (s: Session) => boolean) => {
    for (const s of sessions)
      if (s.writes && !keep(s)) {
        s.writes = false;
        s.left = true;
      }
  };
  /** A mark of this step; it needs the event being applied, or the ones given. */
  let at = 0;
  let marks: Mark[] = [];
  const reach = (name: string, needs: readonly number[] = [at]) => marks.push({ name, needs });

  /** The conversation on screen changes, by the owner or an archive: another visit. */
  const move = (to: string) => {
    if (voicing()) reach("leave-while-voicing");
    if (phase === "stopping") reach("leave-while-stopping");
    if (textOf(slot) !== "" && slot === NEW) reach("new-draft-left");
    composing = composing && page === "chat";
    slot = to;
    visit += 1;
    busy = false;
    // A conversation opened again keeps its session; the new one is another one each visit.
    leaveWriting((s) => s.conv === to && to !== NEW && page === "chat");
  };
  const unmount = () => {
    leaveWriting(() => false);
    const s = current();
    if (s !== undefined) {
      stopOnce(s);
      end(s, "idle");
    }
    composing = false;
    if (caret !== undefined) caret.frame = false;
  };
  const mount = (step: StepState) => {
    phase = "idle";
    seenVisit = visit;
    if (started > 0) step.boxFocus = true;
  };
  const start = (step: StepState) => {
    started += 1;
    step.boxFocus = true;
  };
  /** Opening a conversation gives the focus to its thread, after the box mounting takes it. */
  const thread = (step: StepState) => {
    step.boxFocus = false;
  };
  /** The reply to the message on its way, as the local end words it. */
  const answer = (how: Reply) => {
    if (pending === undefined || !live) return;
    const from = pending;
    if (how === "plain") {
      from.acked = true;
      return;
    }
    pending = undefined;
    if (how === "nack") {
      if (from.from !== slot) reach("refused-elsewhere");
      return;
    }
    const conv = from.from === NEW ? createdId(created.length + 1) : from.from;
    if (from.from === NEW) created.push(conv);
    const here = from.from === NEW && slot === NEW && from.visit === visit;
    if (!here && slot === NEW && voicing()) reach("reply-elsewhere-while-voicing");
    if (!here && slot === NEW && textOf(NEW) !== "") reach("reply-elsewhere-new-draft");
    if (how === "started") turnIn = conv;
    if (here) {
      if (voicing()) reach("rename-while-voicing");
      if (phase === "stopping") reach("rename-while-stopping");
      setText(conv, textOf(NEW));
      setText(NEW, "");
      if (sentClean.delete(NEW)) sentClean.add(conv);
      for (const s of sessions) if (s.conv === NEW && s.writes) s.conv = conv;
      if (caret?.conv === NEW) caret = { ...caret, conv };
      slot = conv;
      stepNow.renamed = true;
    }
    // Only a turn in the conversation on screen holds its send button.
    if (how === "started") {
      if (slot === conv) busy = true;
      else reach("started-elsewhere");
    }
  };

  /**
   * What useVoice does with App's state after each event: a session that lost its writing is
   * abandoned (voice.stop once, if the connection is up), one whose connection is gone ends with
   * no voice.stop, and a move takes away a failure said for the conversation before.
   */
  const sync = () => {
    if (!shown()) return;
    const moved = seenVisit !== visit;
    seenVisit = visit;
    const s = current();
    if (s !== undefined && !live) {
      reach("disconnect-while-voicing");
      end(s, "failed");
    } else if (s !== undefined && !s.writes) {
      stopOnce(s);
      end(s, "note");
    } else if (s === undefined && moved && phase === "failed") phase = "idle";
  };

  let stepNow: StepState = newStep(true);
  /** In a batch: the list as the sidebar shows it, rendered before the update. */
  let rendered: readonly string[] | undefined;
  /** In a batch: the voice phase the composer showed before the update. */
  let renderedPhase: Phase | undefined;
  /** In a batch: whether the composer was online when rendered before the update. */
  let renderedLive: boolean | undefined;
  /** In a batch: the conversation slot the composer showed before the update. */
  let renderedSlot: string | undefined;
  const apply = (a: Action, i: number, step: StepState): void => {
    switch (a.k) {
      case "type":
        if (shown() && live && !voicing()) {
          setText(slot, textOf(slot) + typedToken(i));
          sentClean.delete(slot);
        }
        return;
      case "erase":
        if (shown() && live && !voicing()) setText(slot, "");
        return;
      case "ime":
        if (shown()) {
          if (a.on && !composing) reach("ime-composing");
          composing = a.on;
        }
        return;
      case "slash":
        // The built-in runs even while a message waits; the line it was typed in is cleared.
        if (!shown() || !live || voicing()) return;
        if (slot !== NEW && textOf(NEW) !== "") reach("slash-new-over-draft");
        setText(slot, "");
        sentClean.delete(slot);
        move(NEW);
        start(step);
        return;
      case "enter":
      case "send": {
        if (!shown() || !live || voicing() || busy || pending !== undefined) return;
        if (a.k === "enter" && composing) {
          if (textOf(slot) !== "") reach("ime-enter");
          return;
        }
        if (textOf(slot).trim() === "") return;
        if (sessions.some((s) => s.conv === slot && s.left)) reach("send-after-left-voice");
        if (turnIn !== undefined && turnIn !== slot) reach("send-after-turn-elsewhere");
        sent.push(textOf(slot));
        setText(slot, "");
        sentClean.add(slot);
        pending = { from: slot, visit, acked: false };
        return;
      }
      case "open": {
        const to = [NEW, ...listed][a.pick % (listed.length + 1)] ?? NEW;
        // Offline, the sidebar shows no conversations: only 新對話 is there.
        if (to !== NEW && !step.listShown) return;
        const away = page === "away";
        page = "chat";
        move(to);
        if (to === NEW) start(step);
        if (away) mount(step);
        if (to !== NEW) thread(step);
        return;
      }
      case "hide": {
        const c = listed[a.pick % Math.max(listed.length, 1)];
        if (c === undefined) return;
        if (textOf(c) !== "") reach("hidden-draft");
        listed = listed.filter((x) => x !== c);
        return;
      }
      case "refresh": {
        const back = [...BASE.map((c) => c.id), ...created].filter((c) => !archived.has(c));
        if (back.some((c) => !listed.includes(c) && textOf(c) !== "")) reach("draft-relisted");
        listed = back;
        return;
      }
      case "archive": {
        const c = listed[a.pick % Math.max(listed.length, 1)];
        if (c === undefined) return;
        if (textOf(c) !== "") reach("archived-draft");
        listed = listed.filter((x) => x !== c);
        archived.add(c);
        if (slot !== c) return;
        move(NEW);
        start(step);
        return;
      }
      case "reply":
        return answer(a.how);
      case "completed":
        if (turnIn === undefined || !live) return;
        if (turnIn === slot) busy = false;
        else reach("completed-elsewhere");
        turnIn = undefined;
        return;
      case "idle":
        if (!live) return;
        if (busy) reach("idle-ends-turn");
        busy = false;
        turnIn = undefined;
        return;
      case "away":
        if (page !== "chat") return;
        if ([...texts.values()].some((t) => t !== "")) reach("away-with-drafts");
        if (voicing()) reach("away-while-voicing");
        unmount();
        page = "away";
        return;
      case "back": {
        if (page !== "away") return;
        // The sidebar clicked is the one on screen: in an update, as rendered before it.
        const seen = rendered ?? listed;
        const to = step.listShown && slot !== NEW && seen.includes(slot) ? slot : NEW;
        page = "chat";
        move(to);
        if (to === NEW) start(step);
        mount(step);
        if (to !== NEW) thread(step);
        return;
      }
      case "reload": {
        if (slot !== NEW && !listed.includes(slot)) reach("reload-unlisted");
        leaveWriting(() => false);
        for (const s of sessions) if (s.current) end(s, "idle");
        // The local end made the conversation the message on its way went to; the list is its own.
        if (pending?.from === NEW) {
          created.push(createdId(created.length + 1));
          listed = [...listed, createdId(created.length)];
        }
        pending = undefined;
        texts = new Map();
        sentClean = new Set();
        caret = undefined;
        page = "chat";
        visit = 0;
        busy = false;
        turnIn = undefined;
        live = true;
        composing = false;
        started = 0;
        mount(step);
        return;
      }
      case "press": {
        if (!shown() || voicing() || current() !== undefined) return;
        // In an update the button is the one rendered before it: while voicing, 停止 (or off).
        if (renderedPhase !== undefined && VOICING.includes(renderedPhase)) return;
        if (!live) {
          // Offline arrived earlier in the same update: the rendered button was clickable, so
          // useVoice.start() runs and refuses with NOT_SENT_OFFLINE (phase = "failed").
          if (renderedLive === true) phase = "failed";
          return;
        }
        const t = textOf(slot);
        const n = a.at === "start" ? 0 : a.at === "end" ? t.length : Math.floor(t.length / 2);
        const s: Session = {
          no: sessions.length + 1,
          conv: renderedSlot ?? slot,
          before: t.slice(0, n),
          after: t.slice(n),
          writes: true,
          current: true,
          ready: false,
          asked: true,
          granted: false,
          stopping: false,
          flushHeld: false,
          flushSoon: false,
          stopped: false,
          released: false,
          stops: 0,
          heard: false,
          left: false,
        };
        sessions.push(s);
        // An earlier move in the same update (e.g. archive) already left the rendered slot:
        // state.ts rejects voice_start for the stale screen and useVoice.sync() abandons it.
        if (renderedSlot !== undefined && renderedSlot !== slot) {
          s.writes = false;
          s.current = false;
          s.released = true;
          s.stopped = true;
          s.stops = 1;
          s.left = true;
          phase = "note";
          return;
        }
        phase = "connecting";
        return;
      }
      case "stop": {
        const s = current();
        if (!shown() || s === undefined || (phase !== "connecting" && phase !== "listening"))
          return;
        // Only a worklet that runs (listening) holds a last part; with none the flush is done at once.
        const running = phase === "listening";
        s.stopping = true;
        phase = "stopping";
        if (a.held && running) s.flushHeld = true;
        else s.flushSoon = true;
        return;
      }
      case "tick":
        for (const s of sessions) if (s.flushHeld && s.current) flushed(s);
        // FLUSH_WAIT_MS is longer than a frame.
        frame(step);
        return;
      case "mic":
        for (const s of sessions) {
          if (!s.asked) continue;
          s.asked = false;
          if (!s.current) continue;
          if (a.deny) {
            // Refused after 停止 too: that session is over, and the next press starts another.
            reach(s.stopping ? "mic-denied-while-stopping" : "mic-denied");
            stopOnce(s);
            end(s, "failed");
          } else if (!s.stopping) {
            s.granted = true;
            if (s.ready) phase = "listening";
          }
        }
        return;
      case "srv": {
        const s = sessions[sessions.length - 1 - a.back];
        if (s === undefined) return;
        if (!s.current) {
          step.stale = true;
          if (s.left && current() !== undefined) reach("stale-after-leave");
          if (!live) reach("message-after-offline");
          return;
        }
        if (a.m !== "ready" && a.m !== "nack" && s.writes) step.ends = true;
        const heard = heardToken(s.no, i);
        switch (a.m) {
          case "ready":
            s.ready = true;
            if (s.granted && !s.stopping) phase = "listening";
            return;
          case "text":
            write(s, heard);
            return;
          case "done":
            if (write(s, heard)) {
              caret = { conv: s.conv, at: s.before.length + heard.length, frame: shown() };
              reach("done-final");
            }
            end(s, "idle");
            return;
          case "empty":
            end(s, s.heard ? "idle" : "note");
            return;
          case "failed":
            write(s, heard);
            reach("failed-end");
            end(s, "failed");
            return;
          case "nack":
            reach("voice-nack");
            end(s, "failed");
            return;
        }
        return;
      }
      case "live": {
        if (a.on === live) return;
        if (!a.on && current()?.writes === true) step.ends = true;
        live = a.on;
        return;
      }
      case "frame":
      case "wait":
        if (a.k === "wait") {
          const s = current();
          if (s?.flushHeld === true) flushed(s);
          else if (s?.stopping === true && s.stopped) end(s, "failed");
        }
        frame(step);
        return;
      case "batch":
        batch(a.acts, i, step);
        return;
    }
  };

  /** The frame after a done write places the caret, only in the conversation on screen. */
  function frame(step: StepState) {
    if (caret?.frame === true) {
      if (caret.conv === slot && shown()) step.focus = Math.min(caret.at, textOf(slot).length);
      else reach("caret-elsewhere");
    }
    if (caret !== undefined) caret.frame = false;
  }

  /** Each event of one React update in turn, each with its effects; marks over several of them. */
  function batch(acts: readonly Batched[], i: number, step: StepState) {
    rendered = listed;
    renderedPhase = shown() ? phase : undefined;
    renderedLive = live;
    renderedSlot = shown() ? slot : undefined;
    let moveAt = -1;
    /** The move ended a session under way (it ends at the move, before what follows). */
    let moveVoicing = false;
    let offAt = -1;
    let offVoicing = false;
    for (const [n, x] of acts.entries()) {
      at = n;
      const wasVoicing = current() !== undefined;
      const wasLive = live;
      const where = `${slot}/${visit}/${page}`;
      apply(x, i, step);
      sync();
      if (where !== `${slot}/${visit}/${page}`) {
        moveAt = n;
        moveVoicing = wasVoicing;
      }
      if (wasLive && !live) {
        offAt = n;
        offVoicing = wasVoicing;
      }
      if (x.k === "srv" && moveAt >= 0 && moveVoicing) {
        reach("batch-move-message", [moveAt, n]);
        if (offAt > moveAt) reach("batch-move-offline-message", [moveAt, offAt, n]);
      }
      if (!wasLive && live && offVoicing) reach("offline-online-in-update", [offAt, n]);
      if (x.k === "away" && offAt >= 0 && offAt < n)
        reach("offline-then-away-in-update", [offAt, n]);
      if (offAt === n && moveAt >= 0 && acts[moveAt]?.k === "away")
        reach("away-then-offline-in-update", [moveAt, n]);
      const clicked = acts.slice(0, n).findIndex((y) => CLICKS.includes(y.k));
      if (x.k === "srv" && clicked >= 0) {
        reach("click-and-message-in-update", [clicked, n]);
        if (acts[clicked]?.k === "stop" && x.m === "done")
          reach("stop-and-final-in-update", [clicked, n]);
      }
    }
    rendered = undefined;
    renderedPhase = undefined;
    renderedLive = undefined;
    renderedSlot = undefined;
    at = 0;
  }

  /** The worklet's last part is out: the audio goes, then voice.stop and the end wait. */
  function flushed(s: Session) {
    release(s);
    s.flushSoon = false;
    if (!live) end(s, "failed");
    else stopOnce(s);
  }

  plan.forEach((a, i) => {
    const step = newStep(live);
    stepNow = step;
    marks = step.reach;
    at = 0;
    apply(a, i, step);
    if (a.k !== "batch") sync();
    // The browser's flush answers after the update: a session over by then sends nothing.
    for (const s of sessions)
      if (s.flushSoon) {
        if (s.current) flushed(s);
        s.flushSoon = false;
      }
    sync();
    // An offline page disables the box, which then takes no focus.
    const focused = step.boxFocus && shown() && live;
    const held = [...texts].filter(([, t]) => t !== "").map(([c]) => c);
    const back = (c: string) => c === slot || c === NEW || listed.includes(c);
    if (held.some((c) => !back(c))) marks.push({ name: "unreachable-draft", needs: [] });
    obs.push({
      where: where(),
      text: shown() ? textOf(slot) : null,
      phase: shown() ? phase : null,
      stops: sessions.map((s) => s.stops),
      tracks: sessions.filter((s) => s.granted && !s.released).length,
      contexts: sessions.filter((s) => !s.released).length,
      sent: [...sent],
      focus: focused ? 0 : step.focus,
      pull: shown() ? held.some(back) || voicing() : null,
    });
    facts.push({
      action: a.k,
      left: sessions.filter((s) => s.left).map((s) => s.no),
      stale: step.stale,
      renamed: step.renamed,
      sentHere: shown() && sentClean.has(slot),
      ends: step.ends,
      boxFocus: focused,
      reach: step.reach,
    });
  });
  return { obs, facts };
}

function newStep(listShown: boolean): StepState {
  return {
    reach: [],
    stale: false,
    renamed: false,
    focus: null,
    ends: false,
    boxFocus: false,
    listShown,
  };
}

interface StepState {
  readonly reach: Mark[];
  stale: boolean;
  renamed: boolean;
  focus: number | null;
  ends: boolean;
  boxFocus: boolean;
  /** The sidebar's list as the step's clicks find it: rendered before the step. */
  readonly listShown: boolean;
}
