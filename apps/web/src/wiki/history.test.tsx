// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { render } from "../render.ts";
import { entryNow, useWikiHistory } from "./history.ts";

// The back button pressed again before the browser's popstate for the first press has come: the
// hook still sees the entry the first press left (M5-D11 2, wiki_back_review.md observation 1).

type Api = ReturnType<typeof useWikiHistory>;

beforeEach(() => {
  history.replaceState(null, "");
});
afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

/** Lets the browser's history traversal (a task) and its popstate run. */
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));

/** A phone on the knowledge base with `depth` pages pushed from the list. */
async function pushed(depth: number) {
  let api: Api | undefined;
  let selected = "projects/base";
  const toList = vi.fn();
  function Harness() {
    api = useWikiHistory({
      active: true,
      selected,
      select: (p) => void (selected = p),
      toPage: () => {},
      toList,
      toResults: () => {},
    });
    return null;
  }
  await render(<Harness />);
  for (let i = 0; i < depth; i += 1) {
    const path = `projects/p${i}`;
    act(() => (api as Api).push(path, "list"));
    selected = path;
  }
  expect(entryNow()?.depth).toBe(depth);
  const back = vi.spyOn(history, "back");
  return { back, toList, press: () => act(() => (api as Api).back()) };
}

test("T123 at depth 1, two presses before popstate go back once", async () => {
  const p = await pushed(1);
  p.press();
  p.press();
  expect(p.back).toHaveBeenCalledTimes(1);
  await flush();
  expect(entryNow()).toBeUndefined();
  expect(p.toList).toHaveBeenCalledOnce();
});

test("T123 at depth 2, three presses before popstate go back twice", async () => {
  const p = await pushed(2);
  p.press();
  p.press();
  p.press();
  expect(p.back).toHaveBeenCalledTimes(2);
});

test("T123 after the popstate comes, the next press goes back again", async () => {
  const p = await pushed(2);
  p.press();
  await flush();
  expect(entryNow()?.depth).toBe(1);
  p.press();
  p.press();
  expect(p.back).toHaveBeenCalledTimes(2);
  await flush();
  expect(entryNow()).toBeUndefined();
});
