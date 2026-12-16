// Invariant 1's comparison of two requests of one conversation (M3): the later one's tools and
// system equal the earlier one's, and its messages start with the earlier one's.
import { expect } from "bun:test";

type Body = Record<string, unknown>;

/** A body without any cache_control key. */
export const unmarked = <T>(v: T): T =>
  JSON.parse(JSON.stringify(v), (k, x: unknown) => (k === "cache_control" ? undefined : x)) as T;

/** Messages without a trailing effort marker (role system, empty content). */
function withoutMarker(messages: unknown[]): unknown[] {
  const last = messages.at(-1) as { role?: string; content?: unknown } | undefined;
  return last?.role === "system" && Array.isArray(last.content) && last.content.length === 0
    ? messages.slice(0, -1)
    : messages;
}

/** Asserts that `next` keeps `prev` as its prefix. */
export function expectPrefix(prev: Body, next: Body): void {
  const a = unmarked(prev);
  const b = unmarked(next);
  expect(JSON.stringify(b.tools)).toBe(JSON.stringify(a.tools));
  expect(JSON.stringify(b.system)).toBe(JSON.stringify(a.system));
  const before = withoutMarker(a.messages as unknown[]);
  const after = b.messages as unknown[];
  expect(after.length).toBeGreaterThanOrEqual(before.length);
  expect(JSON.stringify(after.slice(0, before.length))).toBe(JSON.stringify(before));
}

/** Every request of `bodies` keeps the one before as its prefix. */
export function expectPrefixes(bodies: readonly Body[]): void {
  for (let i = 1; i < bodies.length; i++) expectPrefix(bodies[i - 1] as Body, bodies[i] as Body);
}

/** The number of cache_control marks anywhere in `v`. */
export const marks = (v: unknown) => (JSON.stringify(v).match(/"cache_control"/g) ?? []).length;
