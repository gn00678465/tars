/**
 * The composer's unsent text, one draft per conversation (in memory only), and which voice session
 * writes into which draft. App's reducer (state.ts) holds it, so every event, a page change, a
 * server message or a voice callback, meets it in the order it came. The rules are V1-V8 of the
 * voice-drafts verification (verification/voice-drafts/VoiceDrafts.tla):
 *
 * - A session writes only into the draft it began in, and only while that draft is on screen in the
 *   same visit (state.visits) for the new conversation. Leaving ends the session's writing at once:
 *   the draft keeps the snapshot and the text heard until then.
 * - The new conversation has one slot, NEW_SLOT, which 新對話 always comes back to. Only the reply
 *   naming the conversation of a message sent from this very visit renames it (state.ts).
 * - Only send and the user's own erasing empty a draft; only drafts the page can show again hold
 *   the pull.
 * - The owner's edits name the draft they were made in (Source), taken when the composer showed
 *   it: a command that opens another conversation and then clears its line clears that line.
 */

export const NEW_SLOT = "new";

export interface Screen {
  /** The conversation on screen, or NEW_SLOT. */
  readonly slot: string;
  /** state.visits: one more each time a conversation is opened. */
  readonly visit: number;
  /** The composer is mounted: the scripts and plugin pages unmount it. */
  readonly shown: boolean;
}

interface Writing {
  readonly session: string;
  readonly slot: string;
  readonly visit: number;
  readonly before: string;
  readonly after: string;
}

export interface Caret {
  readonly slot: string;
  readonly at: number;
  readonly finalNo: number;
}

export interface Drafts {
  readonly texts: ReadonlyMap<string, string>;
  readonly writing?: Writing;
  /** Where voice.end done leaves the caret, if that draft is on screen by then. */
  readonly caret?: Caret;
}

/** The draft the composer showed when the owner acted: its slot and visit. */
export interface Source {
  readonly slot: string;
  readonly visit: number;
}

export type DraftEvent =
  | { readonly kind: "typed"; readonly text: string; readonly from: Source }
  | { readonly kind: "sent"; readonly from: Source }
  /** A session pressed for: it may write only if its draft is still the one on screen. */
  | {
      readonly kind: "voice_start";
      readonly session: string;
      readonly start: number;
      readonly end: number;
      readonly from: Source;
    }
  /** The whole text heard so far; done: voice.end's final text, the session's voice_over next. */
  | {
      readonly kind: "voice_text";
      readonly session: string;
      readonly text: string;
      readonly done: boolean;
    }
  | { readonly kind: "voice_over"; readonly session: string };

export const noDrafts: Drafts = { texts: new Map() };

const put = (texts: ReadonlyMap<string, string>, slot: string, text: string) => {
  const next = new Map(texts);
  if (text === "") next.delete(slot);
  else next.set(slot, text);
  return next;
};

const stopWriting = (d: Drafts): Drafts => {
  const next = { ...d };
  delete next.writing;
  return next;
};

/** The draft `w` is on screen: a conversation's id outlives a visit, the new one's does not. */
const shownAt = (at: Screen, w: Source) =>
  at.shown && w.slot === at.slot && (w.slot !== NEW_SLOT || w.visit === at.visit);

/** The writing stays only while its draft is on screen. */
export function onScreen(d: Drafts, at: Screen): Drafts {
  const w = d.writing;
  if (w === undefined) return d;
  return shownAt(at, w) ? d : stopWriting(d);
}

/** The new conversation on screen got its id `to`: the same conversation, its draft follows. */
export function renamed(d: Drafts, to: string): Drafts {
  const text = d.texts.get(NEW_SLOT);
  const { writing, caret } = d;
  return {
    ...d,
    texts: text === undefined ? d.texts : put(put(d.texts, NEW_SLOT, ""), to, text),
    ...(writing?.slot === NEW_SLOT ? { writing: { ...writing, slot: to } } : {}),
    ...(caret?.slot === NEW_SLOT ? { caret: { ...caret, slot: to } } : {}),
  };
}

/**
 * A draft the page can show again: on screen, in the list, or the new slot. A page reload drops the
 * rest anyway, so they do not hold the pull. Before the list first comes every draft counts.
 */
export function holdsReachable(
  d: Drafts,
  slot: string,
  listed: readonly string[] | undefined,
): boolean {
  return [...d.texts.keys()].some(
    (k) => listed === undefined || k === slot || k === NEW_SLOT || listed.includes(k),
  );
}

export function reduceDrafts(d: Drafts, at: Screen, e: DraftEvent): Drafts {
  switch (e.kind) {
    case "typed":
      return { ...d, texts: put(d.texts, e.from.slot, e.text) };
    case "sent":
      return { ...d, texts: put(d.texts, e.from.slot, "") };
    case "voice_start": {
      if (!shownAt(at, e.from)) return d;
      const text = d.texts.get(at.slot) ?? "";
      return {
        ...d,
        writing: {
          session: e.session,
          slot: at.slot,
          visit: at.visit,
          before: text.slice(0, e.start),
          after: text.slice(e.end),
        },
      };
    }
    case "voice_text": {
      const w = d.writing;
      if (w?.session !== e.session) return d;
      const texts = put(d.texts, w.slot, w.before + e.text + w.after);
      if (!e.done) return { ...d, texts };
      const at = w.before.length + e.text.length;
      return {
        ...d,
        texts,
        caret: { slot: w.slot, at, finalNo: (d.caret?.finalNo ?? 0) + 1 },
      };
    }
    case "voice_over":
      return d.writing?.session === e.session ? stopWriting(d) : d;
  }
}
