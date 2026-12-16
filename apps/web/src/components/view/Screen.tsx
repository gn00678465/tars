import type { WireItem } from "@tars/protocol";
import { lazy, type ReactNode, Suspense } from "react";
import type { DrawnText } from "../../drawn/state.ts";
import { Guard } from "../UiForm.tsx";

/** Lazy, so the screen code stays out of the first visit's JS budget (bundle.test.ts). */
const ScreenCard = lazy(() => import("./ScreenCard.tsx"));
const LegacyCard = lazy(() => import("./LegacyCard.tsx"));

/** Calls from before ui_show drew screens: shown as tables, never drawn as they were. */
export const LEGACY_DRAWN: readonly string[] = ["chart_show", "dashboard_show"];

type ToolCall = Extract<WireItem, { kind: "tool_call" }>;

export function Screen(props: { call: ToolCall; input: DrawnText; step: ReactNode }) {
  const Card = LEGACY_DRAWN.includes(props.call.name) ? LegacyCard : ScreenCard;
  return (
    <Guard step={props.step} noun="畫面">
      <Suspense fallback={null}>
        <Card {...props} />
      </Suspense>
    </Guard>
  );
}
