// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, test } from "vite-plus/test";
import { button, render, unmountAll } from "../render.ts";
import { ContextRing, ContextSheet, tokens } from "./ContextSheet.tsx";

afterEach(() => {
  document.body.innerHTML = "";
});

const context = {
  contextUsed: 48_200,
  contextLimit: 200_000,
  warnRatio: 0.6,
  compactRatio: 0.75,
  autoCompact: false,
};

test("tokens as the prototype says them", () => {
  expect([
    tokens(950),
    tokens(48_200),
    tokens(200_000),
    tokens(1_000_000),
    tokens(1_500_000),
  ]).toEqual(["950", "48k", "200k", "1M", "1.5M"]);
});

test("E1: the ring says the share used, drawn by SVG attributes, and turns at the warn and stop lines", async () => {
  const ring = async (used: number) => {
    unmountAll();
    const { root } = await render(
      <ContextRing
        context={{ ...context, contextUsed: used }}
        onOpen={() => undefined}
        open={false}
      />,
    );
    const fill = root.querySelector("circle.fill") as SVGCircleElement;
    return [
      root.querySelector("button")?.getAttribute("aria-label"),
      fill.getAttribute("class"),
      fill.getAttribute("stroke-dasharray"),
      root.querySelector("[style]"),
    ];
  };
  expect(await ring(48_200)).toEqual(["Context 已用 24%", "fill", "12.1 50.3", null]);
  expect(await ring(120_000)).toEqual(["Context 已用 60%", "fill warn", "30.2 50.3", null]);
  expect(await ring(260_000)).toEqual(["Context 已用 100%", "fill error", "50.3 50.3", null]);
});

test("mobile-09: Context, used of the limit with the share, a grey bar, 壓縮對話; no split by layer", async () => {
  const asked: (string | undefined)[] = [];
  await render(
    <ContextSheet
      context={{ ...context, contextUsed: 68_000 }}
      blocked={undefined}
      onCompact={(f) => asked.push(f)}
      onClose={() => undefined}
      phone
    />,
  );
  const root = document.body;
  expect(root.querySelector("#context-title")?.textContent).toBe("Context");
  expect(root.querySelector(".used")?.textContent).toBe("68k ／ 200k · 34%");
  const bar = root.querySelector('[role="progressbar"]') as SVGElement;
  expect(bar.tagName).toBe("svg");
  expect(bar.getAttribute("aria-valuenow")).toBe("34");
  expect(bar.querySelector(".fill")?.getAttribute("width")).toBe("34");
  expect(root.textContent).not.toMatch(/※|第 0|第 2|第 3/);
  await act(async () => button(root, "壓縮對話").click());
  expect(asked).toEqual([undefined]);
});

test("E2, E3: the figures kept; a blocked or too long request cannot go, and says why", async () => {
  const sheet = (blocked: string | undefined, focus?: string) =>
    render(
      <ContextSheet
        context={context}
        blocked={blocked}
        {...(focus === undefined ? {} : { focus })}
        onCompact={() => undefined}
        onClose={() => undefined}
        phone={false}
      />,
    );
  // The sheet is a popup under document.body, not in the element it was rendered into.
  await sheet(undefined);
  const root = document.body;
  expect([...root.querySelectorAll("dd")].map((d) => d.textContent)).toEqual([
    "還沒有回合",
    "還沒有壓縮過",
    "自動壓縮關閉",
  ]);
  unmountAll();
  await sheet("回合進行中");
  expect(button(document.body, "壓縮對話").disabled).toBe(true);
  expect(document.body.querySelector('.compact-acts [role="status"]')?.textContent).toBe(
    "回合進行中",
  );
  unmountAll();
  await sheet(undefined, "字".repeat(501));
  expect(button(document.body, "壓縮對話").disabled).toBe(true);
  expect(document.body.querySelector('.compact-acts [role="status"]')?.textContent).toBe(
    "要保留的說明最多 500 字，目前 501 字",
  );
});

test("the bar caps at 100 and says a state past the lines in warn, as the ring", async () => {
  const bar = async (used: number) => {
    unmountAll();
    await render(
      <ContextSheet
        context={{ ...context, contextUsed: used }}
        blocked={undefined}
        onCompact={() => undefined}
        onClose={() => undefined}
        phone={false}
      />,
    );
    const p = document.body.querySelector('[role="progressbar"]') as SVGElement;
    return [
      p.getAttribute("aria-label"),
      p.getAttribute("aria-valuenow"),
      p.querySelector(".fill")?.getAttribute("class"),
    ];
  };
  expect(await bar(48_200)).toEqual(["Context 用量", "24", "fill"]);
  expect(await bar(140_000)).toEqual(["Context 用量", "70", "fill warn"]);
  expect(await bar(150_000)).toEqual(["Context 用量", "75", "fill error"]);
  expect(await bar(260_000)).toEqual(["Context 用量", "100", "fill error"]);
});

test("an estimate after compaction says so", async () => {
  await render(
    <ContextSheet
      context={{ ...context, estimated: true }}
      blocked={undefined}
      onCompact={() => undefined}
      onClose={() => undefined}
      phone
    />,
  );
  expect(document.body.querySelector(".used")?.textContent).toBe("約 48k ／ 200k · 24%");
  expect(document.body.textContent).toContain("壓縮後的估計，下一則訊息後更新");
});
