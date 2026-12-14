// @vitest-environment jsdom
import { act, type ComponentProps, useCallback, useState, useSyncExternalStore } from "react";
import { afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import { button, render } from "../render.ts";
import { composerBlocked, initial, runBusy, type State } from "../state.ts";
import { Composer, type ComposerVoice } from "./Composer.tsx";
import { PROTOCOL_VERSION, skillInvocationText } from "@tars/protocol";
import type { Builtin, Skill } from "./slash.ts";
import type { ServerMessage } from "@tars/protocol";
import { installFakeAudio } from "../voice/fake-audio.ts";
import { LISTENING, STOPPING } from "../voice/text.ts";
import {
  type DraftEvent,
  type Drafts,
  NEW_SLOT,
  noDrafts,
  onScreen,
  reduceDrafts,
  renamed,
  type Screen,
} from "../voice/drafts.ts";

type Move =
  | { readonly kind: "move"; readonly slot: string }
  | { readonly kind: "rename"; readonly to: string }
  | { readonly kind: "live"; readonly on: boolean }
  | { readonly kind: "draft"; readonly e: DraftEvent };
interface Held {
  readonly drafts: Drafts;
  readonly at: Screen;
  readonly live: boolean;
}
const hold = (h: Held, m: Move): Held => {
  const next =
    m.kind === "draft"
      ? { ...h, drafts: reduceDrafts(h.drafts, h.at, m.e) }
      : m.kind === "move"
        ? { ...h, at: { ...h.at, slot: m.slot, visit: h.at.visit + 1 } }
        : m.kind === "live"
          ? { ...h, live: m.on }
          : { ...h, drafts: renamed(h.drafts, m.to), at: { ...h.at, slot: m.to } };
  return { ...next, drafts: onScreen(next.drafts, next.at) };
};

/**
 * The composer with its drafts held as App holds them (state.ts, arrivals.ts): a move or the
 * connection is an event too, reduced when it comes, and the voice is told of each one.
 */
function Drafted({
  moves,
  slot = NEW_SLOT,
  voice,
  ...props
}: Omit<ComponentProps<typeof Composer>, "draft" | "voice"> & {
  moves?: { current?: (m: Move) => void };
  slot?: string;
  voice?: Omit<ComposerVoice, "state">;
}) {
  const [store] = useState(() => {
    let h: Held = { drafts: noDrafts, at: { slot, visit: 1, shown: true }, live: true };
    const renders = new Set<() => void>();
    const takers = new Set<(m: ServerMessage | undefined) => void>();
    return {
      get: () => h,
      subscribe: (on: () => void) => {
        renders.add(on);
        return () => void renders.delete(on);
      },
      take: (on: (m: ServerMessage | undefined) => void) => {
        takers.add(on);
        return () => void takers.delete(on);
      },
      dispatch: (m: Move) => {
        h = hold(h, m);
        for (const on of renders) on();
        for (const on of takers) on(undefined);
      },
    };
  });
  const h = useSyncExternalStore(store.subscribe, store.get);
  if (moves !== undefined) moves.current = store.dispatch;
  const edit = useCallback((e: DraftEvent) => store.dispatch({ kind: "draft", e }), [store]);
  const { caret } = h.drafts;
  return (
    <Composer
      {...props}
      {...(voice === undefined
        ? {}
        : {
            voice: {
              ...voice,
              state: () => {
                const now = store.get();
                return {
                  live: now.live,
                  writer: now.drafts.writing?.session,
                  visit: now.at.visit,
                };
              },
              subscribe: (on) => {
                const off = [voice.subscribe(on), store.take(on)];
                return () => off.forEach((f) => f());
              },
            },
          })}
      draft={{
        text: h.drafts.texts.get(h.at.slot) ?? "",
        slot: h.at.slot,
        visit: h.at.visit,
        caret: caret === undefined ? undefined : { ...caret, here: caret.slot === h.at.slot },
        edit,
      }}
    />
  );
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const ready: State = { ...initial, connection: "open", relay: { online: true } };

test.each<[string, State, string]>([
  ["offline", { ...ready, relay: { online: false } }, "本機端離線，暫時無法送出訊息。"],
  ["login expired", { ...ready, connection: "auth_expired" }, "登入已過期，請重新登入後再試。"],
  ["the page's connection down", { ...ready, connection: "offline" }, "連線中斷，正在重新連線"],
])("%s: off, with the reason", async (_, state, reason) => {
  const { root } = await render(
    <Drafted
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
    <Drafted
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
      <Drafted
        blocked={composerBlocked(running)}
        busy={runBusy(running)}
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
  // As the send button it stands in for: its name is said in words, not by the icon.
  expect(stop.className).toBe("send");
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
    <Drafted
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
      name: o.querySelector(".cmd")?.textContent,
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
      .find((o) => o.querySelector(".cmd")?.textContent === name)
      ?.getAttribute("title");
  expect(title("/memory")).toBe("此 skill 僅限在本機終端 tars claude 執行");
  expect(title("/new")).toBe("開啟新對話（模型與推理強度在輸入框選）");
  expect(c.root.querySelector("#slash-menu .hint")?.textContent).toContain(
    "共 7 項（往下捲動檢視 Skills 與本機限定）",
  );
  // No fake items: the terminal's /effort, /compact have nothing to run here yet; /wiki only
  // once the local end answered for its knowledge base.
  expect(c.root.textContent).not.toMatch(/\/(effort|compact|wiki)/);
});

test("no / button (M5 story 1): typing / opens the menu, a tap on an option fills it in, Enter sends", async () => {
  const c = await composer(SKILLS);
  expect(c.area.placeholder).toBe("輸入訊息，或 / 開啟選單");
  expect([...c.root.querySelectorAll(".tools button")].some((b) => b.textContent === "/")).toBe(
    false,
  );
  await c.type("/");
  expect(c.root.querySelector("#slash-menu")).not.toBeNull();
  const option = [...c.root.querySelectorAll<HTMLElement>("[role=option]")].find(
    (o) => o.querySelector(".cmd")?.textContent === "/tars-mode",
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
    .map((o) => [o.querySelector(".cmd")?.textContent, o.querySelector(".args")?.textContent]);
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
  await press(c.root.querySelector("#slash-menu .hint") as Element);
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
    <Drafted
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
  expect(root.querySelector(".composer .err")?.textContent).toBe(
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
  const view = (focus?: number) => (
    <Drafted
      {...(focus === undefined ? {} : { focus })}
      blocked={undefined}
      busy={undefined}
      canAbort={false}
      error={undefined}
      skills={[]}
      onSend={(t) => sent.push(t)}
      onAbort={() => undefined}
      onCommand={() => undefined}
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
  return { ...r, area, type, key, sent, view };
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

test("on a touch screen the keyboard's return key is a new line; the send button sends", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(pointer: coarse)",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  try {
    const c = await typing();
    await c.type("第一行");
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => {
      c.area.dispatchEvent(enter);
    });
    // Not prevented: the browser puts the new line in.
    expect([enter.defaultPrevented, c.sent]).toEqual([false, []]);
    await c.type("第一行\n第二行");
    await act(async () => button(c.root, "送出").click());
    expect(c.sent).toEqual(["第一行\n第二行"]);
  } finally {
    vi.unstubAllGlobals();
  }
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

test("P3c: shadcn's Input Group: the box, the text that grows with its lines, the toolbar under it; no style", async () => {
  const c = await typing();
  const group = c.root.querySelector(".composer .box") as HTMLElement;
  expect(group.dataset["slot"]).toBe("input-group");
  expect(c.area.dataset["slot"]).toBe("input-group-control");
  expect(c.area.parentElement).toBe(group);
  // Grows with its text up to composer.css's 180px; rows stays for a browser without field-sizing.
  expect(c.area.className).toContain("field-sizing-content");
  expect(c.area.getAttribute("rows")).toBe("1");
  const bar = group.querySelector(".tools") as HTMLElement;
  expect([bar.dataset["slot"], bar.dataset["align"]]).toEqual(["input-group-addon", "block-end"]);
  expect(c.area.getAttribute("role")).toBe("combobox");
  expect(c.root.querySelector("[style], style")).toBeNull();
  await c.type("/");
  expect(c.root.querySelector("[style], style")).toBeNull();
});

const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));
async function until(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await flush();
  expect(done()).toBe(true);
}

beforeAll(async () => {
  // useVoice loads it with import() on the first press.
  await import("../voice/capture.ts");
});

async function voiced(
  status: { ready: boolean; reason?: "no_key" | "not_configured" } | undefined,
) {
  const audio = installFakeAudio();
  const voiceSent: { kind: string; p: unknown }[] = [];
  const subscribers = new Set<(m: ServerMessage | undefined) => void>();
  const sent: string[] = [];
  const voicing: boolean[] = [];
  const moves: { current?: (m: Move) => void } = {};
  let live = true;
  const el = () => (
    <Drafted
      blocked={undefined}
      busy={undefined}
      canAbort={false}
      error={undefined}
      skills={[]}
      onSend={(t) => sent.push(t)}
      onAbort={() => undefined}
      onCommand={() => undefined}
      onVoicing={(d) => voicing.push(d)}
      moves={moves}
      slot="c1"
      setup={
        <button className="pill" type="button">
          Manual
        </button>
      }
      ring={<button className="ctx-ring" type="button" aria-label="Context 已用 24%" />}
      voice={{
        status,
        live,
        send: (kind, p) => {
          voiceSent.push({ kind, p });
          return `v-${voiceSent.length}`;
        },
        subscribe: (on) => {
          subscribers.add(on);
          return () => void subscribers.delete(on);
        },
      }}
    />
  );
  const r = await render(el());
  const area = r.root.querySelector("textarea") as HTMLTextAreaElement;
  const mic = () => r.root.querySelector<HTMLButtonElement>('[aria-label="語音輸入"]');
  const stop = () => r.root.querySelector<HTMLButtonElement>('[aria-label="停止錄音"]');
  const type = (value: string) =>
    act(async () => {
      // oxlint-disable-next-line typescript/unbound-method
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      set?.call(area, value);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const hear = (kind: string, p: object, re = "v-1") =>
    act(async () => {
      for (const on of subscribers)
        on({ v: PROTOCOL_VERSION, id: `s-${kind}`, re, kind, p } as ServerMessage);
    });
  const listen = async () => {
    await act(async () => mic()?.click());
    await hear("voice.ready", {});
    await until(() => r.root.querySelector(".voice-halo") !== null);
  };
  const update = (next: { view?: string; rename?: string; live?: boolean }) =>
    act(async () => {
      // Each is an event of its own, in this order: the connection, then the move.
      if (next.live !== undefined && next.live !== live)
        moves.current?.({ kind: "live", on: next.live });
      if (next.view !== undefined) moves.current?.({ kind: "move", slot: next.view });
      if (next.rename !== undefined) moves.current?.({ kind: "rename", to: next.rename });
      live = next.live ?? live;
      await r.rerender(el());
    });
  const switchTo = (next: string) => update({ view: next });
  const visit = async (...views: string[]) => {
    const out: string[] = [];
    for (const v of views) {
      await switchTo(v);
      out.push(area.value);
    }
    return out;
  };
  return {
    ...r,
    audio,
    area,
    mic,
    stop,
    type,
    hear,
    listen,
    voiceSent,
    sent,
    voicing,
    switchTo,
    update,
    visit,
  };
}

test("the press shows at once: the halo and the filled stop button before the microphone is ready", async () => {
  const c = await voiced({ ready: true });
  await act(async () => c.mic()?.click());
  expect(c.voiceSent.map((s) => s.kind)).toEqual(["voice.start"]);
  expect(c.root.querySelector(".box")?.classList.contains("voice-halo")).toBe(true);
  expect(c.stop()?.querySelector(".disc")).not.toBeNull();
  expect(c.root.querySelector(".ctx-ring")).toBeNull();
});

test("desktop-01: the toolbar left to right: the setup, room, the ring, the microphone, send", async () => {
  const c = await voiced({ ready: true });
  const tools = c.root.querySelector(".tools") as HTMLElement;
  expect([...tools.children].map((e) => e.className || e.getAttribute("aria-label"))).toEqual([
    "pill",
    "sp",
    "ctx-ring",
    "icon-btn mic",
    "send",
  ]);
  expect(c.mic()?.disabled).toBe(false);
  expect(c.mic()?.title).toBe("語音輸入");
});

test("T131(a): listening: the halo, five bars and the line word for word; the stop button in the microphone's place, send off, no ring", async () => {
  const c = await voiced({ ready: true });
  await c.type("草稿");
  await c.listen();
  const box = c.root.querySelector(".box") as HTMLElement;
  expect(box.classList.contains("voice-halo")).toBe(true);
  expect(c.root.querySelectorAll(".voice-bars i")).toHaveLength(5);
  expect(c.root.querySelector(".voice-line")?.textContent).toBe(LISTENING);
  expect(c.mic()).toBeNull();
  expect(c.stop()?.textContent).toBe("");
  expect(button(c.root, "送出").disabled).toBe(true);
  expect(c.root.querySelector(".ctx-ring")).toBeNull();
  // Bars and halo move by class rules and keyframes alone (CSP, D13).
  expect(c.root.querySelector("[style]")).toBeNull();
  await act(async () => c.stop()?.click());
  expect(box.classList.contains("voice-halo")).toBe(false);
  expect(c.root.querySelector(".voice-line")?.textContent).toBe(STOPPING);
  expect(c.voiceSent.map((s) => s.kind)).toEqual(["voice.start", "voice.stop"]);
});

test("T131(g): the text comes in where the caret was as it is heard, the box read-only meanwhile; never sent", async () => {
  const c = await voiced({ ready: true });
  await c.type("前後");
  c.area.setSelectionRange(1, 1);
  await c.listen();
  expect(c.area.readOnly).toBe(true);
  await c.hear("voice.text", { text: "中" });
  expect(c.area.value).toBe("前中後");
  await c.hear("voice.text", { text: "中間" });
  expect(c.area.value).toBe("前中間後");
  await act(async () => c.stop()?.click());
  await c.hear("voice.end", { state: "done", text: "中間的", costUsd: 0.001 });
  expect(c.area.value).toBe("前中間的後");
  expect(c.area.readOnly).toBe(false);
  expect(c.sent).toEqual([]);
  expect(c.root.querySelector(".voice-line")?.textContent).toBe("");
});

test("another conversation mid-session: the text heard so far stays in the conversation it began in", async () => {
  const c = await voiced({ ready: true });
  await c.type("草稿");
  await c.listen();
  await c.hear("voice.text", { text: "說到一半" });
  expect(c.area.value).toBe("草稿說到一半");
  await c.switchTo("c2");
  expect(c.area.value).toBe("");
  await c.switchTo("c1");
  expect(c.area.value).toBe("草稿說到一半");
  expect(c.voiceSent.map((s) => s.kind)).toEqual(["voice.start", "voice.stop"]);
});

test("each conversation keeps its own draft: typed text stays where it was typed", async () => {
  const c = await voiced({ ready: true });
  await c.type("一號");
  await c.switchTo("c2");
  expect(c.area.value).toBe("");
  await c.type("二號");
  await c.switchTo("c1");
  expect(c.area.value).toBe("一號");
  await c.switchTo("c2");
  expect(c.area.value).toBe("二號");
});

test("a new conversation's first message: the box empties, nothing left in the new slot or moved to the id", async () => {
  const c = await voiced({ ready: true });
  await c.switchTo("new");
  await c.type("第一則");
  await act(async () => button(c.root, "送出").click());
  expect(c.sent).toEqual(["第一則"]);
  expect(c.area.value).toBe("");
  await c.update({ rename: "c9" });
  expect(c.area.value).toBe("");
  await c.switchTo("new");
  expect(c.area.value).toBe("");
});

test.each<{
  name: string;
  stopped?: "sent" | "flushing";
  next: { view?: string; live?: boolean };
  area: string;
  stops: number;
}>([
  { name: "another conversation", next: { view: "c2" }, area: "", stops: 1 },
  { name: "the connection lost", next: { live: false }, area: "草稿舊對話語音", stops: 0 },
  {
    name: "the connection lost, then another conversation, in one render",
    next: { view: "c2", live: false },
    area: "",
    stops: 0,
  },
  {
    name: "another conversation after 停止 sent voice.stop",
    stopped: "sent",
    next: { view: "c2" },
    area: "",
    stops: 1,
  },
  {
    name: "another conversation while 停止 flushes the worklet",
    stopped: "flushing",
    next: { view: "c2" },
    area: "",
    stops: 1,
  },
])(
  "mid-session, $name: the text only in the conversation it began in; voice.stop at most once, never offline; the microphone and context let go",
  async ({ stopped, next, area, stops }) => {
    const c = await voiced({ ready: true });
    await c.type("草稿");
    await c.listen();
    await c.hear("voice.text", { text: "舊對話語音" });
    expect(c.area.value).toBe("草稿舊對話語音");
    if (stopped !== undefined) {
      if (stopped === "flushing") c.audio.tail = "never";
      await act(async () => c.stop()?.click());
      if (stopped === "sent") await until(() => c.voiceSent.some((m) => m.kind === "voice.stop"));
      else expect(c.voiceSent.map((m) => m.kind)).toEqual(["voice.start"]);
    }
    await c.update(next);
    await flush();
    expect(c.area.value).toBe(area);
    expect(c.voiceSent.filter((m) => m.kind === "voice.stop")).toHaveLength(stops);
    expect(c.sent).toEqual([]);
    expect(c.audio.live()).toBe(0);
    expect(c.audio.contexts.map((x) => x.state)).toEqual(["closed"]);
    expect(c.audio.nodes.every((n) => n.disconnected)).toBe(true);
    if (next.view !== undefined) {
      await c.switchTo("c1");
      expect(c.area.value).toBe("草稿舊對話語音");
    }
  },
);

test("the connection lost, then the owner edits the text: leaving keeps the edit", async () => {
  const c = await voiced({ ready: true });
  await c.type("草稿");
  await c.listen();
  await c.hear("voice.text", { text: "舊語音" });
  await c.update({ live: false });
  await c.type("草稿舊語音改過");
  await c.update({ view: "c2", live: true });
  expect(c.area.value).toBe("");
  await c.switchTo("c1");
  expect(c.area.value).toBe("草稿舊語音改過");
});

const END_DONE = { state: "done", text: "舊定稿", costUsd: 0.001 };
const END_FAILED = { state: "failed", reason: "connection" };

test.each<{
  name: string;
  run: (c: Awaited<ReturnType<typeof voiced>>) => Promise<void>;
  origin: string;
  stops: number;
}>([
  {
    name: "another conversation, then voice.end done, in one update",
    run: (c) =>
      act(async () => {
        await c.update({ view: "c2" });
        await c.hear("voice.end", END_DONE);
      }),
    origin: "草稿舊語音",
    // The move ends the session when it comes: voice.stop, and the end after it is for no one.
    stops: 1,
  },
  {
    name: "voice.end done, then another conversation, in one update",
    run: (c) =>
      act(async () => {
        await c.hear("voice.end", END_DONE);
        await c.update({ view: "c2" });
      }),
    origin: "草稿舊定稿",
    stops: 0,
  },
  {
    name: "another conversation and voice.end failed with no text in one update",
    run: (c) =>
      act(async () => {
        await c.update({ view: "c2" });
        await c.hear("voice.end", END_FAILED);
      }),
    origin: "草稿舊語音",
    stops: 1,
  },
  {
    name: "the connection lost, then another conversation, in one update",
    run: (c) => c.update({ view: "c2", live: false }),
    origin: "草稿舊語音",
    stops: 0,
  },
  {
    name: "the connection lost, another conversation in the next update",
    run: async (c) => {
      await c.update({ live: false });
      expect(c.area.value).toBe("草稿舊語音");
      await c.update({ view: "c2", live: true });
    },
    origin: "草稿舊語音",
    stops: 0,
  },
  {
    name: "another conversation, then voice.end done",
    run: async (c) => {
      await c.switchTo("c2");
      await c.hear("voice.text", { text: "舊語音之後" });
      await c.hear("voice.end", END_DONE);
    },
    origin: "草稿舊語音",
    stops: 1,
  },
  {
    name: "another conversation, then voice.end failed",
    run: async (c) => {
      await c.switchTo("c2");
      await c.hear("voice.end", { ...END_FAILED, text: "舊語音之後" });
    },
    origin: "草稿舊語音",
    stops: 1,
  },
  {
    name: "another conversation and back before voice.end done",
    run: async (c) => {
      await c.switchTo("c2");
      await c.switchTo("c1");
      expect(c.area.value).toBe("草稿舊語音");
      await c.hear("voice.end", END_DONE);
      expect(c.area.value).toBe("草稿舊語音");
      await c.switchTo("c2");
    },
    origin: "草稿舊語音",
    stops: 1,
  },
])(
  "$name: the new conversation shows only its own draft; the one it began in keeps what it showed when left",
  async ({ run, origin, stops }) => {
    const c = await voiced({ ready: true });
    await c.type("草稿");
    await c.listen();
    await c.hear("voice.text", { text: "舊語音" });
    await run(c);
    await flush();
    expect(c.area.value).toBe("");
    expect(c.voiceSent.filter((m) => m.kind === "voice.stop")).toHaveLength(stops);
    expect(c.sent).toEqual([]);
    expect(c.audio.live()).toBe(0);
    expect(c.audio.contexts.map((x) => x.state)).toEqual(["closed"]);
    await c.update({ view: "c1", live: true });
    expect(c.area.value).toBe(origin);
    expect(c.sent).toEqual([]);
  },
);

async function leftForC3() {
  const c = await voiced({ ready: true });
  await c.type("甲");
  await c.listen();
  await c.hear("voice.text", { text: "語音" });
  await c.switchTo("c2");
  await c.type("乙長長長長長");
  await c.switchTo("c3");
  await c.type("丙");
  return c;
}

test("a second session refused (busy) while the first ends: the first's late done text goes nowhere", async () => {
  const c = await leftForC3();
  await act(async () => c.mic()?.click());
  const second = c.voiceSent.at(-1);
  expect([second?.kind, c.voiceSent.length]).toEqual(["voice.start", 3]);
  await c.hear("nack", { reason: "busy" }, "v-3");
  await c.hear("voice.end", END_DONE);
  expect(c.area.value).toBe("丙");
  expect(await c.visit("c1", "c2", "c3")).toEqual(["甲語音", "乙長長長長長", "丙"]);
  expect(c.sent).toEqual([]);
  expect(c.voiceSent.map((m) => m.kind)).toEqual(["voice.start", "voice.stop", "voice.start"]);
  expect(c.audio.live()).toBe(0);
  expect(c.audio.contexts.map((x) => x.state)).toEqual(["closed", "closed"]);
});

test.each([false, true])(
  "back in the conversation left, typed into (sent: %s): the late done text changes nothing",
  async (send) => {
    const c = await leftForC3();
    await c.switchTo("c1");
    expect(c.area.value).toBe("甲語音");
    expect(c.area.readOnly).toBe(false);
    await c.type("甲新字");
    if (send) await act(async () => button(c.root, "送出").click());
    const before = c.area.value;
    expect(before).toBe(send ? "" : "甲新字");
    await c.hear("voice.end", END_DONE);
    expect(c.area.value).toBe(before);
    expect(await c.visit("c2", "c3", "c1")).toEqual(["乙長長長長長", "丙", before]);
    expect(c.sent).toEqual(send ? ["甲新字"] : []);
  },
);

test("a new conversation left mid-session, then sent from and given its id: the late done text goes nowhere", async () => {
  const c = await voiced({ ready: true });
  await c.switchTo("new");
  await c.type("甲");
  await c.listen();
  await c.switchTo("c2");
  await c.switchTo("new");
  expect(c.area.value).toBe("甲");
  await c.type("甲新字");
  await act(async () => button(c.root, "送出").click());
  await c.update({ rename: "c9" });
  await c.hear("voice.end", END_DONE);
  expect(c.sent).toEqual(["甲新字"]);
  expect(c.area.value).toBe("");
  expect(await c.visit("new", "c9")).toEqual(["", ""]);
});

test("done text, then another conversation, in one update: the caret there does not move, the box keeps its focus elsewhere", async () => {
  const c = await voiced({ ready: true });
  await c.type("甲");
  await c.switchTo("c2");
  await c.type("乙長長長長長");
  await c.switchTo("c1");
  await c.listen();
  await c.hear("voice.text", { text: "語音" });
  const other = document.body.appendChild(document.createElement("button"));
  other.focus();
  await act(async () => {
    await c.hear("voice.end", END_DONE);
    await c.update({ view: "c2" });
  });
  expect(c.area.value).toBe("乙長長長長長");
  c.area.setSelectionRange(1, 1);
  other.focus();
  await act(async () => new Promise((r) => requestAnimationFrame(() => r(undefined))));
  expect([c.area.selectionStart, c.area.selectionEnd]).toEqual([1, 1]);
  expect(document.activeElement).toBe(other);
  expect(await c.visit("c1")).toEqual(["甲舊定稿"]);
});

test("onVoicing: a voice session under way, until its end", async () => {
  const c = await voiced({ ready: true });
  const last = () => c.voicing.at(-1);
  expect(last()).toBe(false);
  await c.type("甲");
  expect(last()).toBe(false);
  await c.listen();
  expect(last()).toBe(true);
  await act(async () => c.stop()?.click());
  await until(() => c.voiceSent.some((m) => m.kind === "voice.stop"));
  expect(last()).toBe(true);
  await c.hear("voice.end", { state: "done", text: "", costUsd: 0 });
  expect(last()).toBe(false);
});

test.each([
  ["no_key", "語音需要 Gemini 金鑰"],
  ["not_configured", "語音未設定"],
] as const)(
  "T131(h): voice not ready (%s): the microphone off, its title says why",
  async (reason, title) => {
    const c = await voiced({ ready: false, reason });
    expect(c.mic()?.disabled).toBe(true);
    expect(c.mic()?.title).toBe(title);
  },
);

test("a local end that says nothing of voice: no microphone", async () => {
  const c = await voiced(undefined);
  expect(c.mic()).toBeNull();
  expect(c.root.querySelector(".voice-line")).toBeNull();
});
