// @vitest-environment jsdom
/**
 * Voice drafts, V1-V8: whose draft the text heard goes into while the page moves between
 * conversations (verification/voice-drafts/VoiceDrafts.tla holds the same rules as invariants).
 *
 * Each law below compares one projection of what the page shows after every step with the
 * independent model (voice-drafts.model.ts). The page is the real App, and through it state.ts,
 * voice/drafts.ts, Composer and useVoice, driven by voice-drafts.driver.tsx, which plays the owner,
 * the browser and the local end. The histories are the owner's actions (type, erase, send by the
 * button or by Enter under an IME, /new, open a conversation or 新對話, the scripts page and
 * back, a reload, the microphone, stop with the worklet's last part on time or held), the local
 * end's (the reply to a message: ack, plain ack, turn started or nack; the turn completed; a
 * status with no turn running; the list cut, refreshed or an archive; going offline and back;
 * voice messages with any nack reason, also after the page let the session go) and the browser's
 * (the microphone prompt, a frame, the flush and end waits), in any order, including several in
 * one React update.
 *
 * Coverage counts only what reached App: the driver reports which events of each step it
 * delivered, and a state the model marks counts only when every event the mark names was.
 *
 * Limits shared by every law: the page is the desktop layout, where the way back from the
 * scripts page is the sidebar (the plugin pages unmount the composer the same way and are not
 * played); a batch holds the local end's messages, the connection's changes and at most one click
 * (open, away, back, press, stop), since React renders between two clicks, and that click lands
 * on the page as rendered before the update; a reply only names the conversation (the page
 * decides what it means); the list cut is played as one conversation pushed out at a time; the local end never says a turn is running, and a conversation opened
 * again gets no snapshot, so a started turn holds sends until it completes, a status says none
 * runs, or the page moves; the microphone and worklet are fakes (fake-audio.ts); the local end's
 * messages are SMART's (each text replaces the last), and they reach only the latest session or
 * the one before, and only over the page load's own connection; at most 24 steps.
 */

import { differs, oracleProperty, pass, type Observation, type Verdict } from "@tanstack/oracles";
import { beforeAll } from "vite-plus/test";
import { drive } from "./voice-drafts.driver.tsx";
import { histories } from "./voice-drafts.histories.ts";
import {
  type Action,
  type Expected,
  model,
  type Obs,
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
  "reply renames only the visit it was sent from, and events count in the order they came; Router " +
  "ruling #108 (2026-12-13): every input acts when it arrives and only on where it came from, " +
  "a dropped connection ends the session then, and a turn's wait ends in its own conversation.";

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
  // A state counts only when the driver delivered every event its mark needs (Router ruling #108).
  reached: (_: Action[], observations: readonly Observation[], e: Expected) => {
    const got = observations
      .filter((o) => o.checkpoint === "delivered")
      .map((o) => o.value as number[]);
    return e.facts.flatMap((f, i) =>
      f.reach.filter((m) => m.needs.every((n) => got[i]?.includes(n) === true)).map((m) => m.name),
    );
  },
  timeout: 300_000,
  owns: [
    "src/App.tsx",
    "src/arrivals.ts",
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
    // The step of each page observation (the driver also records what each step delivered).
    const steps = trace.flatMap((t, n) => (t.checkpoint === "page" ? [n] : []));
    const k = steps.findIndex((n, step) => {
      const f = facts[step];
      return f !== undefined && at(f, trace[n]?.value as Obs);
    });
    const i = steps[k];
    if (i === undefined) return undefined;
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
    ...(["open", "back", "reload", "archive", "away", "slash"].includes(f.action)
      ? { text: o.text }
      : {}),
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
        (f) => f.reach.some((m) => m.name === "unreachable-draft"),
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
    limits:
      "A started turn shown here holds sends until it completes, a status says none runs, or " +
      "the page moves, as runBusy says; one started elsewhere does not.",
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
        (f) => f.reach.some((m) => m.name === "done-final"),
        (o) => ({ ...o, text: (o.text ?? "").replace(/\[\d+\.\d+\]/g, "") }),
      ),
    },
  ],
});
