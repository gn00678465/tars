import { A2uiSurface, type ReactCatalogComponent } from "@a2ui/react";
import { MessageProcessor, STRICT_VALIDATION, type SurfaceModel } from "@a2ui/web_core/v1_0";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { DASHBOARD_CATALOG_ID, dashboardCatalog } from "./catalog.tsx";
import "./dashboard.css";
import { detailSpec, sparkSpec } from "./specs.ts";
import type { DashboardView } from "./view.ts";

const path = (p: string) => ({ "@path": p });

const COMPONENTS = [
  {
    id: "root",
    component: "DashboardRoot",
    title: path("/title"),
    asOf: path("/asOf"),
    asOfFrom: path("/asOfFrom"),
    palette: path("/view/palette"),
    children: ["summary", "controls", "grid"],
  },
  {
    id: "summary",
    component: "DashboardSummary",
    stocks: path("/cards"),
    upcoming: path("/upcoming"),
    metric: path("/view/metric"),
  },
  {
    id: "controls",
    component: "DashboardControls",
    stocks: path("/cards"),
    market: path("/view/market"),
    kind: path("/view/kind"),
    sort: path("/view/sort"),
    palette: path("/view/palette"),
  },
  {
    id: "grid",
    component: "StockGrid",
    stocks: path("/cards"),
    market: path("/view/market"),
    kind: path("/view/kind"),
    sort: path("/view/sort"),
    children: { componentId: "card", path: "/stocks" },
  },
  // Below a card, paths are relative to its item in /stocks.
  { id: "card", component: "StockCard", stock: path("card"), spark: "spark", detail: "detail" },
  { id: "spark", component: "VegaChart", spec: path("spark"), height: 44 },
  { id: "detail", component: "VegaChart", spec: path("detail"), height: 220 },
].map((c) => ({ ...c, "@catalogId": DASHBOARD_CATALOG_ID }));

export function dataModelOf(view: DashboardView) {
  return {
    view: { market: "all", kind: "all", sort: "default", palette: "tw", metric: "1m" },
    title: view.title,
    asOf: view.asOf,
    asOfFrom: view.asOfFrom,
    upcoming: view.upcoming,
    cards: view.stocks,
    stocks: view.stocks.map((s) => ({ card: s, spark: sparkSpec(s), detail: detailSpec(s) })),
  };
}

/**
 * A new day changes only which events are past. Rebuilding the surface would reset the owner's
 * filters, sort, palette and open cards and redraw every chart, so write only the paths it changes.
 */
function showDay(surface: SurfaceModel<ReactCatalogComponent>, view: DashboardView) {
  surface.dataModel.set("/upcoming", view.upcoming);
  surface.dataModel.set("/cards", view.stocks);
  view.stocks.forEach((s, i) => surface.dataModel.set(`/stocks/${i}/card`, s));
}

export type Built =
  | { readonly ok: true; readonly surface: SurfaceModel<ReactCatalogComponent> }
  | { readonly ok: false; readonly problem: string };

export function buildDashboard(callId: string, view: DashboardView): Built {
  const processor = new MessageProcessor<ReactCatalogComponent>([dashboardCatalog], () => {}, {
    validationConfig: { ...STRICT_VALIDATION, targetVersion: "1.0" },
  });
  const surfaceId = `dashboard-${callId}`;
  try {
    processor.processMessages({
      version: "1.0",
      createSurface: {
        surfaceId,
        catalogId: DASHBOARD_CATALOG_ID,
        components: COMPONENTS,
        dataModel: dataModelOf(view),
      },
    } as never);
  } catch (e) {
    return { ok: false, problem: e instanceof Error ? e.message : String(e) };
  }
  const surface = processor.getSurfaces().get(surfaceId);
  return surface === undefined ? { ok: false, problem: "no surface" } : { ok: true, surface };
}

export default function DashboardSurface({
  callId,
  view,
  invalid,
}: {
  callId: string;
  view: DashboardView;
  invalid: ReactNode;
}) {
  const [built] = useState(() => buildDashboard(callId, view));
  const written = useRef(view);
  useEffect(() => {
    if (!built.ok || written.current === view) return;
    written.current = view;
    showDay(built.surface, view);
  }, [built, view]);
  if (!built.ok) return invalid;
  return <A2uiSurface surface={built.surface} />;
}
