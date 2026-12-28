// The page side of test/e2e/web-approve.ts: this tree's apps/web built as tools/visual builds it,
// and a headless Chromium. Here so that playwright-core and vite resolve from apps/web.
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";
import { build } from "vite-plus";
import { assetsInlineLimit } from "../../headers.ts";
import { resolveChromium } from "../chromium.ts";

export type { Browser, BrowserContextOptions, Page };

const web = new URL("../..", import.meta.url).pathname;

/** Builds this tree's page into `out`, without the Cloudflare and _headers plugins. */
export async function buildApp(out: string): Promise<void> {
  process.env.NODE_ENV = "production";
  await build({
    configFile: false,
    mode: "production",
    root: web,
    logLevel: "warn",
    plugins: [react(), tailwindcss()],
    resolve: { alias: { "@": `${web}src` } },
    build: { outDir: out, emptyOutDir: true, assetsInlineLimit },
  });
}

/** Chromium as tools/visual uses it; CHROMIUM overrides the path. HOME is the run's own. */
export function launch(home: string): Promise<Browser> {
  return chromium.launch({
    executablePath: resolveChromium(),
    headless: true,
    env: { ...process.env, HOME: home },
  });
}

/** Prints what the page throws or logs as an error, under `label`, into the run's output. */
export function watch(page: Page, label: string): void {
  page.on("pageerror", (err) => console.log(`[${label}] pageerror ${err.message}`));
  page.on("requestfailed", (r) =>
    console.log(`[${label}] request failed ${r.url()} ${r.failure()?.errorText ?? ""}`),
  );
  page.on("websocket", (ws) => ws.on("close", () => console.log(`[${label}] websocket closed`)));
  page.on("console", (m) => {
    if (m.type() === "error") console.log(`[${label}] console ${m.text()}`);
  });
}
