// @vitest-environment jsdom
/**
 * Voice drafts, V1-V8: whose draft the text heard goes into while the page moves between
 * conversations (verification/voice-drafts/VoiceDrafts.tla holds the same rules as invariants).
 *
 * Each law below compares one projection of what the page shows after every step with the
 * independent model (voice-drafts.model.ts). The page is the real Composer, and through it
 * useVoice and voice/drafts.ts, driven by voice-drafts.driver.tsx, which stands in for App, the
 * microphone and the local end. The histories are the owner's actions (type, send, open a
 * conversation, one the list does not show, press the microphone, stop), App's (the new
 * conversation's id, a conversation pushed off the list, the list again, an archive, the
 * connection) and the local end's voice messages, in any order, including a move and a message in
 * one React update.
 *
 * Limits shared by every law: App itself is not driven, so busy and blocked stay off, and the
 * first message's id renames the new conversation only in the visit that sent it (state.ts would
 * also follow it on a later visit to 新對話, which these histories leave out); the list's CONV_LIST
 * cut is played as one conversation pushed out at a time, and one more conversation (c3) exists
 * off the list from the start; the microphone and worklet are fakes that
 * answer at once (fake-audio.ts); the local end's messages are SMART's (each text replaces the
 * last), and they reach only the latest session or the one before; at most 20 steps.
 */

import fc from "fast-check";
import { differs, oracleProperty, pass, type Observation, type Verdict } from "@tanstack/oracles";
import { beforeAll } from "vite-plus/test";
import { drive } from "./voice-drafts.driver.tsx";
import {
  type Action,
  type Expected,
  model,
  type Move,
  type Obs,
  type Srv,
  type StepFacts,
} from "./voice-drafts.model.ts";

beforeAll(async () => {
  // useVoice loads the capture module with import() on the first press.
  await import("../voice/capture.ts");
});

const AUTHORITY =
  "Stage brief 01-voice-stream, attempt 3, invariants V1-V8 (the repository owner through the " +
  "Router, 2026-12-13); ruling_a2r2.md (owner-approved 2026-12-13: leaving ends every write of " +
  "the session); Router ruling #95 (2026-12-13): V4 keeps every draft, and only a draft the page " +
  "can show again (listed, the new slot, on screen) or voice under way holds the pull.";

// --- Histories ---------------------------------------------------------------------------------
// Legal by construction: every action is one the page, App or the local end can take at any time.
// One the page would refuse (a disabled button, typing into a read-only box) is attempted and
// does nothing, in production and in the model alike. The ack renames only after a send from the
// new conversation in the same visit; otherwise it records the conversation for the next list
// (the nearby invalid history, a rename with no message sent, is not generated).

const srv: fc.Arbitrary<Srv> = fc.record({
  k: fc.constant("srv" as const),
  m: fc.constantFrom("ready", "ready", "text", "text", "done", "empty", "failed", "nack"),
  back: fc.constantFrom(0, 0, 0, 1) as fc.Arbitrary<0 | 1>,
});
const pick = fc.nat({ max: 3 });
const move: fc.Arbitrary<Move> = fc.oneof(
  fc.record({ k: fc.constant("open" as const), pick }),
  fc.record({ k: fc.constant("visit" as const), pick }),
  fc.record({ k: fc.constant("archive" as const), pick }),
  fc.record({ k: fc.constant("ack" as const) }),
  fc.record({ k: fc.constant("live" as const), on: fc.boolean() }),
);
const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ k: fc.constant("type" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("erase" as const) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("send" as const) }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant("open" as const), pick }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("ack" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("visit" as const), pick }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("hide" as const), pick }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("refresh" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("archive" as const), pick }) },
  {
    weight: 3,
    arbitrary: fc.record({
      k: fc.constant("press" as const),
      at: fc.constantFrom("start", "mid", "end"),
    }),
  },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("stop" as const) }) },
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
  { weight: 1, arbitrary: fc.record({ k: fc.constant("wait" as const) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("batch" as const), move, msg: srv }) },
);
const MAX_STEPS = 20;
const arbitrary = fc.array(action, { minLength: 1, maxLength: MAX_STEPS });

// Steps the constructed histories start from. Picks: 0 is 新對話, 1 is c1, 2 is c2.
const steps = (...a: Action[]) => a;
const open = (p: number): Action => ({ k: "open", pick: p });
const say = (m: Srv["m"], back: 0 | 1 = 0): Action => ({ k: "srv", m, back });
const listen: Action[] = [
  { k: "press", at: "end" },
  { k: "mic", deny: false },
  say("ready"),
  say("text"),
];
const STATES = [
  "rename-while-voicing",
  "leave-while-voicing",
  "leave-while-stopping",
  "stale-after-leave",
  "batch-move-message",
  "archived-draft",
  "new-draft-left",
  "unreachable-draft",
  "hidden-draft",
  "draft-relisted",
  "send-after-left-voice",
  "done-final",
  "caret-elsewhere",
  "disconnect-while-voicing",
  "failed-end",
  "mic-denied",
] as const;
type State = (typeof STATES)[number];
const constructed: { name: State; core: Action[] }[] = [
  {
    name: "rename-while-voicing",
    core: [
      { k: "type" },
      { k: "send" },
      ...listen,
      { k: "ack" },
      say("text"),
      say("done"),
      { k: "frame" },
    ],
  },
  {
    name: "leave-while-voicing",
    core: [open(1), { k: "type" }, ...listen, open(2), say("text"), open(1)],
  },
  {
    name: "leave-while-stopping",
    core: [open(1), ...listen, { k: "stop" }, open(2), say("done"), open(1)],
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
      { k: "type" },
      ...listen,
      { k: "batch", move: { k: "open", pick: 2 }, msg: say("done") as Srv },
      open(1),
      { k: "frame" },
    ],
  },
  { name: "archived-draft", core: [open(1), { k: "type" }, open(2), { k: "archive", pick: 0 }] },
  { name: "new-draft-left", core: [{ k: "type" }, open(1), open(0)] },
  // The Router's probeC: a reload back to a conversation off the list, a draft there, then away.
  {
    name: "unreachable-draft",
    core: [{ k: "visit", pick: 0 }, { k: "type" }, open(1), open(0), open(1)],
  },
  {
    name: "hidden-draft",
    core: [open(1), { k: "type" }, open(2), { k: "hide", pick: 0 }],
  },
  {
    name: "draft-relisted",
    core: [open(1), { k: "type" }, open(2), { k: "hide", pick: 0 }, { k: "refresh" }, open(1)],
  },
  {
    name: "send-after-left-voice",
    core: [open(1), ...listen, open(2), open(1), { k: "send" }, say("text"), say("done")],
  },
  {
    name: "done-final",
    core: [
      open(1),
      { k: "type" },
      { k: "type" },
      { ...listen[0], at: "mid" } as Action,
      ...listen.slice(1),
      say("done"),
      { k: "frame" },
    ],
  },
  { name: "caret-elsewhere", core: [open(1), ...listen, say("done"), open(2), { k: "frame" }] },
  {
    name: "disconnect-while-voicing",
    core: [open(1), { k: "type" }, ...listen, { k: "live", on: false }, { k: "live", on: true }],
  },
  { name: "failed-end", core: [open(1), ...listen, say("failed")] },
  { name: "mic-denied", core: [open(1), { k: "press", at: "end" }, { k: "mic", deny: true }] },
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
      history: steps(
        ...listen,
        say("done"),
        { k: "frame" },
        { k: "send" },
        { k: "ack" },
        { k: "frame" },
      ),
    },
  ],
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
  owns: ["src/components/Composer.tsx", "src/voice/useVoice.ts", "src/voice/drafts.ts"],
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
  check: lawCheck("V1", (o) => sessionsIn(o.text)),
  calibrations: [
    {
      name: "a session's text shown in the conversation opened after it",
      law: "V1",
      history: { constructed: "leave-while-voicing" },
      corrupt: corruptAt(
        (f, o) => f.action === "open" && o.slot === "c2",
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
      "A message in the same React update as the leave counts as before it. The last SMART " +
      "polish after a leave is lost (the owner's trade-off).",
  },
  ...run,
  check: lawCheck("V2", (o, f) => ({
    frozen: f.left.map((s) => heardOf(o.text, s)),
    ...(f.stale
      ? {
          text: o.text,
          phase: o.phase,
          stops: o.stops,
          tracks: o.tracks,
          contexts: o.contexts,
          focus: o.focus,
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
          slot: o.slot,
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
      "Reach is judged through onDraft and through the box after each open; an archived " +
      "conversation is not opened again in these histories.",
  },
  ...run,
  check: lawCheck("V4", (o, f) => ({
    pull: o.pull,
    ...(f.action === "open" || f.action === "visit" ? { text: o.text } : {}),
  })),
  calibrations: [
    {
      name: "the pull does not wait for the new conversation's draft",
      law: "V4",
      history: { constructed: "new-draft-left" },
      corrupt: corruptAt(
        (f) => f.action === "open",
        (o) => ({ ...o, pull: !o.pull }),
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
    limits: "busy is never set, so a send while a turn runs is not in these histories.",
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
  check: lawCheck("V7", (o) => o.focus),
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
const ends = (plan: Action[], at: number) => {
  const a = plan[at];
  const msg = a?.k === "batch" ? a.msg : a;
  return (
    msg?.k === "srv" || (a?.k === "live" && !a.on) || (a?.k === "batch" && a.move.k === "live")
  );
};
oracleProperty({
  id: "V8 done failed and disconnect",
  law: {
    statement:
      "While the page is on the conversation a session began in: voice.end done leaves the " +
      "snapshot plus the final text; failed is not done (no caret move, the failure said); a " +
      "lost connection keeps the text in the box and sends no voice.stop.",
    authority: AUTHORITY,
    limits: "Judged at each step that is a voice message or a lost connection.",
  },
  ...run,
  check: lawCheck("V8", (o, _, plan, at) =>
    ends(plan, at) ? { text: o.text, phase: o.phase, stops: o.stops, focus: o.focus } : null,
  ),
  calibrations: [
    {
      name: "done keeps only the snapshot",
      law: "V8",
      history: { constructed: "done-final" },
      corrupt: corruptAt(
        (f) => f.reach.includes("done-final"),
        (o) => ({ ...o, text: o.text.replace(/\[\d+\.\d+\]/g, "") }),
      ),
    },
  ],
});
