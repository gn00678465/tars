// The voice-drafts oracle's driver: plays the page around the real Composer (and through it
// useVoice and voice/drafts.ts) under fake audio, a fake connection and fake timers, and reads
// what the page shows after each step. It stands in for App: which conversation is on screen,
// the list (which may leave out a conversation that exists), the first message's ack, the
// connection.

import type { ServerMessage } from "@tars/protocol";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vite-plus/test";
import { Composer, type ComposerVoice } from "../components/Composer.tsx";
import { installFakeAudio, removeFakeAudio } from "../voice/fake-audio.ts";
import { ASKING, LISTENING, STOPPING } from "../voice/text.ts";
import {
  type Action,
  heardToken,
  type Move,
  NEW,
  OFF,
  type Obs,
  type Phase,
  type Srv,
  typedToken,
} from "./voice-drafts.model.ts";

const END_WAIT_MS = 10_000;
const FRAME_MS = 16;
const BASE = ["c1", "c2"];

/** Enough turns of the microtask queue for a grant or a flush to reach the page. */
async function settle() {
  for (let i = 0; i < 12; i++) await act(async () => undefined);
}

function phaseOf(root: HTMLElement): Phase {
  const line = root.querySelector(".voice-line");
  if (line === null) return "idle";
  if (line.classList.contains("failed")) return "failed";
  if (line.querySelector(".said") !== null) return "note";
  const text = line.textContent;
  if (text.includes(LISTENING)) return "listening";
  if (text === STOPPING) return "stopping";
  if (text === ASKING) return "connecting";
  return "idle";
}

export async function drive(
  plan: readonly Action[],
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "Date",
    ],
  });
  const audio = installFakeAudio();
  audio.hold();
  const sent: string[] = [];
  const voiceSent: { kind: string; p: unknown; id: string }[] = [];
  const subscribers = new Set<(m: ServerMessage) => void>();
  let pull = false;
  let slot = NEW;
  let visit = 0;
  let listed = [...BASE];
  const archived = new Set<string>();
  const created: string[] = [];
  let awaiting: number | undefined;
  let live = true;
  // The archive (cc8c698) keyed drafts by view: the conversation, or new-N for the Nth 新對話.
  let news = 0;

  const voice = (): ComposerVoice => {
    const v = {
      status: { ready: true },
      live,
      view: slot === NEW ? `new-${news}` : slot,
      send: (kind: string, p: unknown) => {
        const id = `v-${voiceSent.length + 1}`;
        voiceSent.push({ kind, p, id });
        return id;
      },
      subscribe: (on: (m: ServerMessage) => void) => {
        subscribers.add(on);
        return () => void subscribers.delete(on);
      },
    };
    return v;
  };
  const el = () => (
    <Composer
      blocked={undefined}
      busy={undefined}
      canAbort={false}
      error={undefined}
      skills={[]}
      onSend={(t) => sent.push(t)}
      onAbort={() => undefined}
      onCommand={() => undefined}
      onDraft={(d) => {
        pull = d;
      }}
      place={{ visit, slot }}
      listed={listed}
      voice={voice()}
    />
  );
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(el()));
  const r = { root: host };
  const area = host.querySelector("textarea") as HTMLTextAreaElement;
  const update = () => act(async () => root.render(el()));
  const setValue = (value: string) =>
    act(async () => {
      // oxlint-disable-next-line typescript/unbound-method
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      set?.call(area, value);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const click = (selector: string) =>
    act(async () => {
      const b = r.root.querySelector<HTMLButtonElement>(selector);
      if (b !== null && !b.disabled) b.click();
    });
  const started = () => voiceSent.filter((m) => m.kind === "voice.start").map((m) => m.id);
  const deliver = (m: object | undefined) => {
    if (m !== undefined) for (const on of subscribers) on(m as ServerMessage);
  };
  const advance = (ms: number) =>
    act(async () => {
      vi.advanceTimersByTime(ms);
    });

  /** App's part of a move: which conversation is on screen, the list, the connection. */
  const move = (a: Move) => {
    switch (a.k) {
      case "open": {
        const to = [NEW, ...listed][a.pick % (listed.length + 1)] ?? NEW;
        if (to === NEW) news += 1;
        slot = to;
        visit += 1;
        return;
      }
      case "visit": {
        const off = [...BASE, ...OFF, ...created].filter(
          (c) => !archived.has(c) && !listed.includes(c) && c !== slot,
        );
        const to = off[a.pick % Math.max(off.length, 1)];
        if (to === undefined) return;
        slot = to;
        visit += 1;
        return;
      }
      case "ack": {
        if (awaiting === undefined) return;
        const id = `x${created.length + 1}`;
        created.push(id);
        if (slot === NEW && awaiting === visit) slot = id;
        awaiting = undefined;
        return;
      }
      case "archive": {
        const c = listed[a.pick % Math.max(listed.length, 1)];
        if (c === undefined) return;
        listed = listed.filter((x) => x !== c);
        archived.add(c);
        if (slot === c) {
          slot = NEW;
          visit += 1;
        }
        return;
      }
      case "live":
        live = a.on;
        return;
    }
  };
  /** The local end's message for the session `back` from the latest; none before it started. */
  const message = (a: Srv, i: number) => {
    const ids = started();
    const re = ids[ids.length - 1 - a.back];
    if (re === undefined) return undefined;
    const heard = heardToken(ids.indexOf(re) + 1, i);
    const end = (p: object) => ({ kind: "voice.end", p: { costUsd: 0, ...p } });
    const body = {
      ready: { kind: "voice.ready", p: {} },
      text: { kind: "voice.text", p: { text: heard } },
      done: end({ state: "done", text: heard }),
      empty: end({ state: "done", text: "" }),
      failed: end({ state: "failed", text: heard, reason: "upstream" }),
      nack: { kind: "nack", p: { reason: "bad_message" } },
    }[a.m];
    return { v: 2, id: `s-${i}`, re, ...body };
  };

  const step = async (a: Action, i: number) => {
    switch (a.k) {
      case "type":
        if (!area.readOnly) await setValue(area.value + typedToken(i));
        return;
      case "erase":
        if (!area.readOnly) await setValue("");
        return;
      case "send": {
        const before = sent.length;
        await click('button.send[type="submit"]');
        if (sent.length > before && slot === NEW) awaiting = visit;
        return;
      }
      case "open":
      case "visit":
      case "ack":
      case "archive":
      case "live":
        move(a);
        return update();
      case "hide": {
        const c = listed[a.pick % Math.max(listed.length, 1)];
        listed = listed.filter((x) => x !== c);
        return update();
      }
      case "refresh":
        listed = [...BASE, ...OFF, ...created].filter((c) => !archived.has(c));
        return update();
      case "press": {
        const n = area.value.length;
        const at = a.at === "start" ? 0 : a.at === "end" ? n : Math.floor(n / 2);
        area.setSelectionRange(at, at);
        return click('button[aria-label="語音輸入"]');
      }
      case "stop":
        return click('button[aria-label="停止錄音"]');
      case "mic":
        return act(async () => {
          audio.answer(a.deny ? "NotAllowedError" : undefined);
          audio.hold();
        });
      case "srv": {
        const m = message(a, i);
        return act(async () => deliver(m));
      }
      case "frame":
        return advance(FRAME_MS);
      case "wait":
        return advance(END_WAIT_MS);
      case "batch": {
        const m = message(a.msg, i);
        return act(async () => {
          move(a.move);
          root.render(el());
          deliver(m);
        });
      }
    }
  };

  const read = (): Obs => {
    const ids = started();
    const focused = document.activeElement === area;
    const o: Obs = {
      slot,
      text: area.value,
      phase: phaseOf(r.root),
      stops: ids.map(
        (id) =>
          voiceSent.filter(
            (m) => m.kind === "voice.stop" && (m.p as { session?: string }).session === id,
          ).length,
      ),
      tracks: audio.live(),
      contexts: audio.contexts.filter((c) => c.state !== "closed").length,
      sent: [...sent],
      focus: focused ? area.selectionStart : null,
      pull,
    };
    if (focused) area.blur();
    return o;
  };

  try {
    for (const [i, a] of plan.entries()) {
      await step(a, i);
      await settle();
      observe("page", read());
    }
  } finally {
    act(() => root.unmount());
    host.remove();
    removeFakeAudio();
    vi.useRealTimers();
  }
}
