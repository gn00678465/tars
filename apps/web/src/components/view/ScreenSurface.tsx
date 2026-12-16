/**
 * The A2UI half of a ui_show screen, in its own chunk with A2UI and the catalogs. Nothing here
 * imports zod or @tars/protocol's index: A2UI brings zod 3, the page has zod 4.
 */
import { A2uiSurface, type ReactCatalogComponent } from "@a2ui/react";
import { MessageProcessor, STRICT_VALIDATION, type SurfaceModel } from "@a2ui/web_core";
import { basicCatalog, injectBasicCatalogStyles } from "@a2ui/web_core/catalogs/basic/v1";
import { type ReactNode, useState } from "react";
import { VIEW_CATALOG_ID, viewCatalog } from "./catalog.tsx";
import "./view.css";

/** The screen as readDrawnView passed it: components and the filled-in data model. */
export interface ScreenSpec {
  readonly components: readonly { readonly id: string; readonly component: string }[];
  readonly dataModel: Record<string, unknown>;
  /** The page's names for what A2UI's basic catalog draws. */
  readonly basic: readonly string[];
}

export type Built =
  | { readonly ok: true; readonly surface: SurfaceModel<ReactCatalogComponent> }
  | { readonly ok: false; readonly problem: string };

/**
 * One processor per screen, strictly validated. The page names each component's catalog, never
 * the model; a root Chart says itself that TARS made it, as a Panel does.
 */
export function buildScreen(callId: string, spec: ScreenSpec): Built {
  const processor = new MessageProcessor<ReactCatalogComponent>(
    [basicCatalog as never, viewCatalog],
    () => {},
    { validationConfig: { ...STRICT_VALIDATION, targetVersion: "1.0" } },
  );
  const components = spec.components.map((c) => ({
    ...c,
    ...(c.id === "root" && c.component === "Chart" ? { framed: true } : {}),
    "@catalogId": spec.basic.includes(c.component) ? basicCatalog.id : VIEW_CATALOG_ID,
  }));
  const surfaceId = `view-${callId}`;
  try {
    processor.processMessages({
      version: "1.0",
      createSurface: {
        surfaceId,
        catalogId: VIEW_CATALOG_ID,
        components,
        dataModel: spec.dataModel,
      },
    } as never);
  } catch (e) {
    return { ok: false, problem: e instanceof Error ? e.message : String(e) };
  }
  const surface = processor.getSurfaces().get(surfaceId);
  return surface === undefined ? { ok: false, problem: "no surface" } : { ok: true, surface };
}

let styled = false;

export default function ScreenSurface({
  callId,
  spec,
  invalid,
}: {
  callId: string;
  spec: ScreenSpec;
  invalid: ReactNode;
}) {
  if (!styled) {
    injectBasicCatalogStyles();
    styled = true;
  }
  // Built once per call: the owner's filters, sort and palette live in its data model.
  const [built] = useState(() => buildScreen(callId, spec));
  if (!built.ok) return invalid;
  return <A2uiSurface surface={built.surface} />;
}
