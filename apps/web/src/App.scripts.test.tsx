// @vitest-environment jsdom
// 入庫核可 from the page: the entry, the review shown as text, and a decision only by typing the name.
import type { ServerMessage } from "@tars/protocol";
import { act } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { App } from "./App.tsx";
import { render } from "./render.ts";
import { server, socketHarness, typeInto } from "./testing.ts";

afterEach(() => {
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
