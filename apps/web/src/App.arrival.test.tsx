// @vitest-environment jsdom
/**
 * Every input counts when it arrives, and acts only on where it came from (Router ruling #108,
 * review r8): a command typed in one conversation, an old request's turn, the connection lost and
 * back within one React update, a page change and a drop in either order, a refused microphone
 * after 停止. Each test is a review r8 repro (report-review-r8.md, appendix A) on the real App.
 */
import { act } from "react";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { A, box, conv, drafted, press, VOICE_STATUS, X } from "./app-harness.tsx";
import { button } from "./render.ts";
import { drag, server, touch } from "./testing.ts";
import { installFakeAudio, removeFakeAudio } from "./voice/fake-audio.ts";

beforeAll(async () => {
  await import("./voice/capture.ts");
  await import("./components/scripts/ScriptsPage.tsx");
});
beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  removeFakeAudio();
  document.body.innerHTML = "";
});

type Page = Awaited<ReturnType<typeof drafted>>;

const send = (p: Page) => act(async () => button(p.root, "送出").click());

/** Voice under way in the new conversation, its first words on screen. */
async function listening(p: Page) {
  await p.receive(server("status", { ...VOICE_STATUS, scriptsAwaiting: 1 }));
  await press(p);
  const re = p.asked("voice.start")?.id ?? "";
  await p.receive(server("voice.ready", {}, { re }));
  await p.receive(server("voice.text", { text: "可見" }, { re }));
  return re;
}

/** Several of the local end's messages, or a click and messages, in one React update. */
const together = (p: Page, ...events: (() => void)[]) =>
  act(async () => {
    for (const e of events) e();
  });
const offline = (p: Page) => () =>
  p.h.last().receive(server("relay.status", { online: false, lastSeenAt: 1 }));
const online = (p: Page) => () =>
  p.h.last().receive(server("relay.status", { online: true, localSince: 2 }));
const scriptsPage = (p: Page) => () =>
  [...p.root.querySelectorAll<HTMLButtonElement>("button")]
    .find((b) => b.textContent.trim().startsWith("待核可腳本"))
    ?.click();

test("/new sent from 甲: 甲's line is cleared, the new conversation keeps its draft", async () => {
  const p = await drafted();
  await p.type("新草稿");
  await p.click("甲");
  await p.snapshot(A, "甲");
  await p.type("/new");
  await send(p);
  expect([p.here(), box(p)]).toEqual([undefined, "新草稿"]);
  await p.click("甲");
  expect(box(p)).toBe("");
  p.unmount();
});

test.each(["late", "back", "only"] as const)(
  "the local end offline (%s) in one update with voice under way: the session ends there, no stop, no audio after",
  async (variant) => {
    const audio = installFakeAudio();
    const p = await drafted();
    const re = await listening(p);
    await together(
      p,
      offline(p),
      ...(variant === "back" ? [online(p)] : []),
      ...(variant === "late"
        ? [
            () =>
              p.h
                .last()
                .receive(server("voice.end", { state: "done", costUsd: 0, text: "晚到" }, { re })),
          ]
        : []),
    );
    await act(async () => audio.chunk());
    expect([
      box(p),
      audio.live(),
      audio.contexts[0]?.state,
      p.stops(),
      p.asked("voice.audio") !== undefined,
    ]).toEqual(["可見", 0, "closed", 0, false]);
    p.unmount();
  },
);

const effectsPage = (p: Page) => () =>
  [...p.root.querySelectorAll<HTMLButtonElement>("button")]
    .find((b) => b.textContent.trim() === "設定")
    ?.click();

test.each([
  ["offline, then the scripts page", 0, scriptsPage],
  ["the scripts page, then offline", 1, scriptsPage],
  ["offline, then the settings page", 0, effectsPage],
  ["the settings page, then offline", 1, effectsPage],
] as const)(
  "%s in one update: voice.stop goes only if the page left first",
  async (order, stops, away) => {
    const audio = installFakeAudio();
    const p = await drafted();
    await listening(p);
    const both = [offline(p), away(p)];
    await together(p, ...(stops === 0 ? both : both.reverse()));
    expect([p.stops(), audio.live(), audio.contexts[0]?.state], order).toEqual([
      stops,
      0,
      "closed",
    ]);
    p.unmount();
  },
);

test("甲's turn started and completed after 新對話 was opened: 新對話 can send once it is over", async () => {
  const p = await drafted();
  await p.click("甲");
  await p.snapshot(A, "甲");
  await p.type("初");
  await send(p);
  const s = p.asked("turn.submit");
  await p.receive(server("ack", {}, { re: s?.id ?? "" }));
  await act(async () => p.nav("新對話")?.click());
  await p.type("新草稿");
  for (const state of ["started", "completed"])
    await p.receive(
      server("turn", { state, turn: "turn-9", requestId: s?.p.requestId, costUsd: 0 }, { conv: A }),
    );
  await p.receive(server("status", { ...VOICE_STATUS, turnRunning: false }));
  expect([
    box(p),
    button(p.root, "送出").disabled,
    p.root.querySelector(".composer .reason")?.textContent,
  ]).toEqual(["新草稿", false, undefined]);
  p.unmount();
});

test("甲's message refused after 新對話 was opened: the wait ends, the refusal is not said here", async () => {
  const p = await drafted();
  await p.click("甲");
  await p.snapshot(A, "甲");
  await p.type("初");
  await send(p);
  const s = p.asked("turn.submit");
  await act(async () => p.nav("新對話")?.click());
  await p.type("新草稿");
  await p.receive(server("nack", { reason: "busy" }, { re: s?.id ?? "" }));
  expect([
    button(p.root, "送出").disabled,
    p.root.querySelector(".composer .err"),
    p.root.querySelector(".composer .reason"),
  ]).toEqual([false, null, null]);
  p.unmount();
});

test("a started turn here and then a status with no turn running: the wait is over", async () => {
  const p = await drafted();
  await p.click("甲");
  await p.snapshot(A, "甲");
  await p.type("初");
  await send(p);
  const s = p.asked("turn.submit");
  await p.receive(
    server("turn", { state: "started", turn: "turn-9", requestId: s?.p.requestId }, { conv: A }),
  );
  await p.type("下一句");
  // The turn runs here: its button is 停止, not 送出.
  expect(button(p.root, "停止")).toBeDefined();
  await p.receive(server("status", { ...VOICE_STATUS, turnRunning: false }));
  expect(button(p.root, "送出").disabled).toBe(false);
  p.unmount();
});

test("the microphone refused after 停止: that session is over, the next press starts another", async () => {
  const audio = installFakeAudio();
  audio.hold();
  const p = await drafted();
  await p.receive(server("status", VOICE_STATUS));
  await press(p);
  await act(async () =>
    p.root.querySelector<HTMLButtonElement>('button[aria-label="停止錄音"]')?.click(),
  );
  await act(async () => audio.answer("NotAllowedError"));
  audio.hold();
  await press(p);
  const starts = p.sent().filter((m) => m.kind === "voice.start");
  expect([
    starts.length,
    audio.contexts.filter((c) => c.state !== "closed").length,
    starts.map(
      (m) => p.sent().filter((x) => x.kind === "voice.stop" && x.p.session === m.id).length,
    ),
  ]).toEqual([2, 1, [1, 0]]);
  p.unmount();
});

test.each(["mic", "type"] as const)(
  "the new conversation renamed by its ack in the same update as a %s: it stays where the user is",
  async (mode) => {
    installFakeAudio();
    const p = await drafted();
    await p.receive(server("status", VOICE_STATUS));
    await p.type("初");
    await send(p);
    const s = p.asked("turn.submit");
    await together(
      p,
      () => p.h.last().receive(server("ack", { turn: "turn-9" }, { re: s?.id ?? "", conv: X })),
      () => {
        if (mode === "mic")
          p.root.querySelector<HTMLButtonElement>('button[aria-label="語音輸入"]')?.click();
        else {
          // oxlint-disable-next-line typescript/unbound-method
          const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
          set?.call(p.area, "次");
          p.area.dispatchEvent(new Event("input", { bubbles: true }));
        }
      },
    );
    expect([p.stops(), p.line().includes("切換了對話"), box(p)]).toEqual([
      0,
      false,
      mode === "type" ? "次" : "",
    ]);
    await act(async () => p.nav("新對話")?.click());
    expect(box(p)).toBe("");
    p.unmount();
  },
);

test.each([true, false])(
  "a plain ack, a drop, and on the way back the idle status first (%s): the resent named ack still renames",
  async (first) => {
    const p = await drafted();
    await p.type("初");
    await send(p);
    const s = p.asked("turn.submit");
    await p.receive(server("ack", {}, { re: s?.id ?? "" }));
    await p.type("草稿");
    await act(async () => p.h.last().end(1006));
    await act(async () => p.h.advance(2000));
    await act(async () => p.h.last().ready());
    await p.receive(server("relay.status", { online: true, localSince: 1 }));
    if (first) await p.receive(server("status", VOICE_STATUS));
    const r = p.asked("turn.submit");
    expect(r?.p.requestId).toBe(s?.p.requestId);
    await p.receive(server("ack", { turn: "turn-9" }, { re: r?.id ?? "", conv: A }));
    if (!first) await p.receive(server("status", VOICE_STATUS));
    expect([p.here(), box(p), p.asked("conv.open")?.conv]).toEqual(["甲", "草稿", A]);
    p.unmount();
  },
);

test("a pull let go after the draft's conversation came back to the list: no reload", async () => {
  const p = await drafted();
  await p.click("甲");
  await p.type("留著");
  await p.click("乙");
  const list = (yes: boolean) =>
    p.receive(server("conv.list.result", { convs: yes ? [conv(A, "甲")] : [] }));
  await list(false);
  const title = p.root.querySelector(".top-bar .title") as HTMLElement;
  const shown = () => p.root.querySelector(".pull-indicator")?.getAttribute("data-pull");
  p.area.blur();
  await act(async () => drag(title, 150, true));
  expect(shown()).toBe("ready");
  await list(true);
  await act(async () => touch(title, "touchend", [], [{ y: 250 }]));
  expect(shown()).not.toBe("busy");
  await p.click("甲");
  expect(box(p)).toBe("留著");
  p.unmount();
});
