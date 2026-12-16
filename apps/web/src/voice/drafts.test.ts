import { expect, test } from "vite-plus/test";
import {
  type DraftEvent,
  type Drafts,
  holdsReachable,
  NEW_SLOT,
  noDrafts,
  onScreen,
  reduceDrafts,
  renamed,
  type Screen,
  type Source,
} from "./drafts.ts";

const at = (visit: number, slot: string, shown = true): Screen => ({ visit, slot, shown });
/** An edit with no source yet: the screen it is played on gives it one. */
type Edit = DraftEvent extends infer E
  ? E extends { readonly from: Source }
    ? Omit<E, "from"> & { readonly from?: Source }
    : E
  : never;
const own = (e: Edit, w: Screen) =>
  ("from" in e || e.kind === "voice_text" || e.kind === "voice_over"
    ? e
    : { ...e, from: { slot: w.slot, visit: w.visit } }) as DraftEvent;
const run = (d: Drafts, where: Screen, ...events: Edit[]) =>
  events.reduce((x, e) => onScreen(reduceDrafts(x, where, own(e, where)), where), d);
const typed = (text: string, from?: Source): Edit => ({
  kind: "typed",
  text,
  ...(from === undefined ? {} : { from }),
});
const start = (session = "v-1", from = 0, to = from): Edit => ({
  kind: "voice_start",
  session,
  start: from,
  end: to,
});
const heard = (text: string, done = false, session = "v-1"): DraftEvent => ({
  kind: "voice_text",
  session,
  text,
  done,
});

test("the rename takes the draft, the session writing and the caret to the id", () => {
  const d = renamed(
    run(noDrafts, at(1, NEW_SLOT), typed("前後"), start("v-1", 1), heard("中")),
    "c9",
  );
  const there = run(d, at(1, "c9"), heard("中間"));
  expect([...there.texts]).toEqual([["c9", "前中間後"]]);
  const done = reduceDrafts(there, at(1, "c9"), heard("中間了", true));
  expect(done.caret).toEqual({ slot: "c9", at: 4, finalNo: 1 });
  // The final text is the last write; the session's end (voice_over) takes the writing back.
  expect(run(done, at(1, "c9"), { kind: "voice_over", session: "v-1" }).writing).toBeUndefined();
});

test.each([
  ["another conversation", at(2, "c2")],
  ["the same conversation's draft off the page (scripts, plugins)", at(1, "c1", false)],
])("%s ends the writing: the draft keeps what was heard, nothing later lands", (_, away) => {
  const d = onScreen(
    run(noDrafts, at(1, "c1"), typed("草稿"), start("v-1", 2), heard("語音")),
    away,
  );
  expect(d.writing).toBeUndefined();
  const later = run(d, at(3, "c1"), heard("語音後來", true));
  expect(later.texts.get("c1")).toBe("草稿語音");
  expect(later.caret).toBeUndefined();
});

test("a conversation opened again keeps its session; the new conversation in another visit does not", () => {
  const c1 = run(noDrafts, at(1, "c1"), start());
  expect(onScreen(c1, at(2, "c1")).writing?.session).toBe("v-1");
  const fresh = run(noDrafts, at(1, NEW_SLOT), start());
  expect(onScreen(fresh, at(2, NEW_SLOT)).writing).toBeUndefined();
});

test("moving and list changes keep every draft; only drafts the page can show again hold the pull", () => {
  const d = run(noDrafts, at(1, "c1"), typed("甲"));
  const both = run(d, at(2, "c9"), typed("新的"));
  expect([...both.texts]).toEqual([
    ["c1", "甲"],
    ["c9", "新的"],
  ]);
  expect(holdsReachable(both, "c2", ["c2"])).toBe(false);
  expect(holdsReachable(both, "c2", ["c1", "c2"])).toBe(true);
  expect(holdsReachable(both, "c9", ["c2"])).toBe(true);
  expect(holdsReachable(both, "c2", undefined)).toBe(true);
});

test("the new slot's draft holds the pull from anywhere", () => {
  const d = run(noDrafts, at(1, NEW_SLOT), typed("新"));
  expect(holdsReachable(d, "c1", ["c1"])).toBe(true);
});

test("sending empties the draft on screen only", () => {
  const d = run(run(noDrafts, at(1, "c1"), typed("甲")), at(2, "c2"), typed("乙"), {
    kind: "sent",
  });
  expect([...d.texts]).toEqual([["c1", "甲"]]);
});

test("a message for a session that does not hold the writing changes nothing", () => {
  const d = run(noDrafts, at(1, "c1"), typed("甲"), start("v-2", 1));
  expect(
    run(d, at(1, "c1"), heard("舊的", true, "v-1"), { kind: "voice_over", session: "v-1" }),
  ).toBe(d);
});

test("an edit lands in the draft it names, whatever is on screen when it arrives", () => {
  const d = run(noDrafts, at(1, NEW_SLOT), typed("新草稿"));
  const cleared = run(d, at(2, NEW_SLOT), typed("", { slot: "c1", visit: 1 }));
  expect([...cleared.texts]).toEqual([["new", "新草稿"]]);
});

test("a session pressed for a draft no longer on screen gets no writing", () => {
  const d = reduceDrafts(noDrafts, at(2, "c2"), {
    kind: "voice_start",
    session: "v-1",
    start: 0,
    end: 0,
    from: { slot: "c1", visit: 1 },
  });
  expect(d.writing).toBeUndefined();
});
