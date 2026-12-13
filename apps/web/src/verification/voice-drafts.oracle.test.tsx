// @vitest-environment jsdom
/**
 * Voice drafts, V1-V8: whose draft the text heard goes into while the page moves between
 * conversations (verification/voice-drafts/VoiceDrafts.tla holds the same rules as invariants).
 *
 * Each law below compares one projection of what the page shows after every step with the
 * independent model (voice-drafts.model.ts). The page is the real App, and through it state.ts,
 * voice/drafts.ts, Composer and useVoice, driven by voice-drafts.driver.tsx, which plays the owner,
 * the browser and the local end. The histories are the owner's actions (type, erase, send by the
 * button or by Enter under an IME, open a conversation or 新對話, the scripts page and back, a
 * reload, the microphone, stop with the worklet's last part on time or held), the local end's
 * (the reply to a message: ack, turn started or nack; the list cut, refreshed or an archive; going
 * offline; voice messages with any nack reason) and the browser's (the microphone prompt, a frame,
 * the flush and end waits), in any order, including several in one React update.
 *
 * Limits shared by every law: the page is the desktop layout, where the way back from the
 * scripts page is the sidebar (the plugin pages unmount the composer the same way and are not
 * played); a batch holds the local end's messages and at most one click, since React renders
 * between two clicks; a reply only names the conversation (the page decides what it means); the
 * list cut is played as one conversation pushed out at a time; a started turn is not
 * ended, so it holds sends until the page moves; the microphone and worklet are fakes
 * (fake-audio.ts); the local end's messages are SMART's (each text replaces the last), and they
 * reach only the latest session or the one before, and only over the page load's own connection;
 * at most 24 steps.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, type Observation, type Verdict } from "@tanstack/oracles";
import { beforeAll } from "vite-plus/test";
import { drive } from "./voice-drafts.driver.tsx";
import {
  type Action,
  type Batched,
  type Expected,
  model,
  type Obs,
  type Srv,
  type StepFacts,
} from "./voice-drafts.model.ts";

beforeAll(async () => {
  // useVoice loads the capture module with import() on the first press; App the scripts page.
  await import("../voice/capture.ts");
  await import("../components/scripts/ScriptsPage.tsx");
});

const AUTHORITY =
  "Stage brief 01-voice-stream, attempt 3, invariants V1-V8 (the repository owner through the " +
  "Router, 2026-12-13); ruling_a2r2.md (owner-approved 2026-12-13: leaving ends every write of " +
  "the session); Router ruling #95 (2026-12-13): V4 keeps every draft, and only a draft the page " +
  "can show again (listed, the new slot, on screen) or voice under way holds the pull; Router " +
  "ruling #100 (2026-12-13): App owns the drafts, a page that unmounts the composer keeps them, a " +
  "reply renames only the visit it was sent from, and events count in the order they came.";

// --- Histories ---------------------------------------------------------------------------------
// Legal by construction: every action is one the owner, the browser or the local end can take at
// any time. One the page would refuse (a disabled button, typing into a read-only box) is
// attempted and does nothing, in production and in the model alike.

const srv: fc.Arbitrary<Srv> = fc.record({
  k: fc.constant("srv" as const),
  m: fc.constantFrom("ready", "ready", "text", "text", "done", "empty", "failed", "nack"),
  back: fc.constantFrom(0, 0, 0, 1) as fc.Arbitrary<0 | 1>,
  reason: fc.nat({ max: 3 }),
});
const pick = fc.nat({ max: 4 });
const reply = fc.record({
  k: fc.constant("reply" as const),
  how: fc.constantFrom("ack", "ack", "started", "nack"),
  reason: fc.nat({ max: 3 }),
});
const batched: fc.Arbitrary<Batched> = fc.oneof(
  fc.record({ k: fc.constant("open" as const), pick }),
  fc.record({ k: fc.constant("archive" as const), pick }),
  fc.record({ k: fc.constant("hide" as const), pick }),
  reply,
  fc.record({ k: fc.constant("away" as const) }),
  fc.record({ k: fc.constant("live" as const), on: fc.boolean() }),
  srv,
);
const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ k: fc.constant("type" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("erase" as const) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("send" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("enter" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("ime" as const), on: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant("open" as const), pick }) },
  { weight: 3, arbitrary: reply },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("hide" as const), pick }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("refresh" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("archive" as const), pick }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("away" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("back" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("reload" as const) }) },
  {
    weight: 3,
    arbitrary: fc.record({
      k: fc.constant("press" as const),
      at: fc.constantFrom("start", "mid", "end"),
    }),
  },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("stop" as const), held: fc.boolean() }) },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant("mic" as const),
      deny: fc.constantFrom(false, false, true),
    }),
  },
  { weight: 5, arbitrary: srv },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("live" as const), on: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("frame" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("tick" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("wait" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant("batch" as const),
      acts: fc
        .array(batched, { minLength: 2, maxLength: 3 })
        .filter((acts) => acts.filter((x) => x.k === "open" || x.k === "away").length <= 1),
    }),
  },
);
const MAX_STEPS = 24;
const arbitrary = fc.array(action, { minLength: 1, maxLength: MAX_STEPS });

// Steps the constructed histories start from. Picks: 0 is 新對話, 1 甲 (c1), 2 乙, 3 丙.
const steps = (...a: Action[]) => a;
const open = (p: number): Batched => ({ k: "open", pick: p });
const say = (m: Srv["m"], back: 0 | 1 = 0): Srv => ({ k: "srv", m, back, reason: 0 });
const T: Action = { k: "type" };
const send: Action = { k: "send" };
const ack: Action = { k: "reply", how: "ack", reason: 0 };
const listen: Action[] = [
  { k: "press", at: "end" },
  { k: "mic", deny: false },
  say("ready"),
  say("text"),
];
const STATES = [
  "rename-while-voicing",
  "rename-while-stopping",
  "leave-while-voicing",
  "leave-while-stopping",
  "stale-after-leave",
  "batch-move-message",
  "message-after-leave-in-update",
  "batch-move-offline-message",
  "archived-draft",
  "new-draft-left",
  "unreachable-draft",
  "hidden-draft",
  "draft-relisted",
  "reload-unlisted",
  "away-with-drafts",
  "away-while-voicing",
  "reply-elsewhere-new-draft",
  "reply-elsewhere-while-voicing",
  "send-after-left-voice",
  "done-final",
  "caret-elsewhere",
  "disconnect-while-voicing",
  "failed-end",
  "mic-denied",
  "voice-nack",
  "ime-composing",
  "ime-enter",
] as const;
type State = (typeof STATES)[number];
const constructed: { name: State; core: Action[] }[] = [
  {
    name: "rename-while-voicing",
    core: [T, send, ...listen, ack, say("text"), say("done"), { k: "frame" }],
  },
  {
    name: "rename-while-stopping",
    core: [T, send, ...listen, { k: "stop", held: false }, ack, say("done"), { k: "frame" }],
  },
  { name: "leave-while-voicing", core: [open(1), T, ...listen, open(2), say("text"), open(1)] },
  {
    name: "leave-while-stopping",
    core: [
      open(1),
      ...listen,
      { k: "stop", held: true },
      open(2),
      { k: "tick" },
      say("done"),
      open(1),
    ],
  },
  {
    name: "stale-after-leave",
    core: [
      open(1),
      ...listen,
      open(2),
      ...listen,
      say("text", 1),
      say("done", 1),
      say("nack", 1),
      say("text"),
    ],
  },
  {
    name: "batch-move-message",
    core: [
      open(1),
      T,
      ...listen,
      { k: "batch", acts: [open(2), say("text")] },
      open(1),
      { k: "frame" },
    ],
  },
  {
    name: "message-after-leave-in-update",
    core: [
      open(1),
      T,
      ...listen,
      { k: "batch", acts: [open(2), say("done")] },
      open(1),
      { k: "frame" },
    ],
  },
  {
    name: "batch-move-offline-message",
    core: [
      open(1),
      ...listen,
      { k: "batch", acts: [open(2), { k: "live", on: false }, say("done")] },
    ],
  },
  { name: "archived-draft", core: [open(1), T, open(2), { k: "archive", pick: 0 }] },
  { name: "new-draft-left", core: [T, open(1), open(0)] },
  {
    name: "unreachable-draft",
    core: [open(3), { k: "hide", pick: 2 }, T, open(1), open(0), open(1)],
  },
  { name: "hidden-draft", core: [open(1), T, open(2), { k: "hide", pick: 0 }] },
  {
    name: "draft-relisted",
    core: [open(1), T, open(2), { k: "hide", pick: 0 }, { k: "refresh" }, open(1)],
  },
  { name: "reload-unlisted", core: [open(3), { k: "hide", pick: 2 }, { k: "reload" }, T, open(1)] },
  { name: "away-with-drafts", core: [T, open(1), T, { k: "away" }, open(0), open(1)] },
  { name: "away-while-voicing", core: [open(1), T, ...listen, { k: "away" }, { k: "back" }] },
  {
    name: "reply-elsewhere-new-draft",
    core: [open(1), T, send, T, open(0), T, ack, open(1), open(0)],
  },
  {
    name: "reply-elsewhere-while-voicing",
    core: [T, send, open(1), open(0), ...listen, ack, say("text"), open(0)],
  },
  {
    name: "send-after-left-voice",
    core: [open(1), ...listen, open(2), open(1), send, say("text"), say("done")],
  },
  {
    name: "done-final",
    core: [
      open(1),
      T,
      T,
      { k: "press", at: "mid" },
      ...listen.slice(1),
      say("done"),
      { k: "frame" },
    ],
  },
  { name: "caret-elsewhere", core: [open(1), ...listen, say("done"), open(2), { k: "frame" }] },
  {
    name: "disconnect-while-voicing",
    core: [open(1), T, ...listen, { k: "live", on: false }, { k: "live", on: true }],
  },
  { name: "failed-end", core: [open(1), ...listen, say("failed")] },
  { name: "mic-denied", core: [open(1), { k: "press", at: "end" }, { k: "mic", deny: true }] },
  { name: "voice-nack", core: [open(1), { k: "press", at: "end" }, { ...say("nack"), reason: 2 }] },
  {
    name: "ime-composing",
    core: [open(1), { k: "ime", on: true }, T, open(2), { k: "ime", on: false }, open(1)],
  },
  {
    name: "ime-enter",
    core: [
      open(1),
      T,
      { k: "ime", on: true },
      { k: "enter" },
      { k: "ime", on: false },
      { k: "enter" },
    ],
  },
];

const histories = {
  arbitrary,
  runs: 150,
  fixedSeeds: [20261213, 7],
  bases: 2,
  // Regressions: each one a review's repro or a counterexample found here, judged as any history.
  fixed: [
    {
      name: "the final text's caret, already used, moves again when the conversation gets its id",
      history: steps(...listen, say("done"), { k: "frame" }, T, send, ack, { k: "frame" }),
    },
    ...(["ack", "started", "nack"] as const).map((how) => ({
      name: `review r7 ①: the ${how} of 甲's message after 新對話 was opened`,
      history: steps(
        open(1),
        T,
        send,
        T,
        open(0),
        T,
        { k: "reply", how, reason: 0 },
        open(1),
        open(0),
      ),
    })),
    {
      name: "review r7 ②: the scripts page and back keeps the new conversation's and 甲's drafts",
      history: steps(T, open(1), T, { k: "away" }, open(0), open(1)),
    },
    ...(["ack", "started"] as const).map((how) => ({
      name: `review r7 ①: the ${how} of a new conversation's message from an earlier visit, voice in this one`,
      history: steps(
        T,
        send,
        open(1),
        open(0),
        ...listen,
        { k: "reply", how, reason: 0 },
        say("text"),
        open(0),
      ),
    })),
    ...(["text", "done"] as const).map((m) => ({
      name: `review r7 ③: 乙 opened and a voice ${m} in one update`,
      history: steps(open(1), ...listen, { k: "batch", acts: [open(2), say(m)] }, open(1)),
    })),
    {
      name: "review r7 ④: stopped, then the id, then the final text",
      history: steps(T, send, ...listen, { k: "stop", held: false }, ack, say("done"), {
        k: "frame",
      }),
    },
  ] as { name: string; history: Action[] }[],
  states: STATES,
  constructed: constructed.map(({ name, core }) => ({
    name,
    enters: [name],
    build: (generated: Action[]) => [...core, ...generated.slice(0, MAX_STEPS - core.length)],
  })),
};

// --- The check ---------------------------------------------------------------------------------
// Each law projects the page's observation and the model's at every step and compares them; the
// first step that differs is the violation.

type Projection = (o: Obs, f: StepFacts, plan: Action[], at: number) => unknown;

const sessionsIn = (text: string) =>
  [...new Set([...text.matchAll(/\[(\d+)\.\d+\]/g)].map((m) => Number(m[1])))].sort(
    (a, b) => a - b,
  );
const heardOf = (text: string, session: number) =>
  [...text.matchAll(/\[(\d+)\.(\d+)\]/g)].filter((m) => Number(m[1]) === session).map((m) => m[0]);

/** Where the caret went, or only that the box took the focus when the page gave it no caret. */
const focusOf = (o: Obs, f: StepFacts) => (f.boxFocus ? o.focus !== null : o.focus);

function lawCheck(law: string, project: Projection) {
  return (plan: Action[], observations: readonly Observation[], expected: Expected): Verdict => {
    const pages = observations.filter((o) => o.checkpoint === "page").map((o) => o.value as Obs);
    const steps = differs("page", law, pages.length, expected.obs.length, "steps observed");
    if (steps !== undefined) return steps;
    for (const [i, want] of expected.obs.entries()) {
      const facts = expected.facts[i] as StepFacts;
      const got = pages[i] as Obs;
      const v = differs(
        "page",
        law,
        project(got, facts, plan, i),
        project(want, facts, plan, i),
        `step ${i} (${facts.action})`,
      );
      if (v !== undefined) return v;
    }
    return pass;
  };
}

const run = {
  histories,
  model: (plan: Action[]) => model(plan),
  driver: drive,
  reached: (_: Action[], __: readonly Observation[], e: Expected) =>
    e.facts.flatMap((f) => f.reach),
  timeout: 300_000,
  owns: [
    "src/App.tsx",
    "src/state.ts",
    "src/components/Composer.tsx",
    "src/voice/useVoice.ts",
    "src/voice/drafts.ts",
  ],
} as const;

/** Rewrites the page seen at the first step that `at` picks; undefined when none. */
const corruptAt =
  (at: (f: StepFacts, o: Obs) => boolean, change: (o: Obs) => Obs) =>
  (trace: readonly Observation[], plan: Action[]) => {
    const { facts } = model(plan);
    const i = trace.findIndex((t, n) => facts[n] !== undefined && at(facts[n], t.value as Obs));
    if (i < 0) return undefined;
    return trace.map((t, n) => (n === i ? { ...t, value: change(t.value as Obs) } : t));
  };

// --- V1 ----------------------------------------------------------------------------------------
// The model puts a session's text only into its owner's draft, and the owner follows the rename;
// so the sessions whose text the box shows are the ones that began in the conversation on screen.
oracleProperty({
  id: "V1 origin only",
  law: {
    statement:
      "Text heard by a voice session goes only into the draft of the conversation it began in; " +
      "that conversation keeps its identity when the new conversation gets its id.",
    authority: AUTHORITY,
    limits: "Compares which sessions' text the box shows at each step, not the text itself.",
  },
  ...run,
  check: lawCheck("V1", (o) => sessionsIn(o.text ?? "")),
  calibrations: [
    {
      name: "a session's text shown in the conversation opened after it",
      law: "V1",
      history: { constructed: "leave-while-voicing" },
      corrupt: corruptAt(
        (f, o) => f.action === "open" && o.where === "乙",
        (o) => ({ ...o, text: `${o.text}[1.99]` }),
      ),
    },
  ],
});

// --- V2 ----------------------------------------------------------------------------------------
// The model freezes a session's text at the leave and ignores every later message for it; so the
// box shows exactly the frozen text of each left session, and a message for an old session
// changes nothing on the page.
oracleProperty({
  id: "V2 frozen after leave",
  law: {
    statement:
      "When the page leaves the conversation a session began in, its draft becomes the snapshot " +
      "plus the text heard until then; no later message of that session changes any draft, the " +
      "caret, or another session.",
    authority: AUTHORITY,
    limits:
      "A message in the same React update as the leave counts in the order it came. The last " +
      "SMART polish after a leave is lost (the owner's trade-off).",
  },
  ...run,
  check: lawCheck("V2", (o, f) => ({
    frozen: f.left.map((s) => heardOf(o.text ?? "", s)),
    ...(f.stale
      ? {
          text: o.text,
          phase: o.phase,
          stops: o.stops,
          tracks: o.tracks,
          contexts: o.contexts,
          focus: focusOf(o, f),
        }
      : {}),
  })),
  calibrations: [
    {
      name: "a message for the left session ends the session under way",
      law: "V2",
      history: { constructed: "stale-after-leave" },
      corrupt: corruptAt(
        (f) => f.stale,
        (o) => ({ ...o, phase: "failed" }),
      ),
    },
  ],
});

// --- V3 ----------------------------------------------------------------------------------------
oracleProperty({
  id: "V3 rename keeps voice",
  law: {
    statement:
      "While the page stays on the conversation a session began in, including when the new " +
      "conversation gets its id, the session goes on: no voice.stop, the microphone kept.",
    authority: AUTHORITY,
    limits: "Judged at the rename step, and through V1 on the text heard after it.",
  },
  ...run,
  check: lawCheck("V3", (o, f) =>
    f.renamed
      ? {
          where: o.where,
          text: o.text,
          phase: o.phase,
          stops: o.stops,
          tracks: o.tracks,
          contexts: o.contexts,
        }
      : null,
  ),
  calibrations: [
    {
      name: "the rename stops the session",
      law: "V3",
      history: { constructed: "rename-while-voicing" },
      corrupt: corruptAt(
        (f) => f.renamed,
        (o) => ({ ...o, phase: "note", stops: o.stops.map(() => 1) }),
      ),
    },
  ],
});

// --- V4 ----------------------------------------------------------------------------------------
// The model keeps every draft; the pull waits while a draft the page can show again (on screen,
// listed, the new slot) holds text or voice runs, and a draft is there when its conversation is
// opened again, from the list or not.
oracleProperty({
  id: "V4 no orphan draft",
  law: {
    statement:
      "Leaving a conversation, a list change or an archive never empties a draft: only sending " +
      "and the owner's own erasing do, and a conversation opened again shows its draft. A pull " +
      "from the top waits exactly while a draft the page can show again (listed, the new slot, " +
      "on screen) holds text or voice is under way.",
    authority: AUTHORITY,
    limits:
      "Reach is judged through the pull and through the box after each move; an archived " +
      "conversation is not opened again in these histories.",
  },
  ...run,
  check: lawCheck("V4", (o, f) => ({
    pull: o.pull,
    ...(["open", "back", "reload", "archive", "away"].includes(f.action) ? { text: o.text } : {}),
  })),
  calibrations: [
    {
      name: "the pull does not wait for the new conversation's draft",
      law: "V4",
      history: { constructed: "new-draft-left" },
      corrupt: corruptAt(
        (f) => f.action === "open",
        (o) => ({ ...o, pull: o.pull === null ? null : !o.pull }),
      ),
    },
    {
      name: "a draft off the list holds the pull",
      law: "V4",
      history: { constructed: "unreachable-draft" },
      corrupt: corruptAt(
        (f) => f.reach.includes("unreachable-draft"),
        (o) => ({ ...o, pull: true }),
      ),
    },
    {
      name: "the draft is gone when its conversation is back in the list",
      law: "V4",
      history: { constructed: "draft-relisted" },
      corrupt: corruptAt(
        (f, o) => f.action === "open" && o.text !== "",
        (o) => ({ ...o, text: "" }),
      ),
    },
  ],
});

// --- V5 ----------------------------------------------------------------------------------------
oracleProperty({
  id: "V5 stop once and release",
  law: {
    statement:
      "Each session sends voice.stop at most once, and when it ends or is abandoned its " +
      "microphone track and AudioContext are released.",
    authority: AUTHORITY,
    limits: "Release is read from the fake microphone's tracks and the fake contexts' state.",
  },
  ...run,
  check: lawCheck("V5", (o) => ({ stops: o.stops, tracks: o.tracks, contexts: o.contexts })),
  calibrations: [
    {
      name: "a second voice.stop",
      law: "V5",
      history: { constructed: "leave-while-stopping" },
      corrupt: corruptAt(
        (f, o) => f.action === "open" && o.stops.length > 0,
        (o) => ({ ...o, stops: o.stops.map((n) => n + 1) }),
      ),
    },
  ],
});

// --- V6 ----------------------------------------------------------------------------------------
oracleProperty({
  id: "V6 never sent by itself",
  law: {
    statement:
      "Nothing is sent but by the send button. Sending empties that conversation's draft, and no " +
      "later event brings the text back.",
    authority: AUTHORITY,
    limits: "A started turn holds sends until the page moves, as runBusy says.",
  },
  ...run,
  check: lawCheck("V6", (o, f) => ({ sent: o.sent, ...(f.sentHere ? { text: o.text } : {}) })),
  calibrations: [
    {
      name: "the sent draft comes back",
      law: "V6",
      history: { constructed: "send-after-left-voice" },
      corrupt: corruptAt(
        (f) => f.sentHere,
        (o) => ({ ...o, text: "[1.0]" }),
      ),
    },
  ],
});

// --- V7 ----------------------------------------------------------------------------------------
oracleProperty({
  id: "V7 caret on screen only",
  law: {
    statement:
      "The caret moves, and the box takes the focus, only for the conversation on screen when the " +
      "frame comes.",
    authority: AUTHORITY,
    limits: "Focus is read after every step and then let go, so each step's own focus is judged.",
  },
  ...run,
  check: lawCheck("V7", (o, f) => focusOf(o, f)),
  calibrations: [
    {
      name: "the caret moves in the conversation opened after the final text",
      law: "V7",
      history: { constructed: "caret-elsewhere" },
      corrupt: corruptAt(
        (f) => f.action === "frame",
        (o) => ({ ...o, focus: 0 }),
      ),
    },
  ],
});

// --- V8 ----------------------------------------------------------------------------------------
oracleProperty({
  id: "V8 done failed and disconnect",
  law: {
    statement:
      "While the page is on the conversation a session began in: voice.end done leaves the " +
      "snapshot plus the final text; failed is not done (no caret move, the failure said); a " +
      "lost connection keeps the text in the box and sends no voice.stop.",
    authority: AUTHORITY,
    limits:
      "Judged at each step where a voice message or a lost connection reaches the session " +
      "writing on screen. A lost connection and a leave in one React update end the session as " +
      "a leave: the composer's effect sees both at once.",
  },
  ...run,
  check: lawCheck("V8", (o, f) =>
    f.ends ? { text: o.text, phase: o.phase, stops: o.stops, focus: focusOf(o, f) } : null,
  ),
  calibrations: [
    {
      name: "done keeps only the snapshot",
      law: "V8",
      history: { constructed: "done-final" },
      corrupt: corruptAt(
        (f) => f.reach.includes("done-final"),
        (o) => ({ ...o, text: (o.text ?? "").replace(/\[\d+\.\d+\]/g, "") }),
      ),
    },
  ],
});
