/**
 * The composer's unsent text, one draft per conversation (in memory only), and which voice session
 * writes into which draft. The rules are V1-V8 of the voice-drafts verification
 * (verification/voice-drafts/VoiceDrafts.tla), which this reducer implements:
 *
 * - A session writes only into the draft it began in, and only while that draft is on screen.
 *   Leaving it ends the session's writing at once: the draft keeps the snapshot and the text heard
 *   until then, and nothing of that session touches any draft again.
 * - The new conversation has one slot, NEW_SLOT, which 新對話 always comes back to. When its first
 *   message's ack names the conversation, the slot's draft and the session follow the id.
 * - A conversation the list showed and no longer shows was archived: its draft is dropped once it
 *   is off screen. One not listed yet (a new conversation before its first turn ends) keeps its
 *   draft.
 */

export const NEW_SLOT = "new";

/** Where the page is: `visit` is state.visits, `slot` the conversation or NEW_SLOT. */
export interface Place {
  readonly visit: number;
  readonly slot: string;
}

interface Writing {
  readonly session: string;
  readonly slot: string;
  /** The draft either side of the selection at the press: the text heard goes between. */
  readonly before: string;
  readonly after: string;
}

export interface Caret {
  readonly slot: string;
  readonly at: number;
  /** Tells apart two moves to the same place. */
  readonly seq: number;
}

export interface Drafts {
  readonly place: Place;
  /** The conversations the list shows; undefined until it came once. */
  readonly listed: ReadonlySet<string> | undefined;
  /** Every conversation the list has shown. */
  readonly everListed: ReadonlySet<string>;
  /** Each slot's text; a slot with none is absent. */
  readonly texts: ReadonlyMap<string, string>;
  readonly writing?: Writing;
  /** Where voice.end done leaves the caret, if that draft is on screen by then. */
  readonly caret?: Caret;
}

export type DraftEvent =
  | { readonly kind: "moved"; readonly place: Place }
  | { readonly kind: "listed"; readonly listed: ReadonlySet<string> | undefined }
  | { readonly kind: "typed"; readonly text: string }
  | { readonly kind: "sent" }
  | {
      readonly kind: "voice_start";
      readonly session: string;
      readonly start: number;
      readonly end: number;
    }
  /** The whole text heard so far; done: voice.end's final text. */
  | {
      readonly kind: "voice_text";
      readonly session: string;
      readonly text: string;
      readonly done: boolean;
    }
  | { readonly kind: "voice_over"; readonly session: string };

export const emptyDrafts = (place: Place, listed?: ReadonlySet<string>): Drafts => ({
  place,
  listed,
  everListed: new Set(listed),
  texts: new Map(),
});

/** A slot change in one visit is the new conversation getting its id. */
export function movement(from: Place, to: Place): "stay" | "rename" | "leave" {
  if (from.slot === to.slot) return "stay";
  if (from.visit === to.visit && from.slot === NEW_SLOT) return "rename";
  return "leave";
}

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

const prune = (d: Drafts): Drafts => {
  const { listed, everListed } = d;
  if (listed === undefined) return d;
  const kept = [...d.texts].filter(
    ([slot]) => slot === d.place.slot || listed.has(slot) || !everListed.has(slot),
  );
  return kept.length === d.texts.size ? d : { ...d, texts: new Map(kept) };
};

const rename = (d: Drafts, place: Place): Drafts => {
  const from = d.place.slot;
  const to = place.slot;
  const text = d.texts.get(from);
  const texts = text === undefined ? d.texts : put(put(d.texts, from, ""), to, text);
  const { writing, caret } = d;
  return {
    ...d,
    place,
    texts,
    ...(writing?.slot === from ? { writing: { ...writing, slot: to } } : {}),
    ...(caret?.slot === from ? { caret: { ...caret, slot: to } } : {}),
  };
};

export function reduceDrafts(d: Drafts, e: DraftEvent): Drafts {
  switch (e.kind) {
    case "moved": {
      const how = movement(d.place, e.place);
      if (how === "stay") return d.place.visit === e.place.visit ? d : { ...d, place: e.place };
      if (how === "rename") return rename(d, e.place);
      return prune({ ...stopWriting(d), place: e.place });
    }
    case "listed":
      return prune({
        ...d,
        listed: e.listed,
        everListed: e.listed === undefined ? d.everListed : new Set([...d.everListed, ...e.listed]),
      });
    case "typed":
      return { ...d, texts: put(d.texts, d.place.slot, e.text) };
    case "sent":
      return { ...d, texts: put(d.texts, d.place.slot, "") };
    case "voice_start": {
      const text = d.texts.get(d.place.slot) ?? "";
      return {
        ...d,
        writing: {
          session: e.session,
          slot: d.place.slot,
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
        ...stopWriting(d),
        texts,
        caret: { slot: w.slot, at, seq: (d.caret?.seq ?? 0) + 1 },
      };
    }
    case "voice_over":
      return d.writing?.session === e.session ? stopWriting(d) : d;
  }
}
