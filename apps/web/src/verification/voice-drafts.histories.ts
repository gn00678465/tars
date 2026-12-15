/**
 * The histories the voice-drafts oracles play (voice-drafts.oracle.test.tsx): the arbitraries,
 * the states every random run must reach, the constructed cores that enter them, and the fixed
 * histories of earlier faults.
 */
import fc from "fast-check";
import { type Action, type Batched, CLICKS, type Srv } from "./voice-drafts.model.ts";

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
  how: fc.constantFrom("ack", "ack", "plain", "started", "nack"),
  reason: fc.nat({ max: 3 }),
});
const batched: fc.Arbitrary<Batched> = fc.oneof(
  fc.record({ k: fc.constant("open" as const), pick }),
  fc.record({ k: fc.constant("archive" as const), pick }),
  fc.record({ k: fc.constant("hide" as const), pick }),
  reply,
  fc.record({ k: fc.constant("completed" as const) }),
  fc.record({ k: fc.constant("idle" as const) }),
  fc.record({ k: fc.constant("away" as const) }),
  fc.record({ k: fc.constant("back" as const) }),
  fc.record({ k: fc.constant("press" as const), at: fc.constantFrom("start", "mid", "end") }),
  fc.record({ k: fc.constant("stop" as const), held: fc.boolean() }),
  fc.record({ k: fc.constant("live" as const), on: fc.boolean() }),
  srv,
  srv,
);
const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ k: fc.constant("type" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("erase" as const) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("send" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("slash" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("enter" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("ime" as const), on: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant("open" as const), pick }) },
  { weight: 3, arbitrary: reply },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("completed" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("idle" as const) }) },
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
        .filter((acts) => acts.filter((x) => CLICKS.includes(x.k)).length <= 1),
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
const answer = (how: "plain" | "started" | "nack"): Action => ({ k: "reply", how, reason: 0 });
const off: Batched = { k: "live", on: false };
const on: Batched = { k: "live", on: true };
const press: Batched = { k: "press", at: "end" };
const stop: Batched = { k: "stop", held: false };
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
  "batch-move-offline-message",
  "message-after-offline",
  "click-and-message-in-update",
  "stop-and-final-in-update",
  "offline-online-in-update",
  "offline-then-away-in-update",
  "away-then-offline-in-update",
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
  "slash-new-over-draft",
  "started-elsewhere",
  "completed-elsewhere",
  "idle-ends-turn",
  "send-after-turn-elsewhere",
  "refused-elsewhere",
  "done-final",
  "caret-elsewhere",
  "disconnect-while-voicing",
  "failed-end",
  "mic-denied",
  "mic-denied-while-stopping",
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
    name: "batch-move-offline-message",
    core: [open(1), ...listen, { k: "batch", acts: [open(2), off, say("done")] }],
  },
  { name: "message-after-offline", core: [open(1), T, ...listen, off, say("done"), open(1)] },
  {
    name: "click-and-message-in-update",
    core: [T, { k: "batch", acts: [press, say("ready")] }, { k: "mic", deny: false }, say("text")],
  },
  {
    name: "stop-and-final-in-update",
    core: [...listen, { k: "batch", acts: [stop, say("done")] }, { k: "frame" }],
  },
  { name: "offline-online-in-update", core: [...listen, { k: "batch", acts: [off, on] }] },
  {
    name: "offline-then-away-in-update",
    core: [...listen, { k: "batch", acts: [off, { k: "away" }] }],
  },
  {
    name: "away-then-offline-in-update",
    core: [...listen, { k: "batch", acts: [{ k: "away" }, off] }],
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
  { name: "slash-new-over-draft", core: [T, open(1), { k: "slash" }, open(1), open(0)] },
  {
    name: "started-elsewhere",
    core: [open(1), T, send, answer("plain"), open(0), T, answer("started"), send],
  },
  {
    name: "completed-elsewhere",
    core: [
      open(1),
      T,
      send,
      answer("plain"),
      open(0),
      T,
      answer("started"),
      { k: "completed" },
      { k: "idle" },
      send,
    ],
  },
  { name: "idle-ends-turn", core: [open(1), T, send, answer("started"), T, { k: "idle" }, send] },
  {
    name: "send-after-turn-elsewhere",
    core: [open(1), T, send, answer("started"), open(0), T, send],
  },
  { name: "refused-elsewhere", core: [open(1), T, send, open(0), answer("nack"), T, send] },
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
  {
    name: "mic-denied-while-stopping",
    core: [{ k: "press", at: "end" }, { k: "stop", held: false }, { k: "mic", deny: true }, press],
  },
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

export const histories = {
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
    {
      name: "review r8: /new sent from 甲 clears 甲's line, the new conversation keeps its draft",
      history: steps(T, open(1), { k: "slash" }, open(0), open(1)),
    },
    {
      name: "review r8: 甲's turn started and completed after 新對話 was opened, then a send there",
      history: steps(
        open(1),
        T,
        send,
        answer("plain"),
        open(0),
        T,
        answer("started"),
        { k: "completed" },
        { k: "idle" },
        send,
      ),
    },
    ...(
      [
        ["back", [off, on]],
        ["late", [off, say("done")]],
        ["only", [off]],
        ["then the scripts page", [off, { k: "away" }]],
        ["after the scripts page", [{ k: "away" }, off]],
      ] as const
    ).map(([name, acts]) => ({
      name: `review r8: offline (${name}) in one update with voice under way`,
      history: steps(T, ...listen, acts.length === 1 ? acts[0] : { k: "batch", acts: [...acts] }, {
        k: "tick",
      }),
    })),
    {
      name: "review r8: the microphone refused after 停止, then pressed again",
      history: steps(
        { k: "press", at: "end" },
        { k: "stop", held: false },
        { k: "mic", deny: true },
        press,
      ),
    },
    {
      name: "review r8: back on a conversation off the list after a reload, its draft, then 甲",
      history: steps(open(3), { k: "hide", pick: 2 }, { k: "reload" }, T, open(1)),
    },
    {
      name: "review r8: 乙 opened, offline and a final text in one update",
      history: steps(open(1), ...listen, { k: "batch", acts: [open(2), off, say("done")] }),
    },
    {
      name: "review r7 ③ again: 乙 opened and the final text in one update, back on 甲",
      history: steps(open(1), T, ...listen, { k: "batch", acts: [open(2), say("done")] }, open(1), {
        k: "frame",
      }),
    },
    {
      name: "a refusal and 按麥克風 in one update: the button pressed is the 停止 rendered before it",
      history: [
        { k: "press", at: "start" },
        {
          k: "batch",
          acts: [
            { k: "srv", m: "nack", back: 0, reason: 0 },
            { k: "press", at: "start" },
          ],
        },
        { k: "frame" },
      ],
    },
    {
      name: "nothing heard, the list cut and 按麥克風 in one update",
      history: [
        { k: "press", at: "start" },
        {
          k: "batch",
          acts: [
            { k: "srv", m: "empty", back: 0, reason: 0 },
            { k: "hide", pick: 0 },
            { k: "press", at: "start" },
          ],
        },
        { k: "tick" },
      ],
    },
    {
      name: "甲 archived while on screen and 乙 opened in one update: the focus goes to 乙's thread",
      history: [
        { k: "open", pick: 1 },
        {
          k: "batch",
          acts: [
            { k: "archive", pick: 0 },
            { k: "open", pick: 1 },
          ],
        },
        { k: "reply", how: "ack", reason: 0 },
      ],
    },
  ] as { name: string; history: Action[] }[],
  states: STATES,
  constructed: constructed.map(({ name, core }) => ({
    name,
    enters: [name],
    build: (generated: Action[]) => [...core, ...generated.slice(0, MAX_STEPS - core.length)],
  })),
};
