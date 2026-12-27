// @vitest-environment jsdom
import { act } from "react";
import { expect, test } from "vite-plus/test";
import { button, render } from "../../render.ts";
import { press } from "../../testing.ts";
import { SkillsPage } from "./SkillsPage.tsx";

const SKILLS = [
  { name: "tars-mode", description: "依內容選一個 playbook。", localOnly: false },
  { name: "socratic-tutor", description: "透過提問教學。", localOnly: false },
  { name: "memory", description: "管理長期記憶。", localOnly: true },
];

const page = async (skills: typeof SKILLS | undefined = SKILLS) => {
  const { root } = await render(
    <SkillsPage shell={{ phone: false }} skills={skills} onBack={() => undefined} />,
  );
  const open = () =>
    [...root.querySelectorAll('.set-skill > [aria-expanded="true"] .set-label')].map(
      (n) => n.textContent,
    );
  const filter = (q: string) =>
    act(async () => {
      const input = root.querySelector("input") as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, q);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  return { root, open, filter };
};

test("two groups with their counts, read only: no slash, no built-in mark, nothing to copy", async () => {
  const { root } = await page();
  expect([...root.querySelectorAll(".set-sec")].map((s) => s.textContent)).toEqual([
    "目前啟用（網頁與本機）2 項",
    "僅限本機（tars claude）1 項",
  ]);
  expect(root.querySelector("header")?.textContent).toContain("共 3 項");
  expect(root.textContent).not.toMatch(/內建|外部|複製指令|\/tars-mode\b(?!\/)/);
});

test("the first is open; a press opens another in its place, or shuts it", async () => {
  const { root, open } = await page();
  expect(open()).toEqual(["tars-mode"]);
  expect(root.querySelector("#skill-tars-mode")?.textContent).toContain(
    "$TARS_DATA_DIR/skills/tars-mode/SKILL.md",
  );
  const memory = [...root.querySelectorAll(".set-row")].at(-1) as HTMLElement;
  await press(memory);
  expect(open()).toEqual(["memory"]);
  await press(memory);
  expect(open()).toEqual([]);
});

test("the filter takes names and descriptions; none found offers to clear it", async () => {
  const { root, filter } = await page();
  await filter("記憶");
  expect([...root.querySelectorAll(".set-label")].map((n) => n.textContent)).toEqual(["memory"]);
  await filter("zzz");
  expect(root.textContent).toContain("找不到符合條件的 skill。");
  await press(button(root, "清除篩選"));
  expect(root.querySelectorAll(".set-label")).toHaveLength(3);
});

test("no list yet is said, not shown as none", async () => {
  const { root } = await render(
    <SkillsPage shell={{ phone: true }} skills={undefined} onBack={() => undefined} />,
  );
  expect(root.textContent).toContain("還沒有收到本機端的 Skills 清單。");
  expect(root.textContent).not.toContain("共 0 項");
});
