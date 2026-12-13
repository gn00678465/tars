import { expect, test } from "vite-plus/test";
import {
  type DraftEvent,
  type Drafts,
  emptyDrafts,
  holdsReachable,
  movement,
  NEW_SLOT,
  reduceDrafts,
} from "./drafts.ts";

const run = (d: Drafts, ...events: DraftEvent[]) => events.reduce(reduceDrafts, d);
const at = (visit: number, slot: string) => ({ visit, slot });
const typed = (text: string): DraftEvent => ({ kind: "typed", text });
const heard = (text: string, done = false, session = "v-1"): DraftEvent => ({
  kind: "voice_text",
  session,
  text,
  done,
});

test("a slot change in the same visit from the new conversation is its rename; anything else leaves", () => {
  expect(movement(at(1, NEW_SLOT), at(1, "c9"))).toBe("rename");
  expect(movement(at(1, NEW_SLOT), at(2, "c9"))).toBe("leave");
  expect(movement(at(1, "c1"), at(1, "c2"))).toBe("leave");
  expect(movement(at(1, "c1"), at(2, "c1"))).toBe("stay");
});

test("the rename takes the draft, the session writing and the caret to the id", () => {
  const d = run(
    emptyDrafts(at(1, NEW_SLOT), new Set(["c1"])),
    typed("前後"),
    { kind: "voice_start", session: "v-1", start: 1, end: 1 },
    heard("中"),
    { kind: "moved", place: at(1, "c9") },
    heard("中間"),
  );
  expect([...d.texts]).toEqual([["c9", "前中間後"]]);
  const done = reduceDrafts(d, heard("中間了", true));
  expect(done.caret).toEqual({ slot: "c9", at: 4, finalNo: 1 });
  expect(done.writing).toBeUndefined();
});

test("leaving stops the writing: the draft keeps what was heard, later text of that session is let go", () => {
  const d = run(
    emptyDrafts(at(1, "c1"), new Set(["c1", "c2"])),
    typed("草稿"),
    { kind: "voice_start", session: "v-1", start: 2, end: 2 },
    heard("語音"),
    { kind: "moved", place: at(2, "c2") },
    heard("語音後來", true),
  );
  expect(d.texts.get("c1")).toBe("草稿語音");
  expect(d.caret).toBeUndefined();
});

test("leaving and list changes keep every draft; only drafts the page can show again hold the pull", () => {
  const d = run(
    emptyDrafts(at(1, "c1"), new Set(["c1", "c2"])),
    typed("甲"),
    { kind: "moved", place: at(2, NEW_SLOT) },
    typed("新"),
    { kind: "moved", place: at(2, "c9") },
    typed("新的"),
    { kind: "moved", place: at(3, "c2") },
    { kind: "listed", listed: new Set(["c2"]) },
  );
  expect([...d.texts]).toEqual([
    ["c1", "甲"],
    ["c9", "新的"],
  ]);
  expect(holdsReachable(d)).toBe(false);
  expect(holdsReachable(reduceDrafts(d, { kind: "listed", listed: new Set(["c1", "c2"]) }))).toBe(
    true,
  );
  expect(holdsReachable(reduceDrafts(d, { kind: "moved", place: at(4, "c9") }))).toBe(true);
  expect(holdsReachable(reduceDrafts(d, { kind: "listed", listed: undefined }))).toBe(true);
});

test("the new slot's draft holds the pull from anywhere", () => {
  const d = run(emptyDrafts(at(1, NEW_SLOT), new Set(["c1"])), typed("新"), {
    kind: "moved",
    place: at(2, "c1"),
  });
  expect(holdsReachable(d)).toBe(true);
});

test("sending empties the draft on screen only", () => {
  const d = run(
    emptyDrafts(at(1, "c1")),
    typed("甲"),
    { kind: "moved", place: at(2, "c2") },
    typed("乙"),
    { kind: "sent" },
  );
  expect([...d.texts]).toEqual([["c1", "甲"]]);
});
