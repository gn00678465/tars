import { resolve } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite-plus";
import { assetsInlineLimit, headersPlugin } from "./headers.ts";

/**
 * Tests run under Node, where vega-canvas resolves to its Node build, which imports the optional
 * "canvas" package Vite cannot find. jsdom stands in for the browser, so tests take the browser
 * build the page itself ships.
 */
const vegaCanvasInTests: Plugin = {
  name: "tars-vega-canvas-in-tests",
  enforce: "pre",
  async resolveId(id, importer, options) {
    if (id !== "vega-canvas") return null;
    const found = await this.resolve(id, importer, { ...options, skipSelf: true });
    return found === null
      ? null
      : found.id.replace(/vega-canvas\.node\.js$/, "vega-canvas.browser.js");
  },
};

// P3 (research/frontend-stack-a2ui.md §10): type checks only run with both lint options on, and
// the plugin writes .wrangler/ during a build, which check must not read.
const generated = ["dist/**", ".wrangler/**", ".visual/**", "worker/worker-configuration.d.ts"];

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    cloudflare(),
    headersPlugin(process.env.APP_HOST),
    ...(process.env.VITEST === undefined ? [] : [vegaCanvasInTests]),
  ],
  // shadcn's components import from @/; the phases after P0 add them.
  resolve: { alias: { "@": resolve(import.meta.dirname, "src") } },
  build: { assetsInlineLimit },
  // vendor/ is upstream's text as is, so it compares byte for byte with the version it names.
  fmt: { ignorePatterns: [...generated, "src/vendor/**"] },
  lint: {
    ignorePatterns: generated,
    options: { typeAware: true, typeCheck: true },
    jsPlugins: ["./tools/lint/sprite-owner.ts"],
    rules: { "tars/sprite-owner": "error" },
  },
  // .visual/ holds the base tree that tools/visual extracts, tests and all.
  test: {
    exclude: ["**/node_modules/**", ".visual/**"],
    setupFiles: ["src/test-setup.ts"],
    // After-hooks in the order written, the setup's first: it unmounts the roots a test left
    // (render.ts) while their portals are still in the body a file's own afterEach then empties.
    sequence: { hooks: "list" },
  },
});
