// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { button, render } from "../render.ts";
import { composerBlocked, initial, sendBusy, type State } from "../state.ts";
import { Composer } from "./Composer.tsx";
import { skillInvocationText } from "@tars/protocol";
import type { Builtin, Skill } from "./slash.ts";

afterEach(() => {
  document.body.innerHTML = "";
});

const ready: State = { ...initial, connection: "open", relay: { online: true } };

test.each<[string, State, string]>([
  ["offline", { ...ready, relay: { online: false } }, "本機端離線，暫時無法送出訊息。"],
  ["login expired", { ...ready, connection: "auth_expired" }, "登入已過期，請重新登入後再試。"],
  ["the page's connection down", { ...ready, connection: "offline" }, "連線中斷，正在重新連線"],
])("%s: off, with the reason", async (_, state, reason) => {
  const { root } = await render(
    <Composer
      blocked={composerBlocked(state)}
      busy={undefined}
      canAbort={false}
      error={undefined}
      skills={undefined}
      onSend={() => undefined}
      onAbort={() => undefined}
      onCommand={() => undefined}
    />,
  );
  expect(root.querySelector("textarea")?.disabled).toBe(true);
  expect(button(root, "送出").disabled).toBe(true);
  expect(root.textContent).toContain(reason);
});

test("ready: sends the text and clears it", async () => {
  const sent: string[] = [];
  const { root } = await render(
    <Composer
      blocked={composerBlocked(ready)}
      busy={undefined}
      canAbort={false}
      error={undefined}
      skills={undefined}
      onSend={(t) => sent.push(t)}
      onAbort={() => undefined}
      onCommand={() => undefined}
    />,
  );
  const area = root.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => {
    // Through the prototype's setter, as typing does: React ignores a value set on the element.
    // oxlint-disable-next-line typescript/unbound-method
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    set?.call(area, "嗨");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button(root, "送出").click());
  expect(sent).toEqual(["嗨"]);
  expect(area.value).toBe("");
});

test("a turn running: typing goes on; our own turn's button is 停止, another's says why", async () => {
  const sent: string[] = [];
  let aborted = 0;
  const running: State = { ...ready, turn: { state: "started" } };
  const at = (canAbort: boolean) =>
    render(
      <Composer
        blocked={composerBlocked(running)}
        busy={sendBusy(running)}
        canAbort={canAbort}
        error={undefined}
        skills={undefined}
        onSend={(t) => sent.push(t)}
        onAbort={() => void aborted++}
        onCommand={() => undefined}
      />,
    );
  const ours = await at(true);
  const area = ours.root.querySelector("textarea") as HTMLTextAreaElement;
  expect(area.disabled).toBe(false);
  expect(ours.root.querySelector(".composer .reason")).toBeNull();
  await act(async () => {
    // oxlint-disable-next-line typescript/unbound-method
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    set?.call(area, "下一則");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    area.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  // Not sent, not lost.
  expect([sent, area.value]).toEqual([[], "下一則"]);
  const stop = button(ours.root, "停止");
  // Round, as the send button it stands in for: its name is said in words, not by the icon.
  expect(stop.className).toBe("sg-btn sg-btn-danger composer-send");
  expect([stop.type, stop.textContent]).toEqual(["button", "停止"]);
  await act(async () => stop.click());
  expect(aborted).toBe(1);
  ours.unmount();
  const theirs = await at(false);
  expect(theirs.root.querySelector("textarea")?.disabled).toBe(false);
  expect(button(theirs.root, "送出").disabled).toBe(true);
  expect(theirs.root.querySelector(".composer .reason")?.textContent).toBe("回合進行中");
});

const SKILLS: Skill[] = [
  { name: "tars-mode", description: "依路由表執行入庫腳本", localOnly: false },
  { name: "socratic-tutor", description: "蘇格拉底提問", localOnly: false },
  { name: "memory", description: "寫入記憶", localOnly: true },
];

async function composer(skills: readonly Skill[] | undefined, builtins?: readonly Builtin[]) {
  const sent: string[] = [];
  const commands: string[] = [];
  const r = await render(
    <Composer
      blocked={undefined}
      busy={undefined}
      canAbort={false}
      error={undefined}
      skills={skills}
      onSend={(t) => sent.push(t)}
      onAbort={() => undefined}
      onCommand={(c, arg) => void commands.push(arg === "" ? c : `${c} ${arg}`)}
      {...(builtins === undefined ? {} : { builtins })}
    />,
  );
  const area = r.root.querySelector("textarea") as HTMLTextAreaElement;
  const type = (value: string) =>
    act(async () => {
      // oxlint-disable-next-line typescript/unbound-method
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      set?.call(area, value);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const key = (k: string) =>
    act(async () => {
      area.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
    });
  const options = () =>
    [...r.root.querySelectorAll<HTMLElement>("[role=option]")].map((o) => ({
      name: o.querySelector(".slash-cmd")?.textContent,
      selected: o.getAttribute("aria-selected") === "true",
      disabled: o.getAttribute("aria-disabled") === "true",
    }));
  return { ...r, sent, commands, area, type, key, options };
}

test("/ opens the menu: built-ins, the skills, local-only ones marked and not choosable", async () => {
  const c = await composer(SKILLS);
  await c.type("/");
  expect(c.area.getAttribute("aria-expanded")).toBe("true");
  expect(c.options()).toEqual([
    { name: "/model", selected: true, disabled: false },
    { name: "/new", selected: false, disabled: false },
    { name: "/cost", selected: false, disabled: false },
    { name: "/help", selected: false, disabled: false },
    { name: "/tars-mode", selected: false, disabled: false },
    { name: "/socratic-tutor", selected: false, disabled: false },
    { name: "/memory", selected: false, disabled: true },
  ]);
  expect(c.root.textContent).toContain("僅限本機");
  const title = (name: string) =>
    [...c.root.querySelectorAll<HTMLElement>("[role=option]")]
      .find((o) => o.querySelector(".slash-cmd")?.textContent === name)
      ?.getAttribute("title");
  expect(title("/memory")).toBe("此 skill 僅限在本機終端 tars claude 執行");
  expect(title("/new")).toBe("開啟新對話（模型與推理強度在輸入框選）");
  expect(c.root.querySelector(".slash-menu-foot")?.textContent).toContain(
    "共 7 項（往下捲動檢視 Skills 與本機限定）",
  );
  // No fake items: the terminal's /effort, /compact have nothing to run here yet; /wiki only
  // once the local end answered for its knowledge base.
  expect(c.root.textContent).not.toMatch(/\/(effort|compact|wiki)/);
});

test("no / button (M5 story 1): typing / opens the menu, a tap on an option fills it in, Enter sends", async () => {
  const c = await composer(SKILLS);
  expect(c.root.querySelector(".composer-toolbar-left button")).toBeNull();
  expect(c.root.querySelector(".composer-hint")?.textContent).toBe(
    "Enter 送出 · Shift+Enter 換行 · // 跳脫斜線",
  );
  await c.type("/");
  expect(c.root.querySelector("#slash-menu")).not.toBeNull();
  const option = [...c.root.querySelectorAll<HTMLElement>("[role=option]")].find(
    (o) => o.querySelector(".slash-cmd")?.textContent === "/tars-mode",
  ) as HTMLElement;
  await act(async () => option.click());
  expect(c.area.value).toBe("/tars-mode ");
  await c.type("/tars-mode 記一筆午餐 120");
  await c.key("Enter");
  expect(c.sent).toEqual([skillInvocationText("tars-mode", "記一筆午餐 120")]);
});

test("14-04, 14-05: all six built-ins once offered, each that takes words with what goes after it", async () => {
  const c = await composer(SKILLS, ["compact", "wiki", "model", "effort", "new", "cost", "help"]);
  await c.type("/");
  const rows = [...c.root.querySelectorAll<HTMLElement>("[role=option]")]
    .slice(0, 7)
    .map((o) => [
      o.querySelector(".slash-cmd")?.textContent,
      o.querySelector(".slash-args")?.textContent,
    ]);
  expect(rows).toEqual([
    ["/compact", "[焦點]"],
    ["/wiki", "[關鍵字]"],
    ["/model", undefined],
    ["/effort", "<等級>"],
    ["/new", undefined],
    ["/cost", undefined],
    ["/help", undefined],
  ]);
});

test("arrows skip the local-only one; Enter on a skill puts it in the box, then sends the terminal's wording", async () => {
  const c = await composer(SKILLS);
  await c.type("/");
  await c.key("ArrowUp");
  // Wrapped to the last choosable one, not /memory.
  expect(c.options().find((o) => o.selected)?.name).toBe("/socratic-tutor");
  await c.key("ArrowUp");
  await c.key("Enter");
  expect(c.area.value).toBe("/tars-mode ");
  expect(c.sent).toEqual([]);
  await c.type("/tars-mode 記一筆午餐 120");
  await c.key("Enter");
  expect(c.sent).toEqual([skillInvocationText("tars-mode", "記一筆午餐 120")]);
});

test("keys faster than renders: three downs in one go move three", async () => {
  const c = await composer(SKILLS);
  await c.type("/");
  await act(async () => {
    for (let i = 0; i < 3; i++)
      c.area.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  expect(c.options().find((o) => o.selected)?.name).toBe("/help");
});

test("typing filters; Esc closes; Tab on a built-in runs it", async () => {
  const c = await composer(SKILLS);
  await c.type("/cos");
  expect(c.options().map((o) => o.name)).toEqual(["/cost"]);
  await c.key("Escape");
  expect(c.area.getAttribute("aria-expanded")).toBe("false");
  // Typing again opens it again.
  await c.type("/cost");
  await c.key("Tab");
  expect(c.commands).toEqual(["cost"]);
  expect(c.area.value).toBe("");
  // /help lists everything: the menu opens on a bare /.
  await c.type("/help");
  await c.key("Enter");
  expect(c.area.value).toBe("/");
  expect(c.options()).toHaveLength(7);
});

test("/wiki, once offered: picking it leaves it to type the keywords; Enter runs it with them", async () => {
  const c = await composer(SKILLS, ["wiki", "new", "cost", "help"]);
  await c.type("/wi");
  expect(c.options().map((o) => o.name)).toEqual(["/wiki"]);
  await c.key("Enter");
  expect(c.area.value).toBe("/wiki ");
  expect(c.commands).toEqual([]);
  await c.type("/wiki 備份腳本");
  await c.key("Enter");
  expect(c.commands).toEqual(["wiki 備份腳本"]);
  await c.type("/wiki");
  await c.key("Tab");
  await c.type("/wiki");
  await act(async () => c.root.querySelector("form")?.requestSubmit());
  expect(c.commands).toEqual(["wiki 備份腳本", "wiki"]);
});

test("a press outside the menu closes it; one on the text box or the menu does not", async () => {
  const c = await composer(SKILLS);
  const press = (el: Element) =>
    act(async () => void el.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  await c.type("/");
  await press(c.area);
  await press(c.root.querySelector(".slash-menu-foot") as Element);
  expect(c.area.getAttribute("aria-expanded")).toBe("true");
  await press(document.body);
  expect(c.area.getAttribute("aria-expanded")).toBe("false");
  expect(c.area.value).toBe("/");
});

test("a local-only skill or an unknown name sends nothing and says why; // sends one slash", async () => {
  const c = await composer(SKILLS);
  await c.type("/memory 記住這個");
  await c.key("Enter");
  expect(c.sent).toEqual([]);
  expect(c.root.querySelector("[role=alert]")?.textContent).toBe(
    "/memory 僅限在本機終端 tars claude 執行。",
  );
  await c.type("/nope x");
  await c.key("Enter");
  expect(c.root.querySelector("[role=alert]")?.textContent).toBe(
    "不認得的指令「/nope」。輸入 / 查看可用指令與 skills，或以 // 開頭送出一般文字。",
  );
  await c.type("//etc/hosts 是什麼");
  await c.key("Enter");
  expect(c.sent).toEqual(["/etc/hosts 是什麼"]);
});

test("a local end that sends no skill list: a slash line is a plain message", async () => {
  const c = await composer(undefined);
  await c.type("/whatever x");
  await c.key("Enter");
  expect(c.sent).toEqual(["/whatever x"]);
});

test("C4: a message over TEXT_BYTES (UTF-8) is not sent; the error gives the limit and its size", async () => {
  const sent: string[] = [];
  const { root } = await render(
    <Composer
      blocked={composerBlocked(ready)}
      busy={undefined}
      canAbort={false}
      error={undefined}
      skills={undefined}
      onSend={(t) => sent.push(t)}
      onAbort={() => undefined}
      onCommand={() => undefined}
    />,
  );
  const area = root.querySelector("textarea") as HTMLTextAreaElement;
  const type = async (v: string) =>
    act(async () => {
      // oxlint-disable-next-line typescript/unbound-method
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      set?.call(area, v);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  // 33,334 characters of three bytes each: under the limit in characters, over it in bytes.
  await type("字".repeat(33_334));
  await act(async () => button(root, "送出").click());
  expect(sent).toEqual([]);
  expect(root.querySelector(".composer-inline-err")?.textContent).toBe(
    "訊息超過上限（100,000 位元組），目前 100,002 位元組。請縮短內容，或改放進允許的本機檔案再請 TARS 讀取。",
  );
  expect(area.value).toHaveLength(33_334);
  await type("字".repeat(33_333));
  await act(async () => button(root, "送出").click());
  expect(sent).toHaveLength(1);
});

/** A ready composer, typed into and keyed as the owner does; what it sent and said. */
async function typing(extra: { focus?: number } = {}) {
  const sent: string[] = [];
  const drafts: boolean[] = [];
  const view = (focus?: number) => (
    <Composer
      {...(focus === undefined ? {} : { focus })}
      blocked={undefined}
      busy={undefined}
      canAbort={false}
      error={undefined}
      skills={[]}
      onSend={(t) => sent.push(t)}
      onAbort={() => undefined}
      onCommand={() => undefined}
      onDraft={(d) => drafts.push(d)}
    />
  );
  const r = await render(view(extra.focus));
  const area = r.root.querySelector("textarea") as HTMLTextAreaElement;
  const type = (value: string) =>
    act(async () => {
      // oxlint-disable-next-line typescript/unbound-method
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      set?.call(area, value);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const key = (init: KeyboardEventInit) =>
    act(async () => {
      area.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
      );
    });
  return { ...r, area, type, key, sent, drafts, view };
}

// Beautiful UI's prompt bar sends on the Enter that picks an IME word; this one never did.
test("P3c: Enter while an IME composes sends nothing: isComposing, and Safari's keyCode 229 after compositionend", async () => {
  const c = await typing();
  await c.type("ㄋㄧˇ");
  await act(async () => {
    c.area.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  });
  await c.key({ key: "Enter", isComposing: true });
  expect(c.sent).toEqual([]);
  await act(async () => {
    c.area.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你" }));
  });
  await c.type("你");
  // Safari: the Enter that ended it comes now, not composing, as key 229.
  await c.key({ key: "Enter", keyCode: 229 });
  expect(c.sent).toEqual([]);
  expect(c.area.value).toBe("你");
  await c.key({ key: "Enter" });
  expect(c.sent).toEqual(["你"]);
});

test("P3c: an IME's Enter in the / menu picks nothing", async () => {
  const c = await typing();
  await c.type("/");
  const shown = () => c.root.querySelector("#slash-menu") !== null;
  expect(shown()).toBe(true);
  await c.key({ key: "Enter", isComposing: true });
  await c.key({ key: "Enter", keyCode: 229 });
  expect([shown(), c.area.value, c.sent]).toEqual([true, "/", []]);
});

test("P3c: Shift+Enter is a new line, not a send; Enter keeps the focus in the box", async () => {
  const c = await typing();
  c.area.focus();
  await c.type("第一行");
  await c.key({ key: "Enter", shiftKey: true });
  expect(c.sent).toEqual([]);
  await c.type("第一行\n第二行");
  await c.key({ key: "Enter" });
  expect(c.sent).toEqual(["第一行\n第二行"]);
  expect(document.activeElement).toBe(c.area);
});

test("P3c: each new focus number gives the box the focus; the same one again does not", async () => {
  const c = await typing({ focus: 0 });
  const other = document.body.appendChild(document.createElement("button"));
  other.focus();
  await c.rerender(c.view(1));
  expect(document.activeElement).toBe(c.area);
  other.focus();
  await c.rerender(c.view(1));
  expect(document.activeElement).toBe(other);
});

test("P3c: onDraft says when there is unsent text, and when it went", async () => {
  const c = await typing();
  expect(c.drafts).toEqual([false]);
  await c.type("還沒送");
  await c.type("還沒送出");
  await c.key({ key: "Enter" });
  expect(c.drafts).toEqual([false, true, false]);
});

test("P3c: shadcn's Input Group: the box, the text that grows with its lines, the toolbar under it; no style", async () => {
  const c = await typing();
  const group = c.root.querySelector(".composer-box") as HTMLElement;
  expect(group.dataset["slot"]).toBe("input-group");
  expect(c.area.dataset["slot"]).toBe("input-group-control");
  expect(c.area.parentElement).toBe(group);
  // Grows with its text up to styles.css's 180px; rows stays for a browser without field-sizing.
  expect(c.area.className).toContain("field-sizing-content");
  expect(c.area.getAttribute("rows")).toBe("2");
  const bar = group.querySelector(".composer-toolbar") as HTMLElement;
  expect([bar.dataset["slot"], bar.dataset["align"]]).toEqual(["input-group-addon", "block-end"]);
  expect(c.area.getAttribute("role")).toBe("combobox");
  expect(c.root.querySelector("[style], style")).toBeNull();
  await c.type("/");
  expect(c.root.querySelector("[style], style")).toBeNull();
});
