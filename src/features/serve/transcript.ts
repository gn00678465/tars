import { VOICE_TEXT_CHARS, type VoiceMode } from "@tars/protocol";

export interface Transcript {
  readonly confirmed: string;
  readonly interim: string;
}

export const NOTHING_HEARD: Transcript = { confirmed: "", interim: "" };

export type Heard =
  | { readonly kind: "interim"; readonly text: string }
  | { readonly kind: "final"; readonly text: string };

/**
 * As Gemini Live was measured to send them (2026-12-13): an interim is the sentence under way and
 * replaces the last; SMART's inputTranscription is the whole session, rewritten, so it replaces
 * confirmed even when shorter; VERBATIM's is the sentence just said, so it is added.
 */
export function hear(t: Transcript, mode: VoiceMode, h: Heard): Transcript {
  if (h.kind === "interim") return { ...t, interim: h.text };
  if (h.text.trim() === "") return { ...t, interim: "" };
  return {
    confirmed: mode === "SMART" ? h.text.trim() : join(t.confirmed, h.text),
    interim: "",
  };
}

/** `clean` runs on the whole text before the cut, so nothing it removes is left half there. */
export function shown(t: Transcript, clean: (text: string) => string = (text) => text): string {
  return clean(join(t.confirmed, t.interim)).slice(0, VOICE_TEXT_CHARS);
}

const WORD_EDGE = /[\p{Script=Latin}0-9]/u;

function join(a: string, b: string): string {
  const left = a.trimEnd();
  const right = b.trimStart();
  return WORD_EDGE.test(left.at(-1) ?? "") && WORD_EDGE.test(right[0] ?? "")
    ? `${left} ${right}`
    : left + right;
}
