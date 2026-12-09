import type { WireItem } from "@tars/protocol";
import { lazy, type ReactNode, Suspense } from "react";
import type { DrawnText } from "../drawn/state.ts";
import { Guard } from "./UiForm.tsx";

/** Lazy, so the chart code stays out of the first visit's JS budget (bundle.test.ts). */
const ChartCard = lazy(() => import("./ChartCard.tsx"));

export const CHART_SHOW = "chart_show";

export function Chart(props: {
  call: Extract<WireItem, { kind: "tool_call" }>;
  input: DrawnText;
  step: ReactNode;
}) {
  return (
    <Guard step={props.step} noun="圖表">
      <Suspense fallback={null}>
        <ChartCard {...props} />
      </Suspense>
    </Guard>
  );
}
