// Text clipping and tag escaping that wiki evidence and the wiki page share.
import { cutUtf8, tailUtf8, utf8Bytes } from "./bytes.ts";

/** Head 3/4 and tail 1/4 of a text longer than `limit` bytes. */
export function clipMiddle(text: string, limit: number): string {
  const size = utf8Bytes(text);
  if (size <= limit) return text;
  const head = cutUtf8(text, Math.floor((limit * 3) / 4));
  const tail = tailUtf8(text, Math.floor(limit / 4));
  return `${head}\n…（略去 ${size - utf8Bytes(head) - utf8Bytes(tail)} 位元組）…\n${tail}`;
}

/**
 * Same escape as composeBootBlock: text inside a block must not close it or open a forged one
 * that the model would read as another speaker. `tags` are plain names, never patterns.
 */
export function escTags(tags: readonly string[]): (text: string) => string {
  const re = new RegExp(`<(\\s*\\/?\\s*(?:${tags.join("|")}))`, "gi");
  return (text) => text.replace(re, "&lt;$1");
}
