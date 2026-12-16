// @vitest-environment jsdom
import { act, createRef, useEffect, useRef, useState } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { button, render } from "../render.ts";
import { frame, press } from "../testing.ts";
import { initial } from "../state.ts";
import { Panel } from "./Panel.tsx";
import { StatusSheet } from "./StatusBar.tsx";

afterEach(() => {
  document.body.innerHTML = "";
});

const key = async (k: string) => {
  await act(
    async () =>
      void document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }),
      ),
  );
  await frame();
};

/** A button that opens a Panel, as the app's are: the Panel mounted while open. */
function Opener(props: { phone: boolean; anchored: boolean }) {
  const [open, setOpen] = useState(false);
  const at = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button type="button" ref={at} onClick={() => setOpen(true)}>
        打開
      </button>
      <span>頁面</span>
      {open ? (
        <Panel
          phone={props.phone}
          {...(props.anchored ? { at: { ref: at, side: "top" as const } } : {})}
          title="標題"
          titleId="panel-title"
          onClose={() => setOpen(false)}
          foot={<span>腳</span>}
        >
          <input aria-label="欄位" />
        </Panel>
      ) : null}
    </>
  );
}

const popup = () => document.querySelector('[role="dialog"]');

test("a phone gets a bottom Drawer; wider, a Popover at its button, or a Dialog with none", async () => {
  const kind = async (phone: boolean, anchored: boolean) => {
    const { root, unmount } = await render(<Opener phone={phone} anchored={anchored} />);
    await act(async () => button(root, "打開").click());
    await frame();
    const seen = [popup()?.getAttribute("data-slot"), popup()?.getAttribute("aria-labelledby")];
    unmount();
    return seen;
  };
  expect(await kind(true, true)).toEqual(["drawer-popup", "panel-title"]);
  expect(await kind(false, true)).toEqual(["popover-content", "panel-title"]);
  expect(await kind(false, false)).toEqual(["dialog-content", "panel-title"]);
});

test.each([
  ["Drawer", true, true],
  ["Popover", false, true],
  ["Dialog", false, false],
])(
  "%s: the focus goes in, Esc closes it and the button has the focus back",
  async (_, phone, anchored) => {
    const { root } = await render(<Opener phone={phone} anchored={anchored} />);
    const open = button(root, "打開");
    open.focus();
    await act(async () => open.click());
    await frame();
    expect(popup()?.contains(document.activeElement)).toBe(true);
    await key("Escape");
    expect(popup()).toBeNull();
    expect(document.activeElement).toBe(open);
  },
);

test.each([
  ["Drawer", true, true],
  ["Popover", false, true],
  ["Dialog", false, false],
])("%s: a press outside closes it", async (_, phone, anchored) => {
  const { root } = await render(<Opener phone={phone} anchored={anchored} />);
  await act(async () => button(root, "打開").click());
  await frame();
  expect(popup()).not.toBeNull();
  // What lies outside the popup: its backdrop where it has one, else the page.
  const outside =
    document.querySelector('[data-slot$="overlay"]') ??
    ([...root.querySelectorAll("span")].find((s) => s.textContent === "頁面") as Element);
  await press(outside);
  await frame();
  expect(popup()).toBeNull();
});

test("an anchor not in the page gets the centred Dialog, not a Popover at the corner", async () => {
  await render(
    <Panel
      phone={false}
      at={{ ref: createRef<HTMLElement>(), side: "top" }}
      title="標題"
      titleId="panel-title"
      onClose={() => undefined}
      foot={null}
    >
      內容
    </Panel>,
  );
  await frame();
  expect(popup()?.getAttribute("data-slot")).toBe("dialog-content");
});

/** A fake matchMedia for one query whose answer the test flips, telling its listeners. */
function fakeMedia(matches: boolean) {
  const listeners = new Set<() => void>();
  const list = {
    get matches() {
      return matches;
    },
    addEventListener: (_: string, l: () => void) => void listeners.add(l),
    removeEventListener: (_: string, l: () => void) => void listeners.delete(l),
  };
  return {
    matchMedia: () => list,
    flip: () =>
      act(async () => {
        matches = !matches;
        for (const l of listeners) l();
      }),
  };
}

/** As App's useMedia: the answer now, then each change. */
function usePhone(media: ReturnType<typeof fakeMedia>) {
  const [phone, setPhone] = useState(() => media.matchMedia().matches);
  useEffect(() => {
    const list = media.matchMedia();
    const change = () => setPhone(list.matches);
    list.addEventListener("change", change);
    return () => list.removeEventListener("change", change);
  }, [media]);
  return phone;
}

/** What a modal left behind on the page once nothing is open. */
const leftHidden = () =>
  [...document.querySelectorAll('[aria-hidden="true"], [inert], [data-base-ui-inert]')].map((e) =>
    e.outerHTML.slice(0, 80),
  );

test("its anchor gone while open: the Popover closes, nothing left hidden; reopened, a Dialog", async () => {
  function Host(props: { anchor: boolean }) {
    const at = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    return (
      <>
        {props.anchor ? (
          <button type="button" ref={at}>
            錨點
          </button>
        ) : null}
        <button type="button" onClick={() => setOpen(true)}>
          打開
        </button>
        {open ? (
          <Panel
            phone={false}
            at={{ ref: at, side: "top" }}
            title="標題"
            titleId="panel-title"
            onClose={() => setOpen(false)}
            foot={null}
          >
            <input aria-label="欄位" />
          </Panel>
        ) : null}
      </>
    );
  }
  const { root, rerender } = await render(<Host anchor />);
  await press(button(root, "打開"));
  await frame();
  expect(popup()?.getAttribute("data-slot")).toBe("popover-content");
  await rerender(<Host anchor={false} />);
  await frame();
  expect(popup()).toBeNull();
  expect(leftHidden()).toEqual([]);
  await press(button(root, "打開"));
  await frame();
  expect(popup()?.getAttribute("data-slot")).toBe("dialog-content");
  expect(popup()?.contains(document.activeElement)).toBe(true);
  await key("Escape");
  expect(popup()).toBeNull();
  expect(leftHidden()).toEqual([]);
});

test.each([
  ["a phone turned wide", true],
  ["a desktop narrowed to a phone", false],
])(
  "T122: StatusSheet open on %s closes, leaves nothing hidden, and opens again",
  async (_, start) => {
    const media = fakeMedia(start);
    function Host() {
      const phone = usePhone(media);
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            打開
          </button>
          {open ? (
            <StatusSheet state={initial} phone={phone} onClose={() => setOpen(false)} />
          ) : null}
        </>
      );
    }
    const { root } = await render(<Host />);
    await press(button(root, "打開"));
    await frame();
    expect(popup()?.getAttribute("data-slot")).toBe(start ? "drawer-popup" : "dialog-content");
    await media.flip();
    await frame();
    expect(popup()).toBeNull();
    expect(leftHidden()).toEqual([]);
    await press(button(root, "打開"));
    await frame();
    expect(popup()?.getAttribute("data-slot")).toBe(start ? "dialog-content" : "drawer-popup");
    expect(popup()?.contains(document.activeElement)).toBe(true);
    await key("Escape");
    expect(popup()).toBeNull();
    expect(leftHidden()).toEqual([]);
  },
);
