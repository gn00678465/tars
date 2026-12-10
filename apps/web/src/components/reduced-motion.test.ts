// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";

const dir = import.meta.dirname;
const css = readFileSync(join(dir, "..", "app.css"), "utf8");
const ui = readdirSync(join(dir, "ui"))
  .filter((f) => f.endsWith(".tsx"))
  .map((f) => readFileSync(join(dir, "ui", f), "utf8"))
  .join("\n");

/** The reduced-motion block that stops the overlays: its selectors, each on its own. */
function stopped(): string[] {
  const blocks = css.split("@media (prefers-reduced-motion: reduce)").slice(1);
  const block = blocks.find((b) => b.includes(".voice-halo"));
  if (block === undefined) return [];
  const head = block.slice(block.indexOf("{") + 1, block.indexOf("{", block.indexOf("{") + 1));
  return head
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

test("T125 (a): app.css stops the overlays and the voice halo under reduced motion, by components/ui's own slot names", () => {
  const selectors = stopped();
  const slots = selectors.flatMap((s) => /^\[data-slot="([^"]+)"\]$/.exec(s)?.[1] ?? []);
  // D11 5's list; the drawer's sliding part is its popup, so both of its parts are there.
  expect(slots).toEqual(
    expect.arrayContaining([
      "drawer-content",
      "drawer-popup",
      "drawer-overlay",
      "dialog-content",
      "dialog-overlay",
      "popover-content",
      "sheet-content",
      "sheet-overlay",
    ]),
  );
  expect(selectors).toEqual(expect.arrayContaining([".voice-halo", ".voice-bars i"]));
  for (const slot of slots) expect(ui, slot).toContain(`data-slot="${slot}"`);
  expect(css).toMatch(/animation: none !important;\s*transition: none !important;/);
});

test("app.css stops every TARS sprite under reduced motion, over each pose's own animation", () => {
  expect(css).toMatch(
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.tars-sprite \{\s*animation: none !important;/,
  );
});
