import { z } from "zod";
import { MESSAGE_BYTES } from "./limits.ts";

/**
 * A text too long for one message goes in parts: the answer says how many, and that many
 * text.part messages answering the same request follow it, in order. The page uses the text only
 * once every part came. Each part is a message of its own, so each fits MESSAGE_BYTES, which is far
 * below what the relay takes (a Durable Object receives WebSocket messages up to 32 MiB).
 */

/** The longest text sent in parts, as JSON encodes it. */
export const PARTED_BYTES = 32 * 1024 * 1024;
/**
 * One part's text, in UTF-16 units. JSON takes at most 6 bytes for one ("\u0001"), so a part and
 * its envelope fit MESSAGE_BYTES whatever the text holds.
 */
export const PART_CHARS = Math.floor((MESSAGE_BYTES - 4_096) / 6);
/** A part is cut one unit short only to keep a surrogate pair whole. */
export const PARTS = Math.ceil(PARTED_BYTES / (PART_CHARS - 1));

export const partCount = z.number().int().min(1).max(PARTS);

export const textPart = z.strictObject({
  index: z
    .number()
    .int()
    .nonnegative()
    .max(PARTS - 1),
  text: z.string().max(PART_CHARS),
});

export type TextPart = z.infer<typeof textPart>;

/** The text as text.part carries it: at least one part, so an empty text arrives too. */
export function splitParts(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  do {
    let end = Math.min(start + PART_CHARS, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    parts.push(text.slice(start, end));
    start = end;
  } while (start < text.length);
  return parts;
}
