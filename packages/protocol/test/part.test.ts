import { describe, expect, test } from "bun:test";
import {
  ID_CHARS,
  MESSAGE_BYTES,
  PART_CHARS,
  PARTED_BYTES,
  PARTS,
  parseServer,
  splitParts,
  utf8Bytes,
  type Parsed,
} from "../src/index.ts";
import { msg } from "./fixtures.ts";

const reason = (r: Parsed<unknown>) => (r.ok ? "ok" : r.reason);
const part = (index: number, text: string) =>
  JSON.stringify(msg("text.part", { index, text }, { re: "r".repeat(ID_CHARS) }));

describe("text.part", () => {
  test("a part of the text JSON escapes most still fits one message", () => {
    const worst = part(PARTS - 1, "\u0001".repeat(PART_CHARS));
    expect(utf8Bytes(worst)).toBeLessThanOrEqual(MESSAGE_BYTES);
    expect(reason(parseServer(worst))).toBe("ok");
    expect(reason(parseServer(part(0, "a".repeat(PART_CHARS + 1))))).toBe("bad_message");
    expect(reason(parseServer(part(PARTS, "a")))).toBe("bad_message");
    expect(reason(parseServer(part(-1, "a")))).toBe("bad_message");
  });

  test("the longest text sent in parts takes at most PARTS of them", () => {
    const text = "a".repeat(PARTED_BYTES - 2);
    expect(utf8Bytes(JSON.stringify(text))).toBe(PARTED_BYTES);
    expect(splitParts(text).length).toBeLessThanOrEqual(PARTS);
  });
});

describe("splitParts", () => {
  test("the parts join to the text, each within PART_CHARS", () => {
    for (const text of ["", "x", "中".repeat(PART_CHARS * 2 + 5), "a".repeat(PART_CHARS)]) {
      const parts = splitParts(text);
      expect(parts.join("")).toBe(text);
      expect(parts.length).toBe(Math.max(1, Math.ceil(text.length / PART_CHARS)));
      for (const p of parts) expect(p.length).toBeLessThanOrEqual(PART_CHARS);
    }
  });

  test("a surrogate pair is never cut in two", () => {
    const text = `a${"😀".repeat(PART_CHARS)}`;
    const parts = splitParts(text);
    expect(parts.join("")).toBe(text);
    for (const p of parts) {
      expect(p.isWellFormed()).toBe(true);
      expect(p.length).toBeGreaterThanOrEqual(1);
    }
    expect(parts[0]?.length).toBe(PART_CHARS - 1);
  });
});
