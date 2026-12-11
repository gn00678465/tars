// @vitest-environment jsdom
// 入庫核可 from the page: the entry, the review shown as text, and a decision only by typing the name.
import { splitParts, type ServerMessage } from "@tars/protocol";
import { act } from "react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { App } from "./App.tsx";
import { SCRIPTS_ANSWER_MS, SCRIPTS_RECHECK_MS, SCRIPTS_REVIEW_MS } from "./scripts/requests.ts";
import { SCRIPTS_REREADS } from "./scripts/state.ts";
import { render } from "./render.ts";
import { server, socketHarness, typeInto } from "./testing.ts";

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
});

const DIGEST = "d".repeat(64);
const OTHER_DIGEST = "c".repeat(64);
const ACTION = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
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
  /** The review the local end sends for the last script.review: its head, then its parts. */
  const review = async (digest: string, text = TEXT, parts = splitParts(text)) => {
    const re = asked("script.review")?.id ?? "";
    await act(async () =>
      h.last().receive(
        server(
          "script.review.result",
          {
            name: "probe",
            review: { kind: "ready", version: VERSION, digest, parts: parts.length },
          },
          { re },
        ),
      ),
    );
    await sendParts(
      re,
      parts.map((t, index) => ({ index, text: t })),
    );
  };
  const sendParts = async (re: string, parts: readonly { index: number; text: string }[]) => {
    for (const part of parts)
      await act(async () => h.last().receive(server("text.part", part, { re })));
  };
  return { h, ...r, sent, asked, answer, settle, review, sendParts };
}

/** The list read and probe picked: its review asked, not answered yet. */
async function picked(beforePick = () => {}) {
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
  beforePick();
  await act(async () => byText("probe")?.click());
  expect(p.asked("script.review")?.p).toEqual({ name: "probe" });
  return p;
}

async function reviewing() {
  const p = await picked();
  await p.review(DIGEST);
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
    action: expect.stringMatching(ACTION),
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
  expect(p.asked("script.decide")?.p).toEqual({
    decision: "decline",
    name: "probe",
    action: expect.stringMatching(ACTION),
  });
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

describe("a review too long for one message comes in parts", () => {
  /** Real-sized: about 400 KB once JSON escapes its quotes, CJK and all. */
  const BIG = `== script.py: changes ==\n${Array.from(
    { length: 4_000 },
    (_, i) => `  | {"dataset": "price", "名稱": "台積電", "收盤": ${i}.5} 第 ${i} 行`,
  ).join("\n")}\n== gate 2 report ==\nthe end of it\n`;
  const reviews = (p: Awaited<ReturnType<typeof page>>) =>
    p.h.sockets.flatMap((w) => w.messages()).filter((m) => m.kind === "script.review");
  const form = () => document.querySelector("form");
  const pre = () => document.querySelector("pre.script-review")?.textContent;

  test("nothing to decide until every part came; then the whole text, and the digest it came with", async () => {
    const p = await picked();
    const parts = splitParts(BIG);
    expect(parts.length).toBeGreaterThan(1);
    const re = p.asked("script.review")?.id ?? "";
    await act(async () =>
      p.h.last().receive(
        server(
          "script.review.result",
          {
            name: "probe",
            review: { kind: "ready", version: VERSION, digest: DIGEST, parts: parts.length },
          },
          { re },
        ),
      ),
    );
    await p.sendParts(re, [{ index: 0, text: parts[0] as string }]);
    expect(text()).toContain(`讀取中…（第 1／${parts.length} 段）`);
    expect(form()).toBeNull();
    await p.sendParts(
      re,
      parts.slice(1).map((t, i) => ({ index: i + 1, text: t })),
    );
    expect(pre()).toBe(BIG);
    expect(pre()).toContain("== script.py: changes ==");
    expect(pre()).toContain("the end of it");
    await typeInto(input(), "probe");
    await submitForm();
    expect(p.asked("script.decide")?.p).toMatchObject({ decision: "approve", digest: DIGEST });
  });

  test("a part out of order or again is said, what came is dropped, and the review is read again", async () => {
    for (const wrong of [[1], [0, 0]]) {
      const p = await picked();
      const parts = splitParts(BIG);
      const re = p.asked("script.review")?.id ?? "";
      await act(async () =>
        p.h.last().receive(
          server(
            "script.review.result",
            {
              name: "probe",
              review: { kind: "ready", version: VERSION, digest: DIGEST, parts: parts.length },
            },
            { re },
          ),
        ),
      );
      await p.sendParts(
        re,
        wrong.map((index) => ({ index, text: parts[index] as string })),
      );
      expect(text()).toContain("段落缺漏或順序不對");
      expect(form()).toBeNull();
      expect(reviews(p)).toHaveLength(2);
      // The rest of the first answer changes nothing.
      await p.sendParts(
        re,
        parts.map((t, index) => ({ index, text: t })),
      );
      expect(form()).toBeNull();
      await p.review(OTHER_DIGEST, BIG);
      expect(pre()).toBe(BIG);
      expect(text()).not.toContain("段落缺漏");
      await typeInto(input(), "probe");
      await submitForm();
      expect(p.asked("script.decide")?.p).toMatchObject({ digest: OTHER_DIGEST });
      document.body.innerHTML = "";
    }
  });

  test("parts that stop coming: after a while it says so and reads the review again", async () => {
    // The page's own timers before the pick: the review's wait begins when it is asked.
    const p = await picked(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
    const parts = splitParts(BIG);
    const re = p.asked("script.review")?.id ?? "";
    await act(async () =>
      p.h.last().receive(
        server(
          "script.review.result",
          {
            name: "probe",
            review: { kind: "ready", version: VERSION, digest: DIGEST, parts: parts.length },
          },
          { re },
        ),
      ),
    );
    await p.sendParts(re, [{ index: 0, text: parts[0] as string }]);
    await act(async () => void vi.advanceTimersByTime(SCRIPTS_REVIEW_MS));
    expect(text()).toContain("等太久沒有收齊");
    expect(reviews(p)).toHaveLength(2);
    await p.review(DIGEST, BIG);
    expect(pre()).toBe(BIG);
  });

  test("the connection drops halfway: it says so, reads it again on the new connection, and approves with the new digest", async () => {
    const p = await picked();
    const parts = splitParts(BIG);
    const re = p.asked("script.review")?.id ?? "";
    await act(async () =>
      p.h.last().receive(
        server(
          "script.review.result",
          {
            name: "probe",
            review: { kind: "ready", version: VERSION, digest: DIGEST, parts: parts.length },
          },
          { re },
        ),
      ),
    );
    await p.sendParts(re, [{ index: 0, text: parts[0] as string }]);
    await act(async () => {
      p.h.last().end(1006);
      await p.h.advance(10_000);
    });
    expect(text()).toContain("連線中斷過");
    await act(async () => p.h.last().ready());
    await act(async () =>
      p.h.last().receive(server("relay.status", { online: true, localSince: 2 })),
    );
    expect(
      p.h
        .last()
        .messages()
        .filter((m) => m.kind === "script.review"),
    ).toHaveLength(1);
    await p.review(OTHER_DIGEST, BIG);
    expect(pre()).toBe(BIG);
    await typeInto(input(), "probe");
    await submitForm();
    expect(p.asked("script.decide")?.p).toMatchObject({ digest: OTHER_DIGEST });
  });

  test(`${SCRIPTS_REREADS} broken reads in a row: it stops reading and says what to do`, async () => {
    const p = await picked();
    for (let i = 0; i < SCRIPTS_REREADS; i++) {
      const re = p.asked("script.review")?.id ?? "";
      await act(async () =>
        p.h.last().receive(
          server(
            "script.review.result",
            {
              name: "probe",
              review: { kind: "ready", version: VERSION, digest: DIGEST, parts: 2 },
            },
            { re },
          ),
        ),
      );
      await p.sendParts(re, [{ index: 1, text: "x" }]);
    }
    expect(reviews(p)).toHaveLength(SCRIPTS_REREADS);
    expect(text()).toContain(`連續 ${SCRIPTS_REREADS} 次沒有完整收到`);
    expect(text()).toContain("tars script approve probe");
    expect(form()).toBeNull();
  });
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
  /** The question the page asks is about the decision it sent, by that decision's action. */
  const asksAboutIt = (p: Awaited<ReturnType<typeof reviewing>>) => {
    const action = (of(p, "script.decide")[0]?.p as { action?: string } | undefined)?.action;
    expect(action).toMatch(ACTION);
    expect(p.asked("script.state")?.p).toEqual({ name: "probe", action });
  };

  test("waited too long while the local end in fact approved: it asks, says still running, then installed, and offers no form", async () => {
    const p = await reviewing();
    await typeInto(input(), "probe");
    // From here the page's own timers: the request's wait and the recheck.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await submitForm();
    const decide = p.asked("script.decide");
    await act(async () => void vi.advanceTimersByTime(SCRIPTS_ANSWER_MS));
    asksAboutIt(p);
    expect(form()).toBeNull();
    expect(text()).toContain("正在向本機端查詢 probe");

    await state(p, { kind: "approving" });
    expect(text()).toContain("仍在處理");
    expect(form()).toBeNull();
    await act(async () => void vi.advanceTimersByTime(SCRIPTS_RECHECK_MS));
    expect(of(p, "script.state")).toHaveLength(2);

    await state(p, { kind: "approved", version: VERSION, current: VERSION });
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
    asksAboutIt(p);
    expect(form()).toBeNull();
    await state(p, { kind: "approved", version: VERSION, current: VERSION });
    expect(text()).toContain(`已核可入庫：probe（版本 ${VERSION}）。`);
    expect(form()).toBeNull();
    expect(of(p, "script.decide")).toHaveLength(1);
  });

  test("this approval installed its version and another is current now, even with this one submitted again (#385): it says installed and names the current one", async () => {
    const p = await reviewing();
    await approve();
    await reconnect(p);
    await state(p, { kind: "approved", version: VERSION, current: LATER });
    expect(text()).toContain(`已核可入庫：probe（版本 ${VERSION}），目前版本已是 ${LATER}`);
    expect(text()).not.toContain("未核可");
    expect(text()).not.toContain("沒有核可");
    expect(form()).toBeNull();
    expect(of(p, "script.decide")).toHaveLength(1);
  });

  test("the local end never received the approval: it says so and reads the review again for a new decision", async () => {
    const p = await reviewing();
    await approve();
    await reconnect(p);
    await state(p, { kind: "unknown" });
    expect(text()).toContain("本機端沒有收到這次決定");
    expect(p.asked("script.review")?.p).toEqual({ name: "probe" });
    await p.review(OTHER);
    expect(form()).not.toBeNull();
  });

  test("tars serve stopped during the approval, or it was refused: not approved, and the review is read again", async () => {
    const p = await reviewing();
    await approve();
    await reconnect(p);
    await state(p, { kind: "not-approved", outcome: { kind: "interrupted" } });
    expect(text()).toContain("tars serve 在這次核可完成前結束");
    expect(p.asked("script.review")?.p).toEqual({ name: "probe" });

    document.body.innerHTML = "";
    const q = await reviewing();
    await approve();
    await reconnect(q);
    await state(q, { kind: "not-approved", outcome: { kind: "changed" } });
    expect(text()).toContain("內容或相關資料有變，沒有核可");
    expect(q.asked("script.review")?.p).toEqual({ name: "probe" });
  });

  test("a decline whose answer was lost reads as declined, back to the list", async () => {
    const p = await reviewing();
    await act(async () => byText("不核可")?.click());
    await reconnect(p);
    asksAboutIt(p);
    await state(p, { kind: "not-approved", outcome: { kind: "declined", reason: "declined" } });
    expect(text()).toContain("沒有核可 probe");
    expect(form()).toBeNull();
    expect(document.querySelector("pre.script-review")).toBeNull();
  });

  test("the local end answers repeated: the page asks what became of the decision instead", async () => {
    const p = await reviewing();
    await approve();
    await p.answer(
      "script.decide.result",
      { name: "probe", outcome: { kind: "repeated" } },
      "script.decide",
    );
    asksAboutIt(p);
    expect(form()).toBeNull();
    await state(p, { kind: "approved", version: VERSION, current: VERSION });
    expect(text()).toContain(`已核可入庫：probe（版本 ${VERSION}）`);
  });

  test("a reconnect lets the old review go: the review is read again, and the first approval carries its digest", async () => {
    const p = await reviewing();
    await reconnect(p);
    expect(form()).toBeNull();
    expect(p.asked("script.review")?.p).toEqual({ name: "probe" });
    await p.review(OTHER);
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
