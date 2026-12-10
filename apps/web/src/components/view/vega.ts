/**
 * The page's CSP (headers.ts) allows no eval, so expressions run in Vega's own interpreter (ast),
 * and no inline <style>, so no default style, actions menu or tooltip handler.
 */
import embed from "vega-embed";
import type { VegaLiteSpec } from "./specs.ts";

const refuse = () => Promise.reject(new Error("the dashboard loads nothing"));
const loader = {
  load: refuse,
  sanitize: refuse,
  http: refuse,
  file: refuse,
  options: {},
  fileAccess: false,
};

export async function draw(
  el: HTMLElement,
  spec: VegaLiteSpec,
  height: number | undefined,
): Promise<() => void> {
  const result = await embed(el, height === undefined ? spec : { ...spec, height }, {
    mode: "vega-lite",
    renderer: "svg",
    actions: false,
    tooltip: false,
    defaultStyle: false,
    ast: true,
    loader: loader as never,
  });
  return () => result.finalize();
}
