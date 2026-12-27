// @vitest-environment jsdom
import { noticeTone } from "../testing.ts";
import { describe, expect, test } from "vite-plus/test";
import type { WireModel } from "@tars/protocol";
import { act } from "react";
import { render } from "../render.ts";
import { ContinueHints } from "./ContinueHints.tsx";

const MODELS: WireModel[] = [
  { provider: "anthropic", id: "a", label: "A", isDefault: true },
  { provider: "anthropic", id: "b", label: "B", isDefault: false, unusable: "no_key" },
];
const shown = async (conv: { provider: string; model: string }, models = MODELS) => {
  let continued = 0;
  const r = await render(
    <ContinueHints conv={conv} models={models} onFork={() => (continued += 1)} />,
  );
  const notices = [...r.root.querySelectorAll(".task-notice")].map((n) => ({
    tone: noticeTone(n),
    title: n.querySelector(".task-notice-title")?.textContent,
    desc: n.querySelector(".task-notice-desc")?.textContent,
    action: n.querySelector("button")?.textContent,
  }));
  const click = () => act(async () => r.root.querySelector("button")?.click());
  return { notices, click, continued: () => continued, unmount: r.unmount };
};

describe("ContinueHints", () => {
  test("a usable model: nothing", async () => {
    const s = await shown({ provider: "anthropic", model: "a" });
    expect(s.notices).toEqual([]);
    s.unmount();
  });

  test("T116 (e): a model no longer listed is retired, and its button forks from a reply; one listed as unusable says why", async () => {
    const gone = await shown({ provider: "anthropic", model: "old" });
    expect(gone.notices).toEqual([
      {
        tone: "task-notice warn",
        title: "這個模型已停用，請從回覆分叉，改用另一個模型",
        desc: "本機端的模型清單已沒有 old。",
        action: "從回覆分叉",
      },
    ]);
    await gone.click();
    expect(gone.continued()).toBe(1);
    // The fork is the only way to another model in a conversation with content (D8).
    expect(document.body.textContent).not.toContain("選擇接續模型");
    expect(document.body.textContent).not.toContain("以另一個模型接續對話");
    gone.unmount();
    const key = await shown({ provider: "anthropic", model: "b" });
    expect(key.notices[0]?.title).toBe("這個模型目前無法使用，請從回覆分叉，改用另一個模型");
    expect(key.notices[0]?.desc).toContain("沒有 API 金鑰");
    key.unmount();
    // An empty list says nothing about this model.
    const empty = await shown({ provider: "anthropic", model: "old" }, []);
    expect(empty.notices).toEqual([]);
    empty.unmount();
  });
});
