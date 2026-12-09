import type { TextPart } from "@tars/protocol";

/** A text the local end sends in parts (protocol part.ts), as far as it came. */
export interface Receiving {
  readonly parts: number;
  readonly texts: readonly string[];
}

export type PartTaken =
  | { readonly kind: "more"; readonly receiving: Receiving }
  | { readonly kind: "done"; readonly text: string }
  /** Out of order, again, or past the count: what came cannot be trusted, so it is read again. */
  | { readonly kind: "broken" };

export const receiving = (parts: number): Receiving => ({ parts, texts: [] });

export function takePart(r: Receiving, p: TextPart): PartTaken {
  if (p.index !== r.texts.length || p.index >= r.parts) return { kind: "broken" };
  const texts = [...r.texts, p.text];
  return texts.length === r.parts
    ? { kind: "done", text: texts.join("") }
    : { kind: "more", receiving: { parts: r.parts, texts } };
}
