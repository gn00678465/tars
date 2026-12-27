// @vitest-environment jsdom
import { noticeTone } from "../testing.ts";
import { act } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { button, render } from "../render.ts";
import { ErrorCard } from "./ErrorCard.tsx";

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

test("a key the provider refused: icon, what happened and what it means, the command copied", async () => {
  const written: string[] = [];
  vi.stubGlobal("navigator", {
    clipboard: { writeText: async (t: string) => void written.push(t) },
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { root } = await render(<ErrorCard code="auth" provider="openrouter" />);
    const card = root.querySelector(".task-notice") as HTMLElement;
    expect([noticeTone(card), card.getAttribute("role")]).toEqual(["task-notice error", "status"]);
    expect(card.querySelector(".task-notice-title svg")).not.toBeNull();
    expect(root.querySelector(".task-notice-title")?.textContent).toBe(
      "供應商拒絕了 API 金鑰（401）",
    );
    expect(root.querySelector(".task-notice-desc")?.textContent).toBe(
      "OpenRouter 回絕這個金鑰。請在本機終端重新設定金鑰。",
    );
    expect(root.querySelector(".cli-copy-cmd")?.textContent).toBe("tars llm key set openrouter");
    await act(async () => button(root, "複製指令").click());
    expect(written).toEqual(["tars llm key set openrouter"]);
    expect(root.querySelector(".cli-copy-row button")?.textContent).toBe("已複製");
    // As the prototype: back to 複製指令 after 1.8 s.
    await act(async () => void vi.advanceTimersByTime(1_799));
    expect(root.querySelector(".cli-copy-row button")?.textContent).toBe("已複製");
    await act(async () => void vi.advanceTimersByTime(1));
    expect(root.querySelector(".cli-copy-row button")?.textContent).toBe("複製指令");
  } finally {
    vi.useRealTimers();
  }
});

test.each<[string, string, string, string | undefined]>([
  ["turn_cap", "task-notice warn", undefined, undefined],
  ["budget_stopped", "task-notice warn", undefined, undefined],
  [
    "provider_spend_limit",
    "task-notice error",
    "這個回合已停止。請到 Gemini 的帳號頁調整上限，或改用其他 provider。",
    undefined,
  ],
  ["fork_point_invalid", "task-notice warn", undefined, undefined],
] as [string, string, string, string | undefined][])(
  "%s: its severity, what it means, and a command when there is one",
  async (code, tone, desc, command) => {
    const { root } = await render(<ErrorCard code={code} provider="gemini" />);
    expect(noticeTone(root.querySelector(".task-notice"))).toBe(tone);
    expect(root.querySelector(".task-notice-desc")?.textContent).toBe(desc);
    expect(root.querySelector(".cli-copy-cmd")?.textContent).toBe(command);
  },
);

test("no clipboard: it says so, and the command is still there to select", async () => {
  vi.stubGlobal("navigator", {});
  const { root } = await render(<ErrorCard code="no_key" provider={undefined} />);
  expect(root.querySelector(".task-notice-desc")?.textContent).toBe(
    "本機的系統金鑰庫沒有 這家 provider 的金鑰。請在本機終端設定。",
  );
  expect(root.querySelector(".cli-copy-cmd")?.textContent).toBe("tars llm key set <provider>");
  await act(async () => button(root, "複製指令").click());
  expect(root.querySelector("[role=alert]")?.textContent).toBe(
    "無法寫入剪貼簿，請手動選取上面的指令",
  );
});

test("a reason with nothing to run shows only what happened; an unknown code shows as itself", async () => {
  const known = await render(<ErrorCard code="stream_interrupted" provider="anthropic" />);
  expect(known.root.textContent).toBe("回應中途斷線已收到的文字保留在上面。可以再送一次。");
  expect(known.root.querySelector("button")).toBeNull();
  known.unmount();
  const unknown = await render(<ErrorCard code="something_new" provider="anthropic" />);
  expect(unknown.root.textContent).toBe("錯誤：something_new");
  expect(noticeTone(unknown.root.querySelector(".task-notice"))).toBe("task-notice error");
});

const texts = async (code: string, data: Record<string, string | number>, provider?: string) => {
  document.body.innerHTML = "";
  const { root } = await render(<ErrorCard code={code} provider={provider} data={data} />);
  return {
    tone: noticeTone(root.querySelector(".task-notice")),
    title: root.querySelector(".task-notice-title")?.textContent,
    desc: root.querySelector(".task-notice-desc")?.textContent,
    fix: root.querySelector(".cli-copy-cmd")?.textContent ?? null,
  };
};

test("a stop from a local end older than the owner's keys says no amount", async () => {
  const data = { provider: "gemini", spentUsd: 951.2, stopUsd: 950, quotaUsd: 1000, turnUsd: 1 };
  for (const code of ["budget_stopped", "daily_cap", "turn_cap", "prices_stale"]) {
    const t = await texts(code, data);
    expect([t.tone, t.fix]).toEqual(["task-notice warn", null]);
    expect(`${t.title}${t.desc ?? ""}`).not.toMatch(/花費|預算|單價|價目|USD|\d/);
  }
});

test.each(["auth", "no_key"])(
  "%s with byok: the button opens that provider's settings, the command is behind it",
  async (code) => {
    const opened: string[] = [];
    const { root } = await render(
      <ErrorCard
        code={code}
        provider="anthropic"
        data={{ provider: "openai" }}
        onProvider={(p) => opened.push(p)}
      />,
    );
    expect(root.querySelector(".task-notice-desc")?.textContent).toContain("到供應商設定");
    const details = root.querySelector("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector(".cli-copy-cmd")?.textContent).toBe("tars llm key set openai");
    await act(async () => button(root, "前往 OpenAI 設定").click());
    expect(opened).toEqual(["openai"]);
  },
);

test("a provider the settings do not have keeps the command", async () => {
  const { root } = await render(
    <ErrorCard code="auth" provider="somewhere" onProvider={() => undefined} />,
  );
  expect(root.querySelector("details")).toBeNull();
  expect(root.querySelector(".cli-copy-cmd")?.textContent).toBe("tars llm key set somewhere");
});

test("C2: 429 says how many retries; the keyring card says how to unlock it", async () => {
  const limited = await texts("rate_limited", { provider: "anthropic", attempts: 3 });
  expect([limited.tone, limited.title, limited.desc]).toEqual([
    "task-notice warn",
    "流量限制（HTTP 429）",
    "已退避重試 2 次仍被限流，請稍後再試。",
  ]);
  const keyring = await texts("keyring_unavailable", {});
  expect([keyring.tone, keyring.title, keyring.desc]).toEqual([
    "task-notice error",
    "讀不到本機系統金鑰庫",
    "本機需要登入桌面環境才能解鎖金鑰庫。解鎖後再送一次。",
  ]);
});

test("C1: the request limit and the provider account's limit", async () => {
  expect((await texts("request_limit", { max: 20 })).title).toBe("達到單回合請求次數上限（20 次）");
  expect((await texts("provider_spend_limit", { provider: "anthropic" })).title).toBe(
    "Anthropic 帳號的用量上限已到",
  );
});
