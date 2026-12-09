import type { WireItem } from "@tars/protocol";
import { lazy, type ReactNode, Suspense } from "react";
import type { DrawnText } from "../drawn/state.ts";
import { Guard } from "./UiForm.tsx";

const DashboardCard = lazy(() => import("./DashboardCard.tsx"));

export const DASHBOARD_SHOW = "dashboard_show";

export function Dashboard(props: {
  call: Extract<WireItem, { kind: "tool_call" }>;
  input: DrawnText;
  step: ReactNode;
}) {
  return (
    <Guard step={props.step} noun="儀表板">
      <Suspense fallback={null}>
        <DashboardCard {...props} />
      </Suspense>
    </Guard>
  );
}
