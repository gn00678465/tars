import type { WireItem } from "@tars/protocol";
import { readDrawnView, UI_BASIC } from "@tars/protocol/ui-view";
import { lazy, type ReactNode, Suspense, useMemo } from "react";
import type { DrawnText } from "../../drawn/state.ts";

/** A2UI and the catalogs, in their own chunk: they must not share one with zod 4. */
const ScreenSurface = lazy(() => import("./ScreenSurface.tsx"));

type ToolCall = Extract<WireItem, { kind: "tool_call" }>;

/** Roots that say themselves that TARS made them; any other root gets the page's frame. */
const FRAMED = ["Panel", "Chart"];

export function readScreen(text: string) {
  try {
    const read = readDrawnView(JSON.parse(text));
    return read.ok ? read.view : undefined;
  } catch {
    return undefined;
  }
}

export default function ScreenCard({
  call,
  input,
  step,
}: {
  call: ToolCall;
  input: DrawnText;
  step: ReactNode;
}) {
  const text = input.kind === "text" ? input.text : undefined;
  const view = useMemo(() => (text === undefined ? undefined : readScreen(text)), [text]);
  const line = (s: string) => (
    <>
      <p className="ui-form-fallback">{s}</p>
      {step}
    </>
  );
  if (input.kind === "loading") return line("畫面資料較大，正在向本機端讀取完整內容…");
  if (view === undefined) return line("畫面內容不完整或格式不對，無法顯示。");
  const root = view.components.find((c) => c.id === "root");
  const surface = (
    <Suspense fallback={null}>
      <ScreenSurface
        key={call.callId}
        callId={call.callId}
        spec={{ components: view.components, dataModel: view.dataModel, basic: UI_BASIC }}
        invalid={line("畫面的格式不對，無法顯示。")}
      />
    </Suspense>
  );
  if (root !== undefined && FRAMED.includes(root.component)) return surface;
  return (
    <section className="ui-view" aria-label="畫面（由 TARS 產生）">
      <header className="ui-view-head">畫面（由 TARS 產生）</header>
      {surface}
    </section>
  );
}
