// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { PALETTES } from "../settings/effects.ts";
import { HALO_RINGS } from "./palettes.ts";

const css = (path: string) => readFileSync(join(import.meta.dirname, path), "utf8");
const rgb = (c: readonly number[]) => c.join(" ");

test("halo.css glints each palette in its second ring, dark and light", () => {
  const rules = css("halo.css");
  for (const p of PALETTES) {
    const ring = (prefix: string) =>
      new RegExp(
        `\\n${prefix}\\[data-halo-palette="${p}"\\] \\{\\s*--halo-ring-rgb: ([\\d ]+);`,
      ).exec(rules)?.[1];
    expect(ring(""), p).toBe(rgb(HALO_RINGS[p].light[1]));
    expect(ring("\\.dark "), p).toBe(rgb(HALO_RINGS[p].dark[1]));
  }
});

test("the settings page's swatches are each palette's dark rings, inside to outside", () => {
  const rules = css("../components/settings/effects.css");
  for (const p of PALETTES) {
    const body = new RegExp(`\\.fx-swatch\\[data-palette="${p}"\\] \\{([^}]*)\\}`).exec(rules)?.[1];
    const stops = [...(body ?? "").matchAll(/rgb\(([\d ]+)\)/g)].map((m) => m[1]);
    expect(stops, p).toEqual(HALO_RINGS[p].dark.map(rgb));
  }
});
