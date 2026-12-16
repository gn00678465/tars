// @vitest-environment jsdom
import type { WireApproval } from "@tars/protocol";
import { act, type ComponentProps } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { button, render } from "../render.ts";
import type { Card } from "../state.ts";
import { frame, press } from "../testing.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";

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

type Props = ComponentProps<typeof ApprovalCard>;
/** The card as the dock draws it on a phone, with what a test does not set. */
const view = (over: Partial<Props> = {}) => (
  <ApprovalCard card={card()} localNow={undefined} onDecide={() => undefined} phone {...over} />
);

/** Shown: not inside anything hidden, nor hidden from a screen reader. */
const shown = (e: Element | null) =>
  e !== null && e.closest("[hidden]") === null && e.closest("[aria-hidden='true']") === null;

const DENY = "拒絕（預設）";
const ALLOW = "允許一次";
const CARET = "展開更多允許選項";
const caret = (root: HTMLElement) =>
  root.querySelector<HTMLButtonElement>(`[aria-label="${CARET}"]`);

test("the head: 本次動作, the title, script @ version; the risk and 待核准 on the right", async () => {
  const { root } = await render(view({ localNow: 1_800_000_000_000 }));
  // The title is the script's summary here: it says whose words they are.
  expect(root.querySelector(".chead .label")?.textContent).toBe("腳本說明");
  expect(root.querySelector(".ctitle")?.textContent).toBe("執行腳本：推播一則通知");
  expect(root.querySelector(".csub")?.textContent).toBe("push @ v1");
  const tags = [...(root.querySelector(".tags")?.children ?? [])];
  expect(tags.map((t) => [t.className, t.textContent])).toEqual([
    ["risk hi", "高風險"],
    ["tag wait", "待核准"],
  ]);
  // The argv's markup stays text: no element was made from it.
  expect(root.querySelector("script")).toBeNull();
});

test("細節 open: purpose, argv, then the four attributes the owner approved and the keyboard note", async () => {
  const { root } = await render(view());
  await act(async () => button(root, "細節").click());
  expect([...root.querySelectorAll(".details h4")].map((h) => h.textContent)).toEqual([
    "目的（入庫時的腳本說明）",
    "這次 TARS 要帶的參數（純文字原樣顯示）",
    "入庫時你核可過的腳本屬性",
  ]);
  expect(root.querySelector(".purpose-text")?.textContent).toBe("推播一則通知");
  expect(args(root)).toEqual(['"--text"', '"<script>alert(1)</script>"']);
  const grid = root.querySelector("dl.grid") as HTMLElement;
  expect([...grid.querySelectorAll("dt")].map((d) => d.textContent)).toEqual([
    "對象與版本",
    "影響範圍",
    "連線對象",
    "用到的金鑰",
  ]);
  expect([...grid.querySelectorAll("dd")].map((d) => d.textContent)).toEqual([
    "push @ v1",
    "寫外部（高風險）",
    "api.example.com、任意主機（*）",
    "bark",
  ]);
  expect(grid.querySelectorAll("dd")[1]?.className).toBe("t-warn");
  // After the attributes, as the prototype's end of the scroll.
  expect(root.querySelector(".details")?.lastElementChild?.textContent).toBe(
    "無單鍵快捷鍵 · 預設焦點在拒絕",
  );
});

test("closed 細節: the summary line still says effect, target and secret, as text read whole", async () => {
  const { root } = await render(view());
  const summary = root.querySelector(".sum");
  expect(shown(summary)).toBe(true);
  expect(summary?.querySelector("[aria-hidden]")).toBeNull();
  expect(summary?.textContent).toBe("寫外部 · 目標 api.example.com 任意主機（*） · 金鑰 bark");
  expect(summary?.querySelector(".tag")?.className).toBe("tag w");
  expect(
    [...(summary?.querySelectorAll(".target-pill") ?? [])].map((p) => [p.className, p.textContent]),
  ).toEqual([
    ["target-pill", "api.example.com"],
    ["target-pill any", "任意主機（*）"],
  ]);
  expect(shown(root.querySelector("dl.grid"))).toBe(false);
});

test("owner's accepted risk: the argv is behind 細節, closed at first: not shown, not in the tab order", async () => {
  const { root } = await render(view());
  const argv = root.querySelector("ol.argv");
  expect(shown(argv)).toBe(false);
  expect(argv?.closest("[hidden]")).not.toBeNull();
  await act(async () => button(root, "細節").click());
  expect(shown(root.querySelector("ol.argv"))).toBe(true);
  expect(args(root)).toEqual(['"--text"', '"<script>alert(1)</script>"']);
});

test("opened stays open while the card re-renders; another card in its place starts closed", async () => {
  const at = (approvalId: string, localNow: number) =>
    view({ card: card({ approval: { ...approval, approvalId } }), localNow });
  const { root, rerender } = await render(at("a1", 1_800_000_000_000));
  await act(async () => button(root, "細節").click());
  await rerender(at("a1", 1_800_000_001_000));
  expect(button(root, "細節").getAttribute("aria-expanded")).toBe("true");
  await rerender(at("a2", 1_800_000_002_000));
  expect(button(root, "細節").getAttribute("aria-expanded")).toBe("false");
  expect(shown(root.querySelector("ol.argv"))).toBe(false);
});

test("細節 is a disclosure above the buttons: closed, its content is out of the tab order", async () => {
  const { root } = await render(view());
  const toggle = button(root, "細節");
  const body = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
  expect([toggle.getAttribute("aria-expanded"), body?.hidden]).toEqual(["false", true]);
  const actions = root.querySelector(".btns") as HTMLElement;
  expect(toggle.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await act(async () => toggle.click());
  expect([toggle.getAttribute("aria-expanded"), body?.hidden]).toEqual(["true", false]);
  await act(async () => toggle.click());
  expect(body?.hidden).toBe(true);
});

test("the body scrolls in a bounded height: until its end, it is marked to fade out", async () => {
  const { root } = await render(view());
  const body = root.querySelector(".cbody") as HTMLElement;
  // jsdom lays nothing out: everything fits, so the end is reached.
  expect(body.className).toBe("cbody at-end");
  Object.defineProperty(body, "scrollHeight", { configurable: true, value: 900 });
  Object.defineProperty(body, "clientHeight", { configurable: true, value: 300 });
  await act(async () => body.dispatchEvent(new Event("scroll")));
  expect(body.className).toBe("cbody");
  body.scrollTop = 600;
  await act(async () => body.dispatchEvent(new Event("scroll")));
  expect(body.className).toBe("cbody at-end");
});

test("the risk badge says its level in words, beside the dot", async () => {
  const level = async (over: Partial<ScriptApproval>) => {
    document.body.innerHTML = "";
    const { root } = await render(view({ card: card({ approval: { ...approval, ...over } }) }));
    const badge = root.querySelector(".tags .risk");
    return [badge?.className, badge?.textContent, shown(badge)];
  };
  expect(await level({})).toEqual(["risk hi", "高風險", true]);
  const local = { effects: "local-write", secret: null, domains: [] };
  expect(await level(local)).toEqual(["risk", "中風險", true]);
  expect(await level({ ...local, effects: "read-only" })).toEqual(["risk lo", "低風險", true]);
});

test("M5 story 4: a script's summary is untrusted text: markup stays text, the unseen shows", async () => {
  const summary = "<b>推播</b>\u202e一則\u200b通知<img src=x>";
  const { root } = await render(view({ card: card({ approval: { ...approval, summary } }) }));
  const spelled = "<b>推播</b>\\u202e一則\\u200b通知<img src=x>";
  expect(root.querySelector(".purpose-text")?.textContent).toBe(spelled);
  expect(root.querySelector(".ctitle")?.textContent).toBe(`執行腳本：${spelled}`);
  expect(root.querySelector(".chead b, .chead img, .purpose b, .purpose img")).toBeNull();
});

test("M5 story 4: no summary, no purpose line; nothing is made up", async () => {
  const { root } = await render(view({ card: card({ approval: { ...approval, summary: " " } }) }));
  expect(root.querySelector(".purpose")).toBeNull();
  expect(root.textContent).not.toContain("目的");
  expect(root.querySelector(".ctitle")?.textContent).toBe("執行腳本 push");
  expect(root.querySelector(".chead .label")?.textContent).toBe("本次動作");
  expect(args(root)).toEqual(['"--text"', '"<script>alert(1)</script>"']);
});

test("no secret and no domains: the target says 不連線, the attributes 無", async () => {
  const { root } = await render(
    view({ card: { approval: { ...approval, secret: null, domains: [] } } }),
  );
  const values = [...root.querySelectorAll("dl.grid dd")].map((d) => d.textContent);
  expect(values.slice(2)).toEqual(["無", "無"]);
  expect(root.querySelector(".sum")?.textContent).toBe("寫外部 · 目標 不連線");
  expect(root.textContent).not.toContain("剩");
});

test("deny has the focus, and comes first; with no allowConversation there is no caret", async () => {
  const { root } = await render(view());
  expect(document.activeElement).toBe(button(root, DENY));
  expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
    "細節",
    DENY,
    ALLOW,
  ]);
});

test("a read-only script's approve is the plain one, not the warning colour", async () => {
  const { root } = await render(
    view({ card: card({ approval: { ...approval, effects: "read-only" } }) }),
  );
  expect(button(root, ALLOW).closest(".split")?.className).toBe("split");
});

test("a click decides; while deciding both buttons are off and say so", async () => {
  const decided: unknown[] = [];
  const { root, rerender } = await render(view({ onDecide: (...d) => decided.push(d) }));
  await act(async () => button(root, ALLOW).click());
  expect(decided).toEqual([["approved", undefined]]);
  await rerender(view({ card: card({ deciding: "m1" }), onDecide: (...d) => decided.push(d) }));
  expect(button(root, "等待本機回應…").disabled).toBe(true);
  expect(button(root, DENY).disabled).toBe(true);
  expect(root.querySelector(".tags .tag")?.textContent).toBe("送出決定中…");
});

test("each argument on its own: where one ends is visible", async () => {
  const one = await render(
    view({
      card: card({ approval: { ...approval, argv: ["send", "--to", "alice --amount 100"] } }),
    }),
  );
  const many = await render(
    view({
      card: card({ approval: { ...approval, argv: ["send", "--to", "alice", "--amount", "100"] } }),
    }),
  );
  expect(args(one.root)).toEqual(['"send"', '"--to"', '"alice --amount 100"']);
  expect(args(many.root)).toEqual(['"send"', '"--to"', '"alice"', '"--amount"', '"100"']);
});

test("empty, blank and invisible characters are spelled out", async () => {
  const argv = [
    "",
    " ",
    "a\nb",
    'say "hi"',
    "x\u200by",
    "\u202eevil",
    "\u00a0",
    "\u0085",
    "\u{e0041}",
  ];
  const { root } = await render(view({ card: card({ approval: { ...approval, argv } }) }));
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
  const argv = [
    "\u00e9",
    "e\u0301",
    "\u2764",
    "\u2764\ufe0f",
    "a\u1ab0\u1dc0\u20d0\ufe20",
    "x\u{e0100}",
  ];
  const { root } = await render(view({ card: card({ approval: { ...approval, argv } }) }));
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
  const argv = [long, 'say "hi"', "C:\\dir\\file", "--"];
  const { root } = await render(view({ card: card({ approval: { ...approval, argv } }) }));
  expect(root.querySelector("ol.argv")?.children).toHaveLength(4);
  expect(args(root)).toEqual([`"${long}"`, '"say \\"hi\\""', '"C:\\\\dir\\\\file"', '"--"']);
});

test("offline: both buttons are off and the card says why", async () => {
  const { root } = await render(view({ blocked: "離線，無法送出決定" }));
  expect(button(root, DENY).disabled).toBe(true);
  expect(button(root, ALLOW).disabled).toBe(true);
  expect(button(root, ALLOW).closest(".split")?.className).toBe("split ext off");
  expect(root.textContent).toContain("離線，無法送出決定");
});

test("acked, waiting for the result: both buttons stay off", async () => {
  const { root } = await render(view({ card: card({ acked: true }) }));
  expect(button(root, DENY).disabled).toBe(true);
  expect(button(root, "等待結果…").disabled).toBe(true);
});

test("a card told not to take the focus leaves it where it is", async () => {
  const { root } = await render(view({ focus: false }));
  expect(document.activeElement).not.toBe(button(root, DENY));
});

test("after a drop only the same decision can go again, and the card says why", async () => {
  const { root } = await render(
    view({
      card: card({
        lost: true,
        choice: "approved",
        error: "連線曾中斷，決定可能沒有送達；可以再按一次",
      }),
    }),
  );
  expect(button(root, DENY).disabled).toBe(true);
  expect(button(root, ALLOW).disabled).toBe(false);
  expect(root.textContent).toContain("你剛才選的是「允許」，連線中斷後沒有收到結果");
});

test("acked and no result for 15 s: the card says to reload, buttons still off", async () => {
  const at = (pageNow: number) =>
    render(view({ card: card({ acked: true, ackedAt: 1000 }), pageNow }));
  const early = await at(15_000);
  expect(early.root.textContent).not.toContain("還沒收到結果");
  early.unmount();
  const late = await at(16_001);
  expect(late.root.querySelector("[role=status]")?.textContent).toContain(
    "還沒收到結果。腳本可能已執行或已被拒絕，請重新整理頁面確認",
  );
  expect(button(late.root, DENY).disabled).toBe(true);
});

test("resolved, the moment before the dock drops it: no button decides", async () => {
  const decided: string[] = [];
  const { root } = await render(
    view({
      card: card({ resolved: { state: "approved", here: false, source: "other_device" } }),
      onDecide: (d) => decided.push(d),
    }),
  );
  for (const b of root.querySelectorAll<HTMLButtonElement>(".btns button")) {
    expect(b.disabled).toBe(true);
    await pressEveryWay(b);
  }
  expect(decided).toEqual([]);
});

test("without the page's clock: no countdown, the time it expires instead", async () => {
  const { root } = await render(view());
  expect(root.querySelector(".foot .left")).toBeNull();
  expect(root.querySelector(".foot")?.firstElementChild?.textContent).toMatch(/^到期 /);
  expect(root.querySelector("svg.prog")).toBeNull();
});

test("read-only and local-write are plain tags, without （高風險）", async () => {
  for (const [effects, text] of [
    ["read-only", "只讀"],
    ["local-write", "寫本機"],
  ] as const) {
    const { root, unmount } = await render(
      view({ card: card({ approval: { ...approval, effects } }), localNow: 1_800_000_000_000 }),
    );
    const tag = root.querySelector(".sum .tag") as HTMLElement;
    expect([tag.className, tag.textContent]).toEqual(["tag", text]);
    expect(root.querySelectorAll("dl.grid dd")[1]?.textContent).toBe(text);
    unmount();
  }
});

test("a region named as the prototype's", async () => {
  const { root } = await render(view());
  const region = root.querySelector("article") as HTMLElement;
  expect([region.getAttribute("role"), region.getAttribute("aria-label")]).toEqual([
    "region",
    "腳本執行核准卡",
  ]);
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
    view({
      card: card({ ...over, approval: { ...approval, allowConversation: true } }),
      ...(blocked === undefined ? {} : { blocked }),
      onDecide: (d) => decided.push(d),
    }),
  );
  const all = [...root.querySelectorAll<HTMLButtonElement>(".btns button")];
  expect(all).toHaveLength(3);
  for (const b of all) {
    expect([b.disabled, b.hasAttribute("disabled"), b.getAttribute("aria-disabled")]).toEqual([
      true,
      true,
      null,
    ]);
    b.focus();
    await pressEveryWay(b);
  }
  await frame();
  expect(document.querySelector("[role=menu]")).toBeNull();
  expect(decided).toEqual([]);
});

test("P4: after a drop, the other decision is off to every press; the same one still goes", async () => {
  const decided: string[] = [];
  const { root } = await render(
    view({ card: card({ lost: true, choice: "denied" }), onDecide: (d) => decided.push(d) }),
  );
  await pressEveryWay(button(root, ALLOW));
  expect(decided).toEqual([]);
  await act(async () => button(root, DENY).click());
  expect(decided).toEqual(["denied"]);
});

test("P4: after a drop with approve chosen, deny is off to every press; approve still goes", async () => {
  const decided: string[] = [];
  const { root } = await render(
    view({ card: card({ lost: true, choice: "approved" }), onDecide: (d) => decided.push(d) }),
  );
  const deny = button(root, DENY);
  expect([deny.disabled, deny.getAttribute("aria-disabled")]).toEqual([true, null]);
  await pressEveryWay(deny);
  expect(decided).toEqual([]);
  await act(async () => button(root, ALLOW).click());
  expect(decided).toEqual(["approved"]);
});

test("P4: a drop after 此對話皆允許 sends it again with its scope, and says so; the caret is off", async () => {
  const decided: unknown[] = [];
  const { root } = await render(
    view({
      card: card({
        approval: { ...approval, allowConversation: true },
        lost: true,
        choice: "approved",
        scope: "conversation",
      }),
      onDecide: (...d) => decided.push(d),
    }),
  );
  expect(caret(root)?.disabled).toBe(true);
  await act(async () => button(root, "此對話皆允許").click());
  expect(decided).toEqual([["approved", "conversation"]]);
});

test("P4: no single key decides: not on the card, its text, the page or a focused button", async () => {
  const decided: string[] = [];
  const { root } = await render(view({ onDecide: (d) => decided.push(d) }));
  const places = [
    root.querySelector("article") as HTMLElement,
    root.querySelector("ol.argv code") as HTMLElement,
    root.querySelector("dl.grid") as HTMLElement,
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
  const { root } = await render(view());
  const [first, second] = [...root.querySelectorAll<HTMLButtonElement>(".btns button")];
  expect(first?.compareDocumentPosition(second as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(first?.textContent).toBe(DENY);
  expect(document.activeElement).toBe(first);
  expect(document.activeElement).not.toBe(second);
});

test("P4: named again (focus false, then true), the card gives deny the focus; typing keeps it", async () => {
  const { root, rerender } = await render(view({ focus: false }));
  const elsewhere = document.body.appendChild(document.createElement("button"));
  elsewhere.focus();
  await rerender(view({ focus: true }));
  expect(document.activeElement).toBe(button(root, DENY));
  // The owner typing in the composer: a card named then does not take the focus from it.
  await rerender(view({ focus: false }));
  const form = document.body.appendChild(document.createElement("form"));
  form.className = "composer";
  const area = form.appendChild(document.createElement("textarea"));
  area.focus();
  await rerender(view({ focus: true }));
  expect(document.activeElement).toBe(area);
});

test("P4: writing outside: the approve button is in the warning colour", async () => {
  const { root } = await render(view());
  expect(button(root, ALLOW).closest(".split")?.className).toBe("split ext");
});

test("P4: the buttons are real buttons, drawn by classes, no style", async () => {
  const { root } = await render(
    view({ card: card({ approval: { ...approval, allowConversation: true } }) }),
  );
  const all = [...root.querySelectorAll<HTMLButtonElement>("button")];
  expect(all.map((b) => [b.textContent || b.getAttribute("aria-label"), b.type])).toEqual([
    ["細節", "button"],
    [DENY, "button"],
    [ALLOW, "button"],
    [CARET, "button"],
  ]);
  expect(root.querySelector("[style], style")).toBeNull();
});

test("M5: with the script's card line the title is this call, said so; the summary stays in 細節", async () => {
  const doing = {
    ...approval,
    actionText: "記帳：午餐 128 元（Assets:TW:Cash → Expenses:Food:Lunch）",
  };
  const { root } = await render(view({ card: card({ approval: doing }) }));
  expect(root.querySelector(".ctitle")?.textContent).toBe(`執行腳本：${doing.actionText}`);
  expect(root.querySelector(".chead .label")?.textContent).toBe("本次動作");
  expect(root.querySelector(".purpose-text")?.textContent).toBe("推播一則通知");
});

test("M5: a hidden character in the card line shows as its code", async () => {
  const doing = { ...approval, actionText: "記帳：午\u0301餐" };
  const { root } = await render(view({ card: card({ approval: doing }) }));
  expect(root.querySelector(".ctitle")?.textContent).toBe("執行腳本：記帳：午\\u0301餐");
});

// T118: the M5 card (mobile-03, desktop-01).

test("T118 (a): allowConversation: the caret opens 此對話皆允許, which approves with the conversation's scope", async () => {
  const decided: unknown[] = [];
  const { root } = await render(
    view({
      card: card({ approval: { ...approval, allowConversation: true } }),
      onDecide: (...d) => decided.push(d),
    }),
  );
  const open = caret(root) as HTMLButtonElement;
  expect(open.closest(".split")).not.toBeNull();
  await press(open);
  await frame();
  const item = document.querySelector<HTMLElement>("[role=menuitem]") as HTMLElement;
  expect(item.querySelector("b")?.textContent).toBe("此對話皆允許");
  expect(item.textContent).toBe("此對話皆允許僅限此對話同動作（危險操作除外）");
  await press(item);
  expect(decided).toEqual([["approved", "conversation"]]);
  // 允許一次 stays the one without a scope.
  await act(async () => button(root, ALLOW).click());
  expect(decided.at(-1)).toEqual(["approved", undefined]);
});

test("T118 (b): no allowConversation, no caret", async () => {
  const { root } = await render(view());
  expect(caret(root)).toBeNull();
  expect(root.textContent).not.toContain("此對話皆允許");
});

test("T118 (c): a dangerous subcommand has its tag in the summary", async () => {
  const plain = await render(view());
  expect(plain.root.textContent).not.toContain("危險子指令");
  const { root } = await render(
    view({ card: card({ approval: { ...approval, dangerous: true } }) }),
  );
  const tags = [...root.querySelectorAll(".sum .tag")].map((t) => [t.className, t.textContent]);
  expect(tags).toEqual([
    ["tag w", "寫外部"],
    ["tag w", "危險子指令"],
  ]);
});

test("T118 (d): the focus is on 拒絕（預設） when the card shows", async () => {
  const { root } = await render(
    view({ card: card({ approval: { ...approval, allowConversation: true } }) }),
  );
  expect(document.activeElement).toBe(button(root, DENY));
});

test("T118 (e): a phone's buttons share the width, a desktop's sit right: two classes", async () => {
  const phone = await render(view());
  const desk = await render(view({ phone: false, focus: false }));
  expect(phone.root.querySelector(".btns")?.className).toBe("btns phone");
  expect(desk.root.querySelector(".btns")?.className).toBe("btns desk");
});

test("T118 (f): the foot counts down as mm:ss and carries the short id and the sha's first 8", async () => {
  const { root } = await render(view({ localNow: approval.expiresAt - 576_000 }));
  const foot = root.querySelector(".foot") as HTMLElement;
  expect([...foot.children].map((c) => [c.className, c.textContent])).toEqual([
    ["left", "剩 09:36"],
    ["ids", "核准 #e56800aa · sha256: 01234567"],
  ]);
  // The bar's length is an SVG attribute (CSP: no style), 576 of the 600 s.
  expect(root.querySelector("svg.prog .prog-fill")?.getAttribute("width")).toBe("96.00");
});

test("a card's error is one warning line; the card can still be decided", async () => {
  const decided: unknown[] = [];
  const error = "沒有套用「此對話皆允許」，這張卡仍待核准。";
  const { root } = await render(
    view({
      card: card({ approval: { ...approval, allowConversation: true }, error }),
      onDecide: (...d) => decided.push(d),
    }),
  );
  const line = root.querySelector(".card-err");
  expect([line?.textContent, line?.getAttribute("role")]).toEqual([error, "alert"]);
  expect(caret(root)?.disabled).toBe(false);
  await act(async () => button(root, ALLOW).click());
  expect(decided).toEqual([["approved", undefined]]);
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

test("M4 D10.7: an MCP card: server · tool under the title; in 細節 the URL, each reason, the description and the arguments whole", async () => {
  const decided: string[] = [];
  const { root } = await render(
    view({
      card: { approval: mcpApproval },
      localNow: 1_800_000_000_000,
      onDecide: (d) => decided.push(d),
    }),
  );
  expect(root.querySelector("article")?.getAttribute("aria-label")).toBe("MCP 工具呼叫核准卡");
  expect(root.querySelector(".chead .label")?.textContent).toBe("本次動作");
  expect(root.querySelector(".ctitle")?.textContent).toBe("刪除頁面");
  expect(root.querySelector(".csub")?.textContent).toBe("search · delete_page");
  expect(root.querySelector(".sum")?.textContent).toBe(
    "寫外部 · 目標 mcp.example.com · 定義已驗證",
  );
  await act(async () => button(root, "細節").click());
  const values = [...root.querySelectorAll("dl.grid dd")].map((d) => d.textContent);
  expect(values).toEqual(["search / delete_page", "刪除頁面", "https://mcp.example.com/mcp"]);
  expect([...root.querySelectorAll(".reasons li")].map((li) => li.textContent)).toEqual([
    "工具標示會刪改資料",
    "工具沒有標示唯讀",
  ]);
  // The server's words and the arguments are text, never markup.
  expect(root.querySelector(".purpose-text")?.textContent).toBe("Deletes a page <b>forever</b>.");
  expect(root.querySelector(".details b")).toBeNull();
  expect(root.querySelector("pre.mcp-args")?.textContent).toBe(mcpApproval.arguments);
  expect(root.querySelector("script")).toBeNull();
  expect(root.querySelector(".tags .risk")?.textContent).toBe("高風險");
  expect(button(root, ALLOW).closest(".split")?.className).toBe("split ext");
  await act(async () => button(root, ALLOW).click());
  expect(decided).toEqual(["approved"]);
});

test("M4 D10.7: an MCP card that only does not say it reads is medium, approved plainly; long arguments are not cut", async () => {
  const long = JSON.stringify({ q: "x".repeat(5000) });
  const { root } = await render(
    view({ card: { approval: { ...mcpApproval, reasons: ["not_read_only"], arguments: long } } }),
  );
  expect(root.querySelector(".tags .risk")?.textContent).toBe("中風險");
  expect(button(root, ALLOW).closest(".split")?.className).toBe("split");
  expect(root.querySelector("pre.mcp-args")?.textContent).toBe(long);
});

test("M4 D10.7: a definition that left the pin is not said to be verified", async () => {
  const { title: _, ...untitled } = mcpApproval;
  const { root } = await render(
    view({ card: { approval: { ...untitled, reasons: ["changed"] } } }),
  );
  expect(root.querySelector(".ctitle")?.textContent).toBe("呼叫 MCP 工具");
  expect(root.querySelector(".sum")?.textContent).toBe("目標 mcp.example.com · 定義已變更");
  expect(root.textContent).not.toContain("定義已驗證");
});
