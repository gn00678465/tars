// @vitest-environment jsdom
// 入庫核可 from the page: the entry, the review shown as text, and a decision only by typing the name.
import type { ServerMessage } from "@tars/protocol";
import { act } from "react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { SCRIPTS_ANSWER_MS, SCRIPTS_RECHECK_MS } from "./scripts/requests.ts";
import { render } from "./render.ts";
import { server, socketHarness, typeInto } from "./testing.ts";

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
});

const DIGEST = "d".repeat(64);
const VERSION = "0123456789abcdef";
const STATUS = {
  now: 1_800_000_000_000,
  providers: [],
  pricesWarn: false,
  pendingApprovals: 0,
  turnRunning: false,
  notify: "ok",
};
/** The review as the local end renders it: text that only looks like markup must stay text. */
const TEXT = "== script.py (a new script) ==\n  | print('<b>v1</b>')\n== gate 2 report ==\n";

const text = () => document.body.textContent ?? "";
const byText = (t: string) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(t));

async function page(awaiting: number | null = 1) {
  const h = socketHarness();
  const r = await render(<App socket={h.socket} now={h.now} />);
  await act(async () => h.last().ready());
  await act(async () => h.last().receive(server("relay.status", { online: true, localSince: 1 })));
  await act(async () =>
    h.last().receive(
      server("status", {
        ...STATUS,
        ...(awaiting === null ? {} : { scriptsAwaiting: awaiting }),
      }),
    ),
  );
  const sent = () => h.last().messages();
  const asked = (kind: string) => sent().findLast((m) => m.kind === kind);
  const answer = (kind: ServerMessage["kind"], p: unknown, re: string) =>
    act(async () => h.last().receive(server(kind, p, { re: asked(re)?.id ?? "" })));
  const settle = async () => {
    await act(async () => {
      await import("./components/scripts/ScriptsPage.tsx");
    });
    await act(async () => new Promise((res) => setTimeout(res, 0)));
  };
  return { h, ...r, sent, asked, answer, settle };
}

async function reviewing() {
  const p = await page();
  await act(async () => byText("待核可腳本")?.click());
  await p.settle();
  expect(p.asked("script.pending")).toBeDefined();
  await p.answer(
    "script.pending.result",
    {
      scripts: [
        { name: "probe", summary: "prints one line", version: VERSION, state: "awaiting-approve" },
      ],
      broken: 0,
    },
    "script.pending",
  );
  await act(async () => byText("probe")?.click());
  expect(p.asked("script.review")?.p).toEqual({ name: "probe" });
  await p.answer(
    "script.review.result",
    { name: "probe", review: { kind: "ready", version: VERSION, digest: DIGEST, text: TEXT } },
    "script.review",
  );
  return p;
}

const input = () =>
  document.querySelector<HTMLInputElement>("form input[name=typed]") as HTMLInputElement;
const submitForm = () => act(async () => document.querySelector("form")?.requestSubmit());

test("no entry from a local end without script.*; the entry counts what waits", async () => {
  await page(null);
  expect(byText("待核可腳本")).toBeUndefined();
  document.body.innerHTML = "";
  await page(2);
  expect(byText("待核可腳本")?.textContent).toContain("2");
});

test("the review is shown as text, and approving sends the digest it came with and the name typed", async () => {
  const p = await reviewing();
  const pre = document.querySelector("pre.script-review");
  expect(pre?.textContent).toBe(TEXT);
  expect(pre?.querySelector("b")).toBeNull();
  expect(document.querySelector('textarea[aria-label="訊息"]')).toBeNull();
  await typeInto(input(), "probe");
  await submitForm();
  expect(p.asked("script.decide")?.p).toEqual({
    decision: "approve",
    name: "probe",
    digest: DIGEST,
    typed: "probe",
  });
  expect(byText("核可中")).toBeDefined();
  await p.answer(
    "script.decide.result",
    {
      name: "probe",
      outcome: { kind: "approved", version: VERSION, reused: false, pending: "removed" },
    },
    "script.decide",
  );
  expect(text()).toContain(`已核可 probe（版本 ${VERSION}）`);
  expect(document.querySelector("pre.script-review")).toBeNull();
  expect(p.sent().filter((m) => m.kind === "script.pending")).toHaveLength(2);
});

test("a name typed wrong sends nothing and says why", async () => {
  const p = await reviewing();
  await typeInto(input(), "prob");
  await submitForm();
  expect(p.asked("script.decide")).toBeUndefined();
  expect(input().getAttribute("aria-invalid")).toBe("true");
  expect(text()).toContain("名稱不符");
});

test("不核可 sends the decline; content changed after showing is said, and the review is read again", async () => {
  const p = await reviewing();
  await act(async () => byText("不核可")?.click());
  expect(p.asked("script.decide")?.p).toEqual({ decision: "decline", name: "probe" });
  await p.answer(
    "script.decide.result",
    { name: "probe", outcome: { kind: "declined", reason: "declined" } },
    "script.decide",
  );
  expect(text()).toContain("沒有核可 probe");

  document.body.innerHTML = "";
  const q = await reviewing();
  await typeInto(input(), "probe");
  await submitForm();
  await q.answer(
    "script.decide.result",
    { name: "probe", outcome: { kind: "changed" } },
    "script.decide",
  );
  expect(text()).toContain("內容或相關資料有變，沒有核可");
  expect(q.sent().filter((m) => m.kind === "script.review")).toHaveLength(2);
});

describe("an approval whose answer is lost", () => {
  const OTHER = "e".repeat(64);
  const LATER = "fedcba9876543210";
  const form = () => document.querySelector("form");
  const of = (p: Awaited<ReturnType<typeof reviewing>>, kind: string) =>
    p.h.sockets.flatMap((w) => w.messages()).filter((m) => m.kind === kind);
  const approve = async () => {
    await typeInto(input(), "probe");
    await submitForm();
  };
  const reconnect = async (p: Awaited<ReturnType<typeof reviewing>>) => {
    await act(async () => {
      p.h.last().end(4000);
      await p.h.advance(10_000);
    });
    await act(async () => p.h.last().ready());
    await act(async () =>
      p.h.last().receive(server("relay.status", { online: true, localSince: 2 })),
    );
  };
  const state = (p: Awaited<ReturnType<typeof reviewing>>, st: unknown) =>
    p.answer("script.state.result", { name: "probe", state: st }, "script.state");

  test("waited too long while the local end in fact approved: it asks, says still running, then installed, and offers no form", async () => {
    const p = await reviewing();
    await typeInto(input(), "probe");
    // From here the page's own timers: the request's wait and the recheck.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await submitForm();
    const decide = p.asked("script.decide");
    await act(async () => void vi.advanceTimersByTime(SCRIPTS_ANSWER_MS));
    expect(p.asked("script.state")?.p).toEqual({ name: "probe", version: VERSION });
    expect(form()).toBeNull();
    expect(text()).toContain("正在向本機端查詢 probe");

    await state(p, { kind: "approving" });
    expect(text()).toContain("仍在處理");
    expect(form()).toBeNull();
    await act(async () => void vi.advanceTimersByTime(SCRIPTS_RECHECK_MS));
    expect(of(p, "script.state")).toHaveLength(2);

    await state(p, { kind: "idle", current: VERSION, pending: null, installed: true });
    // The answer to the decision itself, arriving now, changes nothing.
    await act(async () =>
      p.h.last().receive(
        server(
          "script.decide.result",
          {
            name: "probe",
            outcome: { kind: "approved", version: VERSION, reused: false, pending: "removed" },
          },
          { re: decide?.id ?? "" },
        ),
      ),
    );
    expect(text()).toContain(`已核可入庫：probe（版本 ${VERSION}）`);
    expect(form()).toBeNull();
    expect(document.querySelector("pre.script-review")).toBeNull();
    expect(of(p, "script.decide")).toHaveLength(1);
  });

  test("the connection dropped and the approval finished meanwhile: on reconnect it asks, not reviews, and says installed", async () => {
    const p = await reviewing();
    await approve();
    await reconnect(p);
    expect(
      p.h
        .last()
        .messages()
        .filter((m) => m.kind === "script.review"),
    ).toEqual([]);
    expect(p.asked("script.state")?.p).toEqual({ name: "probe", version: VERSION });
    expect(form()).toBeNull();
    await state(p, { kind: "idle", current: VERSION, pending: null, installed: true });
    expect(text()).toContain(`已核可入庫：probe（版本 ${VERSION}）`);
    expect(form()).toBeNull();
    expect(of(p, "script.decide")).toHaveLength(1);
  });

  test("the approval never happened: it says not approved and reads the review again for a new decision", async () => {
    const p = await reviewing();
    await approve();
    await reconnect(p);
    await state(p, { kind: "idle", current: null, pending: VERSION, installed: false });
    expect(text()).toContain("未核可：probe 仍在待核可清單");
    expect(p.asked("script.review")?.p).toEqual({ name: "probe" });
    await p.answer(
      "script.review.result",
      { name: "probe", review: { kind: "ready", version: VERSION, digest: OTHER, text: TEXT } },
      "script.review",
    );
    expect(form()).not.toBeNull();
  });

  test("the approval finished and a later one made another version current: it still says this one was installed", async () => {
    const p = await reviewing();
    await approve();
    await reconnect(p);
    await state(p, { kind: "idle", current: LATER, pending: null, installed: true });
    expect(text()).toContain(`已核可入庫：probe（版本 ${VERSION}），目前版本已是 ${LATER}`);
    expect(text()).not.toContain("未核可");
    expect(form()).toBeNull();
    expect(of(p, "script.decide")).toHaveLength(1);
  });

  test("going back to a version the library holds, the approval did not finish: still submitted, so not approved", async () => {
    const p = await reviewing();
    await approve();
    await reconnect(p);
    await state(p, { kind: "idle", current: LATER, pending: VERSION, installed: true });
    expect(text()).toContain("未核可：probe 仍在待核可清單");
    expect(p.asked("script.review")?.p).toEqual({ name: "probe" });
  });

  test("the version was never installed and is no longer submitted: it says so", async () => {
    const p = await reviewing();
    await approve();
    await reconnect(p);
    await state(p, { kind: "idle", current: LATER, pending: null, installed: false });
    expect(text()).toContain("未核可：probe 這次送出的版本已不在待審，也不在腳本庫");
  });

  test("a reconnect lets the old review go: the review is read again, and the first approval carries its digest", async () => {
    const p = await reviewing();
    await reconnect(p);
    expect(form()).toBeNull();
    expect(p.asked("script.review")?.p).toEqual({ name: "probe" });
    await p.answer(
      "script.review.result",
      { name: "probe", review: { kind: "ready", version: VERSION, digest: OTHER, text: TEXT } },
      "script.review",
    );
    await approve();
    expect(p.asked("script.decide")?.p).toMatchObject({ decision: "approve", digest: OTHER });
    await p.answer(
      "script.decide.result",
      {
        name: "probe",
        outcome: { kind: "approved", version: VERSION, reused: false, pending: "removed" },
      },
      "script.decide",
    );
    expect(text()).toContain(`已核可 probe（版本 ${VERSION}）`);
  });
});
