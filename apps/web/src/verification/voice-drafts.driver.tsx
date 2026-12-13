// The voice-drafts oracle's driver: plays a history on the real App (and through it state.ts,
// voice/drafts.ts, Composer and useVoice) with a fake connection, fake audio and fake timers, and
// reads what the page shows after each step. It plays the owner (clicks, keys, the IME), the
// browser (the microphone, frames, time) and the local end (its conversations and list, the
// replies to what the page sent, voice messages). A reply only names the conversation the local
// end has for the message: what the page does with it is App's.

import type { ServerMessage } from "@tars/protocol";
import { act } from "react";
import { vi } from "vite-plus/test";
import { App } from "../App.tsx";
import { render } from "../render.ts";
import { drag, type Harness, server, socketHarness, touch } from "../testing.ts";
import { installFakeAudio, removeFakeAudio } from "../voice/fake-audio.ts";
import { FLUSH_WAIT_MS } from "../voice/capture.ts";
import { ASKING, LISTENING, STOPPING } from "../voice/text.ts";
import {
  type Action,
  BASE,
  type Batched,
  createdId,
  createdTitle,
  heardToken,
  NACK_REASONS,
  NEW_TITLE,
  REPLY_NACKS,
  type Obs,
  type Phase,
  type Srv,
  typedToken,
} from "./voice-drafts.model.ts";

const END_WAIT_MS = 10_000;
const FRAME_MS = 16;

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

const setValue = (area: HTMLTextAreaElement, value: string) => {
  // oxlint-disable-next-line typescript/unbound-method
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(area, value);
  area.dispatchEvent(new Event("input", { bubbles: true }));
};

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
  sessionStorage.clear();
  const audio = installFakeAudio();
  audio.hold();

  const created: string[] = [];
  const archived = new Set<string>();
  let listed: string[] = BASE.map((c) => c.id);
  let online = true;
  const titleOf = (id: string) =>
    BASE.find((c) => c.id === id)?.title ?? createdTitle(created.indexOf(id) + 1);
  const list = () =>
    server("conv.list.result", {
      convs: listed.map((id, n) => ({
        id,
        title: titleOf(id),
        provider: "anthropic",
        model: "m",
        updatedAt: 100 - n,
      })),
    });

  const pages: Harness[] = [];
  const replied = new Set<string>();
  const sessions: { page: Harness; id: string }[] = [];
  const h = () => pages.at(-1) as Harness;
  const receive = (m: ServerMessage) => h().last().receive(m);
  let root: HTMLElement = document.body;
  let unmount = () => undefined as void;

  const load = async () => {
    const page = socketHarness();
    pages.push(page);
    const r = await render(<App socket={page.socket} now={page.now} />);
    root = r.root;
    unmount = r.unmount;
    await act(async () => page.last().ready());
    await act(async () => {
      receive(server("relay.status", { online: true, localSince: 1 }));
      receive(
        server("status", {
          now: 1,
          providers: [],
          pricesWarn: false,
          pendingApprovals: 0,
          turnRunning: false,
          notify: "ok",
          voice: { ready: true },
          scriptsAwaiting: 1,
        }),
      );
      receive(list());
    });
  };

  const area = () => root.querySelector<HTMLTextAreaElement>("textarea");
  /** The browser's IME composition in the box; it ends with the box. */
  let composing = false;
  const usable = () => {
    const a = area();
    return a !== null && !a.disabled && !a.readOnly ? a : undefined;
  };
  const click = (b: HTMLButtonElement | null | undefined) => {
    if (b !== null && b !== undefined && !b.disabled) b.click();
  };
  const sidebar = (title: string) =>
    [...root.querySelectorAll<HTMLButtonElement>(".side-bar .conv")].find(
      (b) => b.querySelector("b")?.textContent === title,
    );
  const nav = (name: string) =>
    [...root.querySelectorAll<HTMLButtonElement>('nav[aria-label="主要導覽"] button')].find(
      (b) => b.textContent === name,
    );
  const submits = () =>
    pages.flatMap((p) =>
      p
        .last()
        .messages()
        .filter((m) => m.kind === "turn.submit"),
    );
  const noteSessions = () => {
    for (const p of pages)
      for (const m of p.last().messages())
        if (m.kind === "voice.start" && !sessions.some((s) => s.page === p && s.id === m.id))
          sessions.push({ page: p, id: m.id });
  };
  const waiting = () =>
    h()
      .last()
      .messages()
      .filter((m) => m.kind === "turn.submit")
      .find((m) => !replied.has(String(m.p["requestId"])));

  const voiceMessage = (a: Srv, i: number) => {
    const s = sessions[sessions.length - 1 - a.back];
    // A session on an earlier page load: the local end closed it with that connection.
    if (s === undefined || s.page !== h() || !online) return;
    const heard = heardToken(sessions.indexOf(s) + 1, i);
    const end = (p: object) => ({ kind: "voice.end", p: { costUsd: 0, ...p } });
    const body = {
      ready: { kind: "voice.ready", p: {} },
      text: { kind: "voice.text", p: { text: heard } },
      done: end({ state: "done", text: heard }),
      empty: end({ state: "done", text: "" }),
      failed: end({ state: "failed", text: heard, reason: "upstream" }),
      nack: { kind: "nack", p: { reason: NACK_REASONS[a.reason % NACK_REASONS.length] } },
    }[a.m];
    receive({ v: 2, id: `s-${i}`, re: s.id, ...body } as ServerMessage);
  };

  /** What one action does at once, inside the update it shares with the others of a batch. */
  const perform = (a: Batched | Action, i: number) => {
    switch (a.k) {
      case "open":
        if (a.pick % (listed.length + 1) === 0) return click(nav("新對話"));
        return click(sidebar(titleOf(listed[(a.pick % (listed.length + 1)) - 1] as string)));
      case "hide": {
        const c = listed[a.pick % Math.max(listed.length, 1)];
        listed = listed.filter((x) => x !== c);
        return receive(list());
      }
      case "refresh":
        listed = [...BASE.map((c) => c.id), ...created].filter((c) => !archived.has(c));
        return receive(list());
      case "archive": {
        const c = listed[a.pick % Math.max(listed.length, 1)];
        if (c === undefined) return;
        listed = listed.filter((x) => x !== c);
        archived.add(c);
        receive(list());
        return receive(server("notice", { code: "conv_archived" }, { conv: c }));
      }
      case "reply": {
        const m = waiting();
        if (m === undefined || !online) return;
        const requestId = String(m.p["requestId"]);
        replied.add(requestId);
        if (a.how === "nack") {
          const reason = REPLY_NACKS[a.reason % REPLY_NACKS.length];
          return receive(server("nack", { reason }, { re: m.id }));
        }
        let conv = m.conv;
        if (conv === undefined) {
          conv = createdId(created.length + 1);
          created.push(conv);
        }
        const turn = `turn-${i}`;
        return receive(
          a.how === "ack"
            ? server("ack", { turn }, { re: m.id, conv })
            : server("turn", { requestId, state: "started", turn }, { conv }),
        );
      }
      case "away":
        return click(
          [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
            b.textContent.trim().startsWith("待核可腳本"),
          ),
        );
      case "back":
        if (root.querySelector("main.mcp-page") === null) return;
        return click(
          root.querySelector<HTMLButtonElement>('.side-bar .conv[aria-current="true"]') ??
            nav("新對話"),
        );
      case "srv":
        return voiceMessage(a, i);
      case "live":
        online = a.on;
        return receive(server("relay.status", { online: a.on, localSince: 1 }));
      case "type": {
        const t = usable();
        if (t !== undefined) setValue(t, t.value + typedToken(i));
        return;
      }
      case "erase": {
        const t = usable();
        if (t !== undefined) setValue(t, "");
        return;
      }
      case "ime": {
        const t = area();
        if (t === null) return;
        composing = a.on;
        t.dispatchEvent(
          new CompositionEvent(a.on ? "compositionstart" : "compositionend", { bubbles: true }),
        );
        return;
      }
      case "enter":
        area()?.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
            isComposing: composing,
          }),
        );
        return;
      case "send":
        return click(root.querySelector<HTMLButtonElement>('button.send[type="submit"]'));
      case "press": {
        const t = area();
        if (t !== null) {
          const n = t.value.length;
          const at = a.at === "start" ? 0 : a.at === "end" ? n : Math.floor(n / 2);
          t.setSelectionRange(at, at);
        }
        return click(root.querySelector<HTMLButtonElement>('button[aria-label="語音輸入"]'));
      }
      case "stop":
        audio.tail = a.held ? "never" : 0;
        click(root.querySelector<HTMLButtonElement>('button[aria-label="停止錄音"]'));
        audio.tail = 0;
        return;
      case "mic":
        audio.answer(a.deny ? "NotAllowedError" : undefined);
        audio.hold();
        return;
      default:
        return;
    }
  };

  const step = async (a: Action, i: number) => {
    switch (a.k) {
      case "reload": {
        // The local end made the conversation a message from the new one was on its way to.
        const m = waiting();
        if (m !== undefined && m.conv === undefined) {
          replied.add(String(m.p["requestId"]));
          created.push(createdId(created.length + 1));
        }
        listed = [...BASE.map((c) => c.id), ...created].filter((c) => !archived.has(c));
        online = true;
        composing = false;
        unmount();
        return load();
      }
      case "frame":
        return act(async () => {
          vi.advanceTimersByTime(FRAME_MS);
        });
      case "tick":
        return act(async () => {
          await vi.advanceTimersByTimeAsync(FLUSH_WAIT_MS);
        });
      case "wait":
        return act(async () => {
          await vi.advanceTimersByTimeAsync(END_WAIT_MS);
        });
      case "batch":
        return act(async () => {
          for (const x of a.acts) perform(x, i);
        });
      default:
        return act(async () => perform(a, i));
    }
  };

  const read = (): Obs => {
    noteSessions();
    const t = area();
    if (t === null) composing = false;
    const scripts = root.querySelector("main.mcp-page") !== null;
    const focused = t !== null && document.activeElement === t;
    const focus = focused ? t.selectionStart : null;
    let pull: boolean | null = null;
    if (t !== null) {
      t.blur();
      const title = root.querySelector(".top-bar .title") as HTMLElement;
      drag(title, 150, true);
      pull = root.querySelector(".pull-indicator")?.getAttribute("data-pull") === "blocked";
      touch(title, "touchcancel", [], [{ y: 250 }]);
    }
    return {
      where: scripts
        ? "scripts"
        : (root.querySelector(".top-bar .title b")?.textContent ?? NEW_TITLE),
      text: t?.value ?? null,
      phase: t === null ? null : phaseOf(root),
      stops: sessions.map(
        (s) =>
          s.page
            .last()
            .messages()
            .filter((m) => m.kind === "voice.stop" && m.p["session"] === s.id).length,
      ),
      tracks: audio.live(),
      contexts: audio.contexts.filter((c) => c.state !== "closed").length,
      sent: submits().map((m) => String(m.p["text"])),
      focus,
      pull,
    };
  };

  try {
    await load();
    for (const [i, a] of plan.entries()) {
      await step(a, i);
      await settle();
      observe("page", read());
    }
  } finally {
    unmount();
    removeFakeAudio();
    sessionStorage.clear();
    vi.useRealTimers();
  }
}
