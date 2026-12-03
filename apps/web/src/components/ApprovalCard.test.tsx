// @vitest-environment jsdom
import type { WireApproval } from "@tars/protocol";
import { act } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { button, render } from "../render.ts";
import type { Card } from "../state.ts";
import { ApprovalCard, announceText } from "./ApprovalCard.tsx";

afterEach(() => {
  document.body.innerHTML = "";
});

type ScriptApproval = Extract<WireApproval, { action: "run_script" }>;

const approval: ScriptApproval = {
  approvalId: "01a1fd71-be41-71e7-809a-4bb1e56800aa",
  conv: "conv-1",
  hash: "0123456789abcdef".repeat(4),
  action: "run_script",
  script: "push",
  version: "v1",
  summary: "推播一則通知",
  effects: "external-write",
  domains: ["api.example.com", "*"],
  secret: "bark",
  argv: ["--text", "<script>alert(1)</script>"],
  expiresAt: 1_800_000_600_000,
};

const card = (over: Partial<Card> = {}): Card => ({ approval, ...over });
const args = (root: HTMLElement) =>
  [...root.querySelectorAll("ol.argv li")].map((li) => li.textContent);

test("the nine fields, as text: the title is the purpose, the summary and argv shown, the rest in 細節", async () => {
  const { root } = await render(
    <ApprovalCard card={card()} localNow={1_800_000_000_000} onDecide={() => undefined} />,
  );
  expect(root.querySelector(".approval-title")?.textContent).toBe("推播一則通知");
  // The title is the script's words, said so beside it.
  expect(root.querySelector(".approval-title-label")?.textContent).toBe("腳本說明");
  expect(root.querySelector(".approval-subtitle")?.textContent).toBe("push @ v1");
  expect(root.querySelector(".approval-head-title")?.textContent).toContain("執行腳本");
  const labels = [...root.querySelectorAll("dt")].map((d) => d.textContent);
  expect(labels).toEqual([
    "內容",
    "目的（入庫時的腳本說明）",
    "對象與版本",
    "影響範圍",
    "連線對象",
    "用到的金鑰",
    "鍵盤",
    "到期時間",
    "核准編號、雜湊前 8 碼",
  ]);
  const values = [...root.querySelectorAll("dd")].map((d) => d.textContent);
  expect(values[1]).toBe("推播一則通知");
  expect(values[2]).toBe("push @ v1");
  expect(values[3]).toBe("寫外部（高風險）");
  expect(root.querySelector(".approval-field-val .sg-tag")?.className).toBe("sg-tag warn");
  expect(values[4]).toBe("api.example.com、任意主機（*）");
  const hosts = root.querySelectorAll(".approval-field")[2]?.querySelectorAll("dd > span > span");
  expect([...(hosts ?? [])].map((e) => e.className)).toEqual(["mono", "sg-tag warn"]);
  expect(values[5]).toBe("bark");
  expect(args(root)).toEqual(['"--text"', '"<script>alert(1)</script>"']);
  expect(root.querySelector(".approval-countdown")?.textContent).toBe("剩餘 10:00");
  expect(values[8]).toBe("核准 #e56800aa · sha256: 01234567");
  // The ids match the notification's without opening 細節.
  expect(shown(root.querySelector(".approval-ids"))).toBe(true);
  // The argv's markup stays text: no element was made from it.
  expect(root.querySelector("script")).toBeNull();
});

/** Shown: not inside anything hidden, nor hidden from a screen reader. */
const shown = (e: Element | null) =>
  e !== null && e.closest("[hidden]") === null && e.closest("[aria-hidden='true']") === null;

test("closed 細節: the summary line still says effect, hosts and secret, as text read whole", async () => {
  const { root } = await render(
    <ApprovalCard card={card()} localNow={undefined} onDecide={() => undefined} />,
  );
  const summary = root.querySelector(".approval-summary");
  expect(shown(summary)).toBe(true);
  expect(summary?.querySelector("[aria-hidden]")).toBeNull();
  expect(summary?.textContent).toBe(
    "影響 寫外部 · 連線 api.example.com、任意主機（*） · 金鑰 bark",
  );
  expect(summary?.querySelectorAll(".sg-tag.warn")).toHaveLength(2);
  expect(shown(root.querySelector(".approval-grid"))).toBe(false);
});

test("owner's accepted risk: the argv is behind 細節, closed at first: not shown, not in the tab order", async () => {
  const { root } = await render(
    <ApprovalCard card={card()} localNow={undefined} onDecide={() => undefined} />,
  );
  const argv = root.querySelector("ol.argv");
  expect(shown(argv)).toBe(false);
  expect(argv?.closest("[hidden]")).not.toBeNull();
  // Nothing stands in for it while closed (no count, no warning): the risk is accepted as is.
  expect(root.querySelector(".approval-args-hint")).toBeNull();
  // Still whole and in order once opened.
  await act(async () => button(root, "細節").click());
  expect(shown(root.querySelector("ol.argv"))).toBe(true);
  expect(args(root)).toEqual(['"--text"', '"<script>alert(1)</script>"']);
});

test("opened stays open while the card re-renders; another card in its place starts closed", async () => {
  const view = (approvalId: string, localNow: number) => (
    <ApprovalCard
      card={card({ approval: { ...approval, approvalId } })}
      localNow={localNow}
      onDecide={() => undefined}
    />
  );
  const { root, rerender } = await render(view("a1", 1_800_000_000_000));
  await act(async () => button(root, "細節").click());
  await rerender(view("a1", 1_800_000_001_000));
  expect(button(root, "細節").getAttribute("aria-expanded")).toBe("true");
  await rerender(view("a2", 1_800_000_002_000));
  expect(button(root, "細節").getAttribute("aria-expanded")).toBe("false");
  expect(shown(root.querySelector("ol.argv"))).toBe(false);
});

test("細節 is a disclosure above the buttons: closed, its content is out of the tab order", async () => {
  const { root } = await render(
    <ApprovalCard card={card()} localNow={undefined} onDecide={() => undefined} />,
  );
  const toggle = button(root, "細節");
  const body = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
  expect([toggle.getAttribute("aria-expanded"), body?.hidden]).toEqual(["false", true]);
  const actions = root.querySelector(".approval-actions") as HTMLElement;
  expect(toggle.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await act(async () => toggle.click());
  expect([toggle.getAttribute("aria-expanded"), body?.hidden]).toEqual(["true", false]);
  expect(shown(root.querySelector(".approval-grid"))).toBe(true);
  await act(async () => toggle.click());
  expect(body?.hidden).toBe(true);
});

test("the risk badge says its level in words, beside the dot", async () => {
  const level = async (over: Partial<ScriptApproval>) => {
    document.body.innerHTML = "";
    const { root } = await render(
      <ApprovalCard
        card={card({ approval: { ...approval, ...over } })}
        localNow={undefined}
        onDecide={() => undefined}
      />,
    );
    const badge = root.querySelector(".approval-risk");
    return [badge?.className, badge?.textContent, shown(badge)];
  };
  expect(await level({})).toEqual(["approval-risk high", "高風險", true]);
  const local = { effects: "local-write", secret: null, domains: [] };
  expect(await level(local)).toEqual(["approval-risk medium", "中風險", true]);
  expect(await level({ ...local, effects: "read-only" })).toEqual([
    "approval-risk low",
    "低風險",
    true,
  ]);
});

test("M5 story 4: a script's summary is untrusted text: markup stays text, the unseen shows", async () => {
  const { root } = await render(
    <ApprovalCard
      card={card({
        approval: { ...approval, summary: "<b>推播</b>\u202e一則\u200b通知<img src=x>" },
      })}
      localNow={undefined}
      onDecide={() => undefined}
    />,
  );
  expect(root.querySelector(".approval-purpose-text")?.textContent).toBe(
    "<b>推播</b>\\u202e一則\\u200b通知<img src=x>",
  );
  expect(root.querySelector(".approval-title")?.textContent).toBe(
    "<b>推播</b>\\u202e一則\\u200b通知<img src=x>",
  );
  expect(root.querySelector(".approval-head b, .approval-head img")).toBeNull();
  expect(root.querySelector(".approval-purpose b, .approval-purpose img")).toBeNull();
});

test("M5 story 4: no summary, no purpose line; nothing is made up", async () => {
  const { root } = await render(
    <ApprovalCard
      card={card({ approval: { ...approval, summary: " " } })}
      localNow={undefined}
      onDecide={() => undefined}
    />,
  );
  expect(root.querySelector(".approval-purpose")).toBeNull();
  expect(root.textContent).not.toContain("目的");
  expect(root.querySelector(".approval-title")?.textContent).toBe("執行腳本 push");
  expect(root.querySelector(".approval-title-label")).toBeNull();
  expect(args(root)).toEqual(['"--text"', '"<script>alert(1)</script>"']);
});

test("no secret and no domains read 無", async () => {
  const { root } = await render(
    <ApprovalCard
      card={{ approval: { ...approval, secret: null, domains: [] } }}
      localNow={undefined}
      onDecide={() => undefined}
    />,
  );
  const values = [...root.querySelectorAll(".approval-grid dd")].map((d) => d.textContent);
  expect(values[2]).toBe("無");
  expect(values[3]).toBe("無");
  expect(root.querySelector(".approval-summary")?.textContent).toBe(
    "影響 寫外部 · 連線 無 · 金鑰 無",
  );
  expect(root.textContent).not.toContain("剩");
});

const DENY = "拒絕（預設）";
const APPROVE = "確認核准寫外部";

test("deny has the focus, and comes first", async () => {
  const { root } = await render(
    <ApprovalCard card={card()} localNow={undefined} onDecide={() => undefined} />,
  );
  expect(document.activeElement).toBe(button(root, DENY));
  expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
    "細節",
    DENY,
    APPROVE,
  ]);
});

test("a read-only script's approve button says so plainly", async () => {
  const { root } = await render(
    <ApprovalCard
      card={card({ approval: { ...approval, effects: "read-only" } })}
      localNow={undefined}
      onDecide={() => undefined}
    />,
  );
  expect(button(root, "核准執行").className).toContain("sg-btn-approve");
});

test("a click decides; while deciding both buttons are off; decided, the outcome replaces them", async () => {
  const decided: string[] = [];
  const { root, rerender } = await render(
    <ApprovalCard card={card()} localNow={undefined} onDecide={(d) => decided.push(d)} />,
  );
  await act(async () => button(root, APPROVE).click());
  expect(decided).toEqual(["approved"]);
  await rerender(
    <ApprovalCard
      card={card({ deciding: "m1" })}
      localNow={undefined}
      onDecide={(d) => decided.push(d)}
    />,
  );
  expect(button(root, "等待本機回應…").disabled).toBe(true);
  expect(button(root, DENY).disabled).toBe(true);
  await rerender(
    <ApprovalCard
      card={card({ resolved: { state: "approved", here: false } })}
      localNow={undefined}
      onDecide={() => undefined}
    />,
  );
  expect(root.querySelectorAll("button")).toHaveLength(0);
  expect(root.textContent).toContain("已核准（在別處決定）");
});

test("each argument on its own: where one ends is visible", async () => {
  const one = await render(
    <ApprovalCard
      card={card({ approval: { ...approval, argv: ["send", "--to", "alice --amount 100"] } })}
      localNow={undefined}
      onDecide={() => undefined}
    />,
  );
  const many = await render(
    <ApprovalCard
      card={card({
        approval: { ...approval, argv: ["send", "--to", "alice", "--amount", "100"] },
      })}
      localNow={undefined}
      onDecide={() => undefined}
    />,
  );
  expect(args(one.root)).toEqual(['"send"', '"--to"', '"alice --amount 100"']);
  expect(args(many.root)).toEqual(['"send"', '"--to"', '"alice"', '"--amount"', '"100"']);
});

test("empty, blank and invisible characters are spelled out", async () => {
  const { root } = await render(
    <ApprovalCard
      card={card({
        approval: {
          ...approval,
          argv: [
            "",
            " ",
            "a\nb",
            'say "hi"',
            "x\u200by",
            "\u202eevil",
            "\u00a0",
            "\u0085",
            "\u{e0041}",
          ],
        },
      })}
      localNow={undefined}
      onDecide={() => undefined}
    />,
  );
  expect(args(root)).toEqual([
    '""',
    '" "',
    '"a\\nb"',
    '"say \\"hi\\""',
    '"x\\u200by"',
    '"\\u202eevil"',
    '"\\u00a0"',
    '"\\u0085"',
    '"\\u{e0041}"',
  ]);
});

test("combining marks and variation selectors are spelled out, so look-alikes differ", async () => {
  const { root } = await render(
    <ApprovalCard
      card={card({
        approval: {
          ...approval,
          argv: [
            "\u00e9",
            "e\u0301",
            "\u2764",
            "\u2764\ufe0f",
            "a\u1ab0\u1dc0\u20d0\ufe20",
            "x\u{e0100}",
          ],
        },
      })}
      localNow={undefined}
      onDecide={() => undefined}
    />,
  );
  expect(args(root)).toEqual([
    '"\u00e9"',
    '"e\\u0301"',
    '"\u2764"',
    '"\u2764\\ufe0f"',
    '"a\\u1ab0\\u1dc0\\u20d0\\ufe20"',
    '"x\\u{e0100}"',
  ]);
});

test("long arguments, quotes and backslashes: one numbered item each, escaped as before", async () => {
  const long = "x".repeat(300);
  const { root } = await render(
    <ApprovalCard
      card={card({ approval: { ...approval, argv: [long, 'say "hi"', "C:\\dir\\file", "--"] } })}
      localNow={undefined}
      onDecide={() => undefined}
    />,
  );
  const list = root.querySelector("ol.argv") as HTMLOListElement;
  expect(list.children).toHaveLength(4);
  expect(args(root)).toEqual([`"${long}"`, '"say \\"hi\\""', '"C:\\\\dir\\\\file"', '"--"']);
});

test("offline: both buttons are off and the card says why", async () => {
  const { root } = await render(
    <ApprovalCard
      card={card()}
      localNow={undefined}
      blocked="離線，無法送出決定"
      onDecide={() => undefined}
    />,
  );
  expect(button(root, DENY).disabled).toBe(true);
  expect(button(root, APPROVE).disabled).toBe(true);
  expect(root.textContent).toContain("離線，無法送出決定");
});

test("acked, waiting for the result: both buttons stay off", async () => {
  const { root } = await render(
    <ApprovalCard card={card({ acked: true })} localNow={undefined} onDecide={() => undefined} />,
  );
  expect(button(root, DENY).disabled).toBe(true);
  expect(button(root, "等待結果…").disabled).toBe(true);
});

test("a card told not to take the focus leaves it where it is", async () => {
  const { root } = await render(
    <ApprovalCard card={card()} focus={false} localNow={undefined} onDecide={() => undefined} />,
  );
  expect(document.activeElement).not.toBe(button(root, DENY));
});

test("after a drop only the same decision can go again, and the card says why", async () => {
  const { root } = await render(
    <ApprovalCard
      card={card({
        lost: true,
        choice: "approved",
        error: "連線曾中斷，決定可能沒有送達；可以再按一次",
      })}
      localNow={undefined}
      onDecide={() => undefined}
    />,
  );
  expect(button(root, DENY).disabled).toBe(true);
  expect(button(root, APPROVE).disabled).toBe(false);
  expect(root.textContent).toContain("你剛才選的是「核准」，連線中斷後沒有收到結果");
});

test("acked and no result for 15 s: the card says to reload, buttons still off", async () => {
  const at = (pageNow: number) =>
    render(
      <ApprovalCard
        card={card({ acked: true, ackedAt: 1000 })}
        pageNow={pageNow}
        localNow={undefined}
        onDecide={() => undefined}
      />,
    );
  const early = await at(15_000);
  expect(early.root.textContent).not.toContain("還沒收到結果");
  early.unmount();
  const late = await at(16_001);
  expect(late.root.querySelector("[role=status]")?.textContent).toContain(
    "還沒收到結果。腳本可能已執行或已被拒絕，請重新整理頁面確認",
  );
  expect(button(late.root, DENY).disabled).toBe(true);
});

test("decided: no countdown, only the result and the two ids; timed out says 已過期", async () => {
  const at = (state: "approved" | "expired") =>
    render(
      <ApprovalCard
        card={card({ resolved: { state, here: true } })}
        localNow={approval.expiresAt - 576_000}
        onDecide={() => undefined}
      />,
    );
  const done = await at("approved");
  expect(done.root.textContent).not.toContain("到期");
  expect(done.root.textContent).not.toContain("剩");
  expect(done.root.querySelector(".approval-ids")?.textContent).toBe(
    `核准 #${approval.approvalId.slice(-8)} · sha256: ${approval.hash.slice(0, 8)}`,
  );
  done.unmount();
  const late = await at("expired");
  expect(late.root.querySelector(".approval-head .sg-tag")?.textContent).toContain("已過期");
  expect(late.root.textContent).not.toContain("剩");
  late.unmount();
});

test("expired on a restart: the result says the local end started again; a timeout keeps its text", async () => {
  const at = (restart: boolean) =>
    render(
      <ApprovalCard
        card={card({
          resolved: { state: "expired", here: false, ...(restart ? { restart: true } : {}) },
        })}
        localNow={undefined}
        onDecide={() => undefined}
      />,
    );
  const restarted = await at(true);
  expect(restarted.root.querySelector(".approval-head .sg-tag")?.textContent).toBe("已過期");
  expect(restarted.root.querySelector(".approval-foot .compaction-meta")?.textContent).toBe(
    "本機端重新啟動，這張卡已失效，沒有執行",
  );
  restarted.unmount();
  const timedOut = await at(false);
  expect(timedOut.root.querySelector(".approval-foot .compaction-meta")?.textContent).toBe(
    "10 分鐘內沒有回應，沒有執行",
  );
  timedOut.unmount();
});

test("waiting: the countdown is shown", async () => {
  const { root } = await render(
    <ApprovalCard
      card={card()}
      localNow={approval.expiresAt - 576_000}
      onDecide={() => undefined}
    />,
  );
  expect(root.querySelector(".approval-countdown")?.textContent).toBe("剩餘 09:36");
});

test("without the page's clock: no countdown, the time it expires instead", async () => {
  const { root } = await render(
    <ApprovalCard card={card()} localNow={undefined} onDecide={() => undefined} />,
  );
  expect(root.querySelector(".approval-countdown")).toBeNull();
  expect(root.querySelector(".approval-foot .compaction-meta")?.textContent).toMatch(/^到期 /);
});

test("read-only and local-write are plain tags, without （高風險）", async () => {
  for (const [effects, text] of [
    ["read-only", "只讀"],
    ["local-write", "寫本機"],
  ] as const) {
    const { root, unmount } = await render(
      <ApprovalCard
        card={card({ approval: { ...approval, effects } })}
        localNow={1_800_000_000_000}
        onDecide={() => undefined}
      />,
    );
    const tag = root.querySelector(".approval-field-val .sg-tag") as HTMLElement;
    expect([tag.className, tag.textContent]).toEqual(["sg-tag", text]);
    unmount();
  }
});

test("a region named as the prototype's; waiting, it says how the keyboard works", async () => {
  const waiting = await render(
    <ApprovalCard card={card()} localNow={1_800_000_000_000} onDecide={() => undefined} />,
  );
  const region = waiting.root.querySelector("article") as HTMLElement;
  expect([region.getAttribute("role"), region.getAttribute("aria-label")]).toEqual([
    "region",
    "腳本執行核准卡",
  ]);
  expect(region.textContent).toContain("無單鍵快捷鍵 · 預設焦點在拒絕");
  waiting.unmount();
  const decided = await render(
    <ApprovalCard
      card={card({ resolved: { state: "approved", here: true } })}
      localNow={1_800_000_000_000}
      onDecide={() => undefined}
    />,
  );
  expect(decided.root.textContent).not.toContain("無單鍵快捷鍵");
});

test("the announcement: script, effect and where it connects, and where the focus is", () => {
  expect(announceText(approval)).toBe(
    "需要核准：執行腳本 push，影響寫外部，連線 api.example.com、任意主機。預設焦點在拒絕按鈕。",
  );
  expect(announceText({ ...approval, effects: "read-only", domains: [] })).toBe(
    "需要核准：執行腳本 push，影響只讀，不連線。預設焦點在拒絕按鈕。",
  );
  expect(announceText({ ...approval, domains: ["*"] })).toBe(
    "需要核准：執行腳本 push，影響寫外部，連線任意主機。預設焦點在拒絕按鈕。",
  );
});

test("B1, B2: a decided card says when and on which device", async () => {
  const at = new Date(2026, 10, 22, 13, 14).getTime();
  const tag = async (resolved: NonNullable<Card["resolved"]>) => {
    document.body.innerHTML = "";
    const { root } = await render(
      <ApprovalCard card={card({ resolved })} localNow={undefined} onDecide={() => undefined} />,
    );
    return root.querySelector(".approval-head .sg-tag")?.textContent ?? root.textContent;
  };
  expect(await tag({ state: "approved", here: true, at, source: "this" })).toBe(
    "已核准 · 13:14 這台裝置",
  );
  expect(await tag({ state: "denied", here: true, at, source: "this" })).toBe(
    "已拒絕 · 13:14 這台裝置",
  );
  expect(await tag({ state: "approved", here: false, at, source: "other_device" })).toBe(
    "已在別處決定 · 13:14 另一台裝置已核准",
  );
  // From a nack: what was decided, not when.
  expect(await tag({ state: "denied", here: false, source: "other_device" })).toBe(
    "已在別處決定 · 另一台裝置已拒絕",
  );
});

// M4-P4: the card's safety, kept by Base UI's Button as by the plain buttons before it.

/** Every way a pointer, a finger or a key can press a button, in the order a browser sends. */
async function pressEveryWay(b: HTMLElement) {
  await act(async () => {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
      b.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    b.click();
    b.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true }));
    b.dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true }));
    for (const key of ["Enter", " "])
      for (const type of ["keydown", "keypress", "keyup"])
        b.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true }));
  });
}

test.each<[string, Partial<Card>, string | undefined]>([
  ["deciding", { deciding: "m1" }, undefined],
  ["acked, waiting for the result", { acked: true }, undefined],
  ["offline", {}, "離線，無法送出決定"],
])("P4: %s, off is the native disabled; no press of any kind decides", async (_, over, blocked) => {
  const decided: string[] = [];
  const { root } = await render(
    <ApprovalCard
      card={card(over)}
      localNow={undefined}
      {...(blocked === undefined ? {} : { blocked })}
      onDecide={(d) => decided.push(d)}
    />,
  );
  const both = [...root.querySelectorAll<HTMLButtonElement>(".approval-actions button")];
  expect(both).toHaveLength(2);
  for (const b of both) {
    expect([b.disabled, b.hasAttribute("disabled"), b.getAttribute("aria-disabled")]).toEqual([
      true,
      true,
      null,
    ]);
    b.focus();
    await pressEveryWay(b);
  }
  expect(decided).toEqual([]);
});

test("P4: after a drop, the other decision is off to every press; the same one still goes", async () => {
  const decided: string[] = [];
  const { root } = await render(
    <ApprovalCard
      card={card({ lost: true, choice: "denied" })}
      localNow={undefined}
      onDecide={(d) => decided.push(d)}
    />,
  );
  await pressEveryWay(button(root, APPROVE));
  expect(decided).toEqual([]);
  await act(async () => button(root, DENY).click());
  expect(decided).toEqual(["denied"]);
});

test("P4: no single key decides: not on the card, its text, the page or a focused button", async () => {
  const decided: string[] = [];
  const { root } = await render(
    <ApprovalCard card={card()} localNow={undefined} onDecide={(d) => decided.push(d)} />,
  );
  const card_ = root.querySelector(".approval-card") as HTMLElement;
  const places = [
    card_,
    root.querySelector("ol.argv code") as HTMLElement,
    root.querySelector(".approval-grid") as HTMLElement,
    document.body,
  ];
  const keys = ["Enter", " ", "y", "Y", "n", "N", "a", "A", "d", "D", "Escape", "Delete"];
  await act(async () => {
    for (const at of places)
      for (const key of keys)
        for (const type of ["keydown", "keypress", "keyup"])
          at.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true }));
    for (const key of keys)
      window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
  // Letters on the buttons themselves are not a way either; only Enter and Space press one.
  await act(async () => {
    for (const b of root.querySelectorAll("button"))
      for (const key of ["y", "n", "a", "d"])
        b.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  expect(decided).toEqual([]);
});

test("P4: the order in the page is deny, then approve; the focus is deny's, never approve's", async () => {
  const { root } = await render(
    <ApprovalCard card={card()} localNow={undefined} onDecide={() => undefined} />,
  );
  const [first, second] = [...root.querySelectorAll<HTMLButtonElement>(".approval-actions button")];
  expect(first?.compareDocumentPosition(second as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect([first?.className.includes("sg-btn-danger"), first?.textContent]).toEqual([true, DENY]);
  expect(document.activeElement).toBe(first);
  expect(document.activeElement).not.toBe(second);
});

test("P4: named again (focus false, then true), the card gives deny the focus; typing keeps it", async () => {
  const view = (focus: boolean) => (
    <ApprovalCard card={card()} focus={focus} localNow={undefined} onDecide={() => undefined} />
  );
  const { root, rerender } = await render(view(false));
  const elsewhere = document.body.appendChild(document.createElement("button"));
  elsewhere.focus();
  await rerender(view(true));
  expect(document.activeElement).toBe(button(root, DENY));
  // The owner typing in the composer: a card named then does not take the focus from it.
  await rerender(view(false));
  const form = document.body.appendChild(document.createElement("form"));
  form.className = "composer";
  const area = form.appendChild(document.createElement("textarea"));
  area.focus();
  await rerender(view(true));
  expect(document.activeElement).toBe(area);
});

test("P4: writing outside: the approve button says so in the warning colour", async () => {
  const { root } = await render(
    <ApprovalCard card={card()} localNow={undefined} onDecide={() => undefined} />,
  );
  const approve = button(root, APPROVE);
  expect(approve.className).toContain("sg-btn-warn-action");
  expect(approve.className).not.toContain("sg-btn-approve");
});

test.each<[string, NonNullable<Card["resolved"]>]>([
  ["approved", { state: "approved", here: true }],
  ["denied", { state: "denied", here: true }],
  ["expired", { state: "expired", here: true }],
  ["cancelled", { state: "cancelled", here: true }],
  ["decided on another device", { state: "approved", here: false, source: "other_device" }],
])("P4: %s: no button, only the result", async (_, resolved) => {
  const decided: string[] = [];
  const { root } = await render(
    <ApprovalCard
      card={card({ resolved })}
      localNow={undefined}
      onDecide={(d) => decided.push(d)}
    />,
  );
  expect(root.querySelectorAll("button")).toHaveLength(0);
  expect(root.querySelector(".approval-actions")).toBeNull();
  expect(root.querySelector(".approval-foot .compaction-meta")?.textContent).not.toBe("");
  expect(decided).toEqual([]);
});

test("P4: the buttons are Base UI's (data-slot), drawn by the prototype's classes, no style", async () => {
  const jump: string[] = [];
  const { root } = await render(
    <ApprovalCard
      card={card()}
      localNow={undefined}
      onDecide={() => undefined}
      origin={{
        title: "別的對話",
        detail: "c-1",
        onJump: () => jump.push("jump"),
      }}
    />,
  );
  const all = [...root.querySelectorAll<HTMLButtonElement>("button:not(.approval-details-toggle)")];
  expect(all.map((b) => [b.textContent, b.dataset["slot"], b.type])).toEqual([
    ["跳至該對話", "button", "button"],
    [DENY, "button", "button"],
    [APPROVE, "button", "button"],
  ]);
  for (const b of all) expect(b.className).toMatch(/(^| )sg-btn( |$)/);
  expect(root.querySelector("[style], style")).toBeNull();
  await act(async () => button(root, "跳至該對話").click());
  expect(jump).toEqual(["jump"]);
});

test("behind the pager, a decided card's bar: × (關閉) left of 跳至該對話, Base UI's, no style", async () => {
  const jump: string[] = [];
  const { root } = await render(
    <ApprovalCard
      card={card({ resolved: { state: "approved", here: true } })}
      localNow={undefined}
      onDecide={() => undefined}
      origin={{
        title: "別的對話",
        detail: "c-1",
        paged: true,
        onJump: () => jump.push("jump"),
        onDismiss: () => jump.push("close"),
      }}
    />,
  );
  const bar = [...root.querySelectorAll<HTMLButtonElement>(".approval-origin-bar button")];
  expect(
    bar.map((b) => [b.getAttribute("aria-label") ?? b.textContent, b.dataset["slot"]]),
  ).toEqual([
    ["關閉", "button"],
    ["跳至該對話", "button"],
  ]);
  for (const b of bar) expect(b.className).toMatch(/(^| )sg-btn( |$)/);
  expect(root.querySelector("[style], style")).toBeNull();
  for (const b of bar) await act(async () => b.click());
  expect(jump).toEqual(["close", "jump"]);
});

test("P4: after a drop with approve chosen, deny is off to every press; approve still goes", async () => {
  const decided: string[] = [];
  const { root } = await render(
    <ApprovalCard
      card={card({ lost: true, choice: "approved" })}
      localNow={undefined}
      onDecide={(d) => decided.push(d)}
    />,
  );
  const deny = button(root, DENY);
  expect([deny.disabled, deny.getAttribute("aria-disabled")]).toEqual([true, null]);
  await pressEveryWay(deny);
  expect(decided).toEqual([]);
  await act(async () => button(root, APPROVE).click());
  expect(decided).toEqual(["approved"]);
});

test("M5: with the script's card line the title is this call, said so; the summary stays in 細節", async () => {
  const doing = {
    ...approval,
    actionText: "記帳：午餐 128 元（Assets:TW:Cash → Expenses:Food:Lunch）",
  };
  const { root } = await render(
    <ApprovalCard
      card={card({ approval: doing })}
      localNow={1_800_000_000_000}
      onDecide={() => undefined}
    />,
  );
  expect(root.querySelector(".approval-title")?.textContent).toBe(doing.actionText);
  expect(root.querySelector(".approval-title-label")?.textContent).toBe("本次動作");
  expect(root.querySelector(".approval-purpose-text")?.textContent).toBe("推播一則通知");
  expect(announceText(doing)).toBe(
    `需要核准：${doing.actionText}：執行腳本 push，影響寫外部，連線 api.example.com、任意主機。預設焦點在拒絕按鈕。`,
  );
});

test("M5: a hidden character in the card line shows as its code", async () => {
  const doing = { ...approval, actionText: "記帳：午́餐" };
  const { root } = await render(
    <ApprovalCard
      card={card({ approval: doing })}
      localNow={1_800_000_000_000}
      onDecide={() => undefined}
    />,
  );
  expect(root.querySelector(".approval-title")?.textContent).toBe("記帳：午\\u0301餐");
});

test("M5: a card with no line (an older local end, or no line for it) is as before", async () => {
  const { root } = await render(
    <ApprovalCard card={card()} localNow={1_800_000_000_000} onDecide={() => undefined} />,
  );
  expect(root.querySelector(".approval-title")?.textContent).toBe("推播一則通知");
  expect(root.querySelector(".approval-title-label")?.textContent).toBe("腳本說明");
  expect(announceText(approval)).toMatch(/^需要核准：執行腳本 push，/);
});

const mcpApproval: Extract<WireApproval, { action: "mcp_call" }> = {
  approvalId: "01a1fd71-be41-71e7-809a-4bb1e56800bb",
  conv: "conv-1",
  hash: "fedcba9876543210".repeat(4),
  action: "mcp_call",
  server: "search",
  serverUrl: "https://mcp.example.com/mcp",
  tool: "delete_page",
  title: "刪除頁面",
  description: "Deletes a page <b>forever</b>.",
  arguments: '{"id":"p-1","note":"<script>x</script>"}',
  reasons: ["destructive", "not_read_only"],
  toolsSha256: "1".repeat(64),
  pinnedSha256: "1".repeat(64),
  expiresAt: 1_800_000_600_000,
};

test("M4 D10.7: an MCP card shows the server and tool, the URL, each reason, the description and the arguments whole", async () => {
  const decided: string[] = [];
  const { root } = await render(
    <ApprovalCard
      card={{ approval: mcpApproval }}
      localNow={1_800_000_000_000}
      onDecide={(d) => decided.push(d)}
    />,
  );
  expect(root.querySelector("article")?.getAttribute("aria-label")).toBe("MCP 工具呼叫核准卡");
  expect(root.querySelector(".approval-title")?.textContent).toBe("呼叫 MCP 工具");
  expect(root.querySelector(".approval-title-label")).toBeNull();
  expect(root.querySelector(".approval-subtitle")?.textContent).toBe(
    "search/delete_page（刪除頁面）",
  );
  const values = [...root.querySelectorAll(".approval-field-val")].map((d) => d.textContent);
  expect(values).toEqual(["search / delete_page", "刪除頁面", "https://mcp.example.com/mcp"]);
  expect([...root.querySelectorAll(".approval-reasons li")].map((li) => li.textContent)).toEqual([
    "工具標示會刪改資料",
    "工具沒有標示唯讀",
  ]);
  // The server's words and the arguments are text, never markup.
  expect(root.querySelector(".approval-purpose-text")?.textContent).toBe(
    "Deletes a page <b>forever</b>.",
  );
  expect(root.querySelector("b")).toBeNull();
  const pre = root.querySelector("pre.approval-mcp-args");
  expect(pre?.textContent).toBe(mcpApproval.arguments);
  expect(root.querySelector("script")).toBeNull();
  // Nothing behind 細節, no script fields.
  expect(root.querySelector(".approval-details-toggle")).toBeNull();
  expect(root.querySelector(".approval-risk")?.textContent).toBe("高風險");
  const approve = button(root, "確認核准呼叫");
  await act(async () => approve.click());
  expect(decided).toEqual(["approved"]);
});

test("M4 D10.7: an MCP card that only does not say it reads is medium, approved plainly; long arguments are not cut", async () => {
  const long = JSON.stringify({ q: "x".repeat(5000) });
  const { root } = await render(
    <ApprovalCard
      card={{ approval: { ...mcpApproval, reasons: ["not_read_only"], arguments: long } }}
      localNow={undefined}
      onDecide={() => undefined}
    />,
  );
  expect(root.querySelector(".approval-risk")?.textContent).toBe("中風險");
  expect(button(root, "核准呼叫").className).toContain("sg-btn-approve");
  expect(root.querySelector("pre.approval-mcp-args")?.textContent).toBe(long);
});

test("M4 D10.7: the announcement names the MCP call and its reasons", () => {
  expect(announceText(mcpApproval)).toBe(
    "需要核准：呼叫 MCP 工具 search/delete_page，工具標示會刪改資料、工具沒有標示唯讀。預設焦點在拒絕按鈕。",
  );
});
