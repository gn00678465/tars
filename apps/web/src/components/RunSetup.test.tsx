// @vitest-environment jsdom
import type { WireModel } from "@tars/protocol";
import { act, useState } from "react";
import { beforeAll, expect, test } from "vite-plus/test";
import { button, render } from "../render.ts";
import { frame, press } from "../testing.ts";
import { ForkBanner, type ForkFrom, type ModelRef, type Spend } from "./ModelSheet.tsx";
import {
  type AccessControl,
  type ApprovalMode,
  modelName,
  RunSetup,
  useMenus,
} from "./RunSetup.tsx";

beforeAll(async () => {
  await import("./RunSetupMenus.tsx");
});

const LEVELS = ["low", "medium", "high", "xhigh"] as const;
const MODELS: WireModel[] = [
  {
    provider: "anthropic",
    id: "sonnet-5.5",
    label: "Claude Sonnet 5.5",
    isDefault: true,
    effortLevels: [...LEVELS],
  },
  {
    provider: "anthropic",
    id: "opus-5.5",
    label: "Claude Opus 5.5",
    isDefault: false,
    effortLevels: [...LEVELS],
  },
  { provider: "gemini", id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", isDefault: false },
  { provider: "openrouter", id: "gpt-6", label: "GPT-6", isDefault: false },
];
const SPEND: Record<string, Spend> = {
  anthropic: { period: "本月", spentUsd: 3.42, capUsd: 20, stopped: false },
  gemini: { period: "本月", spentUsd: 0.81, capUsd: 20, stopped: false },
  openrouter: { period: "本月", spentUsd: 5.02, capUsd: 5, stopped: true },
};
const SONNET: ModelRef = { provider: "anthropic", id: "sonnet-5.5" };

/** The toolbar as App wires it: the menus' open state, full access and the rules held here. */
function Setup(p: {
  compact?: boolean;
  mode?: ApprovalMode;
  /** false: a local end without access. */
  access?: false;
  full?: boolean;
  title?: string;
  allows?: AccessControl["allows"];
  bound?: boolean;
  levels?: readonly string[];
  log: string[];
}) {
  const [modeOpen, setModeOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [effortOpen, setEffortOpen] = useState(false);
  const [full, setFull] = useState(p.full === true);
  const [level, setLevel] = useState("medium");
  const levels = p.levels ?? LEVELS;
  return (
    <RunSetup
      compact={p.compact === true}
      model={{
        label: "Claude Sonnet 5.5",
        models: MODELS,
        current: SONNET,
        spend: (x) => SPEND[x],
        bound: p.bound === true,
        open: modelOpen,
        onOpen: setModelOpen,
        onChoose: (m) => void p.log.push(`model ${m.id}`),
      }}
      effort={{
        levels,
        current: level,
        open: effortOpen,
        onOpen: setEffortOpen,
        onPick: (l) => {
          p.log.push(`effort ${l}`);
          setLevel(l);
        },
      }}
      mode={{
        current: p.mode ?? "manual",
        open: modeOpen,
        onOpen: setModeOpen,
        onPick: (m) => void p.log.push(`mode ${m}`),
        ...(p.access === false
          ? {}
          : {
              access: {
                full,
                allows: p.allows ?? [],
                title: p.title,
                onFull: (f) => {
                  p.log.push(`full ${f}`);
                  setFull(f);
                },
                onRevoke: (r) => void p.log.push(`revoke ${r}`),
              },
            }),
      }}
    />
  );
}

const body = () => document.body;
const modeButton = () => body().querySelector<HTMLButtonElement>(".pill.mode") as HTMLButtonElement;
const modelButton = () =>
  body().querySelector<HTMLButtonElement>(".pill.model") as HTMLButtonElement;
const radios = () =>
  [...body().querySelectorAll<HTMLElement>("[role=radio]")].map((r) => ({
    name: r.querySelector("b")?.textContent,
    rule: r.querySelector(".rule")?.textContent,
    checked: r.getAttribute("aria-checked") === "true",
  }));
const radio = (name: string) =>
  [...body().querySelectorAll<HTMLElement>("[role=radio]")].find(
    (r) => r.querySelector("b")?.textContent === name,
  ) as HTMLElement;
const facts = () => [...body().querySelectorAll(".facts li")].map((li) => li.textContent);

async function openMode() {
  await press(modeButton());
  await frame();
}

test("modelName: the maker's word goes; the phone also drops a version at the end", () => {
  expect(modelName("Claude Sonnet 5.5", false)).toBe("Sonnet 5.5");
  expect(modelName("Claude Sonnet 5.5", true)).toBe("Sonnet");
  expect(modelName("Opus 5.5", true)).toBe("Opus");
  expect(modelName("Gemini 4 Hydrogen", true)).toBe("Gemini 4 Hydrogen");
  expect(modelName("GPT-6", true)).toBe("GPT-6");
  expect(modelName("DeepSeek V3.1", true)).toBe("DeepSeek");
  expect(modelName("5.5", true)).toBe("5.5");
});

test("desktop-01: the mode with its shield, then the model in full with the effort; a phone drops the shield and the version", async () => {
  const log: string[] = [];
  const desk = await render(<Setup log={log} />);
  const order = [...desk.root.querySelectorAll("button")].map((b) => b.className);
  expect(order).toEqual(["pill mode", "pill model"]);
  expect(modeButton().textContent).toBe("Manual");
  expect(modeButton().querySelectorAll("svg")).toHaveLength(2);
  expect(modeButton().getAttribute("aria-label")).toBe("核准模式：Manual");
  expect(modelButton().textContent).toBe("Sonnet 5.5 · med");
  expect(modelButton().getAttribute("aria-label")).toBe("模型 Sonnet 5.5，推理強度 med");
  desk.unmount();
  await render(<Setup log={log} compact mode="auto" />);
  expect(modeButton().textContent).toBe("Auto");
  expect(modeButton().querySelectorAll("svg")).toHaveLength(1);
  expect(modelButton().textContent).toBe("Sonnet · med");
});

test.each([
  ["a phone", true],
  ["a desktop", false],
])(
  "T117(a) in %s: 核准模式, three radios and the note word for word, the mode in use checked",
  async (_, compact) => {
    await render(<Setup log={[]} compact={compact} />);
    await openMode();
    expect(body().querySelector("#mode-menu-title")?.textContent).toBe("核准模式");
    expect(radios()).toEqual([
      { name: "Manual", rule: "每次執行寫入／外部或須核准的動作都先問你", checked: true },
      { name: "Auto", rule: "這個對話裡你核准過的相同動作，不再出卡", checked: false },
      {
        name: "全面放行",
        rule: "這個對話一律直接執行，不出核准卡。危險操作仍會問你（例如 MCP 破壞性或定義變更、危險子指令）",
        checked: false,
      },
    ]);
    expect(body().textContent).toContain(
      "Manual 與 Auto 所有裝置共用。全面放行只對這個對話有效，本機端重啟後失效。",
    );
    expect(body().querySelector(".allows")).toBeNull();
  },
);

test("Manual and Auto are approval.mode as before: a pick sends it and closes; the one in use sends nothing", async () => {
  const log: string[] = [];
  await render(<Setup log={log} />);
  await openMode();
  await press(radio("Manual"));
  expect(log).toEqual([]);
  expect(body().querySelector("[role=radiogroup]")).toBeNull();
  await openMode();
  await press(radio("Auto"));
  expect(log).toEqual(["mode auto"]);
  expect(body().querySelector("[role=radiogroup]")).toBeNull();
});

test.each([
  [
    "an open conversation",
    "2026 旅遊行程規劃",
    "只對「2026 旅遊行程規劃」有效；本機端重開後回到原本模式。",
  ],
  ["a new conversation", undefined, "只對這個新對話有效；本機端重開後回到原本模式。"],
])(
  "T117(b) %s: 全面放行 asks first, five lines word for word, the focus on 取消（預設）; 取消 sends nothing",
  async (_, title, fifth) => {
    const log: string[] = [];
    await render(<Setup log={log} {...(title === undefined ? {} : { title })} />);
    await openMode();
    await press(radio("全面放行"));
    await frame();
    expect(body().querySelector("[role=radiogroup]")).toBeNull();
    expect(body().querySelector("#full-access-title")?.textContent).toBe(
      "這個對話開啟「全面放行」？",
    );
    expect(facts()).toEqual([
      "之後不再出卡，只擋危險清單。",
      "若對話讀過外部網頁或搜尋結果，一般寫入也會直接送出不問你。",
      "MCP 破壞性或定義變更呼叫、腳本危險子指令與重送仍會問你。",
      "花費上限照樣擋。",
      fifth,
    ]);
    const open = button(body(), "開啟全面放行");
    expect(open.className).toBe("btn go-ext");
    await frame();
    expect(document.activeElement?.textContent).toBe("取消（預設）");
    await press(button(body(), "取消（預設）"));
    expect(body().querySelector("#full-access-title")).toBeNull();
    expect(log).toEqual([]);
    expect(modeButton().textContent).toBe("Manual");
  },
);

test("T117(c)(e)(f): confirmed, onFull(true) and the warn pill; back to Manual sends {full:false} unasked; full access again asks again", async () => {
  const log: string[] = [];
  await render(<Setup log={log} title="旅遊" />);
  await openMode();
  await press(radio("全面放行"));
  await press(button(body(), "開啟全面放行"));
  expect(log).toEqual(["full true"]);
  expect(body().querySelector("#full-access-title")).toBeNull();
  expect(modeButton().className).toBe("pill mode warn-active");
  expect(modeButton().textContent).toBe("全面放行中");
  expect(modeButton().getAttribute("aria-label")).toBe("核准模式：全面放行");
  await openMode();
  expect(radios().map((r) => r.checked)).toEqual([false, false, true]);
  // (f) Manual is the shared mode already: only full access goes off, no confirmation.
  await press(radio("Manual"));
  expect(log).toEqual(["full true", "full false"]);
  expect(body().querySelector("#full-access-title")).toBeNull();
  expect(modeButton().textContent).toBe("Manual");
  // (e) Each time.
  await openMode();
  await press(radio("全面放行"));
  expect(body().querySelector("#full-access-title")?.textContent).toBe(
    "這個對話開啟「全面放行」？",
  );
  await press(button(body(), "開啟全面放行"));
  expect(log).toEqual(["full true", "full false", "full true"]);
});

test("T117(f): from full access to Auto: full access off, and the shared mode switched", async () => {
  const log: string[] = [];
  await render(<Setup log={log} full />);
  expect(modeButton().textContent).toBe("全面放行中");
  await openMode();
  await press(radio("Auto"));
  expect(log).toEqual(["full false", "mode auto"]);
});

test("T117(g): 此對話皆允許（n）, each rule with 撤銷, then 全部撤銷", async () => {
  const log: string[] = [];
  await render(
    <Setup
      log={log}
      allows={[
        { id: "r1", label: "bark-push @ 1.2.0 · send" },
        { id: "r2", label: "github / create_issue" },
      ]}
    />,
  );
  await openMode();
  const section = body().querySelector(".allows") as HTMLElement;
  expect(section.querySelector("h3")?.textContent).toBe("此對話皆允許（2）");
  const rows = [...section.querySelectorAll("li")];
  expect(
    rows.map((r) => [
      r.querySelector(".label")?.textContent,
      r.querySelector("button")?.textContent,
    ]),
  ).toEqual([
    ["bark-push @ 1.2.0 · send", "撤銷"],
    ["github / create_issue", "撤銷"],
  ]);
  await press(rows[1]?.querySelector("button") as HTMLButtonElement);
  await press(button(section, "全部撤銷"));
  expect(log).toEqual(["revoke r2", "revoke all"]);
});

test("T117(h): a local end without access: no 全面放行, no rules, the note only of what it has", async () => {
  await render(<Setup log={[]} access={false} />);
  await openMode();
  expect(radios().map((r) => r.name)).toEqual(["Manual", "Auto"]);
  expect(body().textContent).not.toContain("全面放行");
  expect(body().querySelector(".allows")).toBeNull();
  expect(body().querySelector(".sheet-foot")?.textContent).toBe("Manual 與 Auto 所有裝置共用。");
});

const items = () =>
  [...body().querySelectorAll<HTMLButtonElement>(".model-menu .item")].map((b) => ({
    name: b.querySelector("b")?.textContent,
    disabled: b.disabled,
    on: b.getAttribute("aria-pressed") === "true",
    tag: b.querySelector(".tag")?.textContent,
    faded: b.classList.contains("off"),
  }));

test.each([
  ["a phone", true, "超過本月 $5 上限"],
  ["a desktop", false, "達本月 $5 上限"],
])(
  "mobile-08 in %s: search, providers with this month's spending, one past its line faded with its tag",
  async (_, compact, tag) => {
    const log: string[] = [];
    await render(<Setup log={log} compact={compact} />);
    await press(modelButton());
    await frame();
    expect(body().querySelector("#model-menu-title")?.textContent).toBe("模型");
    const search = body().querySelector<HTMLInputElement>(".model-menu input") as HTMLInputElement;
    expect(search.placeholder).toBe("搜尋模型…");
    expect(
      [...body().querySelectorAll(".model-menu .grp")].map((g) => [
        g.firstElementChild?.textContent,
        g.lastElementChild?.textContent,
        g.lastElementChild?.classList.contains("t-warn"),
      ]),
    ).toEqual([
      ["Anthropic", "本月 $3.42", false],
      ["Gemini", "本月 $0.81", false],
      ["OpenRouter", "本月 $5.02 · 達上限", true],
    ]);
    expect(items()).toEqual([
      { name: "Claude Sonnet 5.5", disabled: false, on: true, tag: undefined, faded: false },
      { name: "Claude Opus 5.5", disabled: false, on: false, tag: undefined, faded: false },
      { name: "Gemini 4 Hydrogen", disabled: false, on: false, tag: undefined, faded: false },
      { name: "GPT-6", disabled: true, on: false, tag, faded: true },
    ]);
    await act(async () => {
      // oxlint-disable-next-line typescript/unbound-method
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      set?.call(search, "opus");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(items().map((i) => i.name)).toEqual(["Claude Opus 5.5"]);
    await press(body().querySelector(".model-menu .item") as HTMLElement);
    expect(log).toEqual(["model opus-5.5"]);
    expect(body().querySelector(".model-menu")).toBeNull();
    expect(body().querySelector(".switch-banner")).toBeNull();
  },
);

test("mobile-08: 推理強度, a stop and a name under the track for each level the model takes, the note", async () => {
  const log: string[] = [];
  await render(<Setup log={log} levels={["low", "medium", "high"]} />);
  await press(modelButton());
  await frame();
  const effort = body().querySelector(".effort") as HTMLElement;
  expect(effort.dataset["n"]).toBe("3");
  expect(effort.querySelector(".ehead")?.textContent).toBe("推理強度med");
  expect(
    [...effort.querySelectorAll(".elabels span")].map((s) => [s.textContent, s.className]),
  ).toEqual([
    ["low", ""],
    ["med", "on"],
    ["high", ""],
  ]);
  expect(effort.querySelectorAll(".pdot")).toHaveLength(3);
  expect(effort.textContent).toContain("越往右，想得越久，花費越多。");
  const thumb = effort.querySelector<HTMLInputElement>('input[type="range"]') as HTMLInputElement;
  expect([thumb.getAttribute("aria-label"), thumb.getAttribute("aria-valuetext")]).toEqual([
    "推理強度",
    "med",
  ]);
  // No style attribute of the page's own (CSP): Base UI's positions go through CSSOM.
  expect(effort.querySelector(".elabels [style], .pdots [style]")).toBeNull();
  await act(async () => {
    thumb.focus();
    thumb.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(log).toEqual(["effort high"]);
});

test("T116(d): a conversation with content: the models listed and off, the effort still set, the note word for word", async () => {
  const log: string[] = [];
  await render(<Setup log={log} compact bound />);
  await press(modelButton());
  await frame();
  expect(items().map((i) => [i.name, i.disabled])).toEqual([
    ["Claude Sonnet 5.5", true],
    ["Claude Opus 5.5", true],
    ["Gemini 4 Hydrogen", true],
    ["GPT-6", true],
  ]);
  expect(body().querySelector(".switch-banner")?.textContent).toBe(
    "推理強度可隨時調整；已有內容的對話若要換模型，請點回覆下方的分叉鈕。",
  );
  expect(body().textContent).not.toContain("以另一個模型接續對話");
  const thumb = body().querySelector<HTMLInputElement>('input[type="range"]') as HTMLInputElement;
  expect(thumb.disabled).toBe(false);
});

/** App's part in D8: the fork menu opened from a reply, then the banner over the composer. */
function Fork(p: { from: ForkFrom; log: unknown[] }) {
  const menus = useMenus();
  const [open, setOpen] = useState(true);
  const [fork, setFork] = useState<{ model: ModelRef; from: ForkFrom } | undefined>(undefined);
  return (
    <>
      {fork === undefined ? null : (
        <ForkBanner title={fork.from.title} onCancel={() => setFork(undefined)} />
      )}
      {open && menus !== undefined ? (
        <menus.ModelMenu
          models={MODELS}
          current={SONNET}
          spend={(x) => SPEND[x]}
          bound
          fork={p.from}
          phone
          onChoose={(model, from) => {
            p.log.push({ model, from });
            setOpen(false);
            if (from !== undefined) setFork({ model, from });
          }}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

test("T116(b): 從此處分叉: a pick gives the reply's entry with the model; the banner says where it forks from, with 取消", async () => {
  const log: unknown[] = [];
  const from: ForkFrom = { conv: "c1", entry: 7, title: "2026 旅遊行程規劃" };
  const { root } = await render(<Fork from={from} log={log} />);
  await frame();
  await frame();
  expect(body().querySelector("#model-menu-title")?.textContent).toBe("從此處分叉");
  // A fork may take another model even from a conversation with content.
  expect(items().map((i) => i.disabled)).toEqual([false, false, false, true]);
  expect(body().querySelector(".switch-banner")).toBeNull();
  await press(
    [...body().querySelectorAll<HTMLElement>(".model-menu .item")].find(
      (b) => b.querySelector("b")?.textContent === "Claude Opus 5.5",
    ) as HTMLElement,
  );
  expect(log).toEqual([{ model: { provider: "anthropic", id: "opus-5.5" }, from }]);
  const banner = root.querySelector(".fork-bar") as HTMLElement;
  expect(banner.querySelector(".what")?.textContent).toBe("從「2026 旅遊行程規劃」的這則回覆分叉");
  await press(button(banner, "取消"));
  expect(root.querySelector(".fork-bar")).toBeNull();
});
