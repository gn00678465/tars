// @vitest-environment node
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite-plus";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { assetsInlineLimit } from "./headers.ts";

/**
 * Under this much JS a first visit loads, gzipped: M5's redesign measured m bytes and the limit is
 * ceil(m / 1000) * 1000 + 2000, never past 262,144 (M5-D19); past it, the mode and model menus,
 * the question card, voice, the MCP page and the Context sheet go to lazy chunks first.
 * Measured 248,474 after the redesign, with the mode and model menus, the full-access
 * confirmation, the recorder and the MCP page in lazy chunks; 251,322 with chart_show, its
 * drawing in a lazy chunk; 253,623 with dashboard_show; 254,947 with reviews and drawn inputs
 * read in parts; 257,001 with streamed voice and the halo played from the microphone.
 * Measured by this file's own build, which leaves out the Cloudflare and _headers plugins: they
 * do not change the page's chunks.
 */
const FIRST_LOAD_LIMIT = Math.ceil(257_001 / 1000) * 1000 + 2000;

/** Strings only zod 3 has, and only zod 4 has (research/a2ui_proto_result.md, Zod 4 (4)). */
const ZOD3 = "Unrecognized key(s) in object";
const ZOD4 = "_zod";
/** A string only A2UI's basic catalog has: the prefix of its elements. */
const A2UI = "a2ui-basic";

const out = mkdtempSync(join(tmpdir(), "tars-web-bundle-"));
let html = "";
const js = new Map<string, string>();
const css = new Map<string, string>();
const fonts: string[] = [];
const assets: string[] = [];

beforeAll(async () => {
  // Vitest sets NODE_ENV to test, which would build React's development code.
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  await build({
    configFile: false,
    mode: "production",
    root: import.meta.dirname,
    logLevel: "silent",
    plugins: [react(), tailwindcss()],
    resolve: { alias: { "@": join(import.meta.dirname, "src") } },
    build: { outDir: out, emptyOutDir: true, assetsInlineLimit },
  }).finally(() => {
    process.env.NODE_ENV = env;
  });
  html = readFileSync(join(out, "index.html"), "utf8");
  for (const f of readdirSync(join(out, "assets")))
    for (const [ext, map] of [
      [".js", js],
      [".css", css],
    ] as const)
      if (f.endsWith(ext)) map.set(`/assets/${f}`, readFileSync(join(out, "assets", f), "utf8"));
  fonts.push(...readdirSync(join(out, "assets")).filter((f) => f.endsWith(".woff2")));
  assets.push(...readdirSync(join(out, "assets"), { recursive: true, encoding: "utf8" }));
}, 120_000);

afterAll(() => rmSync(out, { recursive: true, force: true }));

/** The scripts index.html loads or preloads. */
const entries = () =>
  [...html.matchAll(/<(?:script[^>]*\ssrc|link[^>]*rel="modulepreload"[^>]*\shref)="([^"]+)"/g)]
    .map((m) => m[1] as string)
    .filter((src) => js.has(src));

/**
 * A chunk's imports, as paths like the HTML's: static ones are `import"./x.js"` and
 * `from"./x.js"`, dynamic ones `import(`./x.js`)` (vite's minified output). A chunk's imports
 * are relative to /assets/. Known limit: only literal paths are read; an import() of a variable
 * or a built string is missed. The test below that every chunk is reached catches a chunk only
 * such an import loads.
 */
const imports = (src: string, dynamic: boolean) => {
  const code = js.get(src) as string;
  const re = dynamic
    ? /\bimport\(\s*["'`]\.\/([^"'`]+\.js)["'`]\s*\)/g
    : /(?:\bfrom|\bimport)\s*["'`]\.\/([^"'`]+\.js)["'`]/g;
  return [...code.matchAll(re)].map((m) => `/assets/${m[1] as string}`);
};

/** Every chunk reachable from the starts, following static imports and, if asked, dynamic. */
const reach = (dynamic: boolean, starts = entries()) => {
  const seen = new Set<string>();
  const next = [...starts];
  for (let src = next.pop(); src !== undefined; src = next.pop()) {
    if (seen.has(src)) continue;
    seen.add(src);
    next.push(...imports(src, false), ...(dynamic ? imports(src, true) : []));
  }
  return seen;
};

/** What a first visit fetches before any import(): the entries and what they import, transitively. */
const firstLoad = () => [...reach(false)];

/** Chunks only an import() reaches: fetched when a form is first drawn. */
const later = () => {
  const first = reach(false);
  return [...reach(true)].filter((src) => !first.has(src));
};

test("every chunk is reached from index.html, so none escapes the checks below", () => {
  expect([...reach(true)].sort()).toEqual([...js.keys()].sort());
});

test("a first visit loads no zod 3 and about as much JS as before A2UI", () => {
  const first = firstLoad();
  expect(first.length).toBeGreaterThan(0);
  for (const src of first) expect(js.get(src), src).not.toContain(ZOD3);
  // The marker is real: @tars/protocol's zod 4 is on the first load.
  expect(first.some((src) => js.get(src)?.includes(ZOD4))).toBe(true);
  const gzip = first.reduce((n, src) => n + gzipSync(js.get(src) as string).length, 0);
  console.log(`first load: ${first.join(", ")} = ${gzip} bytes gzip`);
  expect(gzip).toBeLessThan(FIRST_LOAD_LIMIT);
  // The stylesheets, to compare phase by phase; no limit yet (m4_web_stack_design.md 7).
  const styles = [...css.values()];
  console.log(
    `first load CSS: ${styles.reduce((n, c) => n + c.length, 0)} bytes, ${styles.reduce((n, c) => n + gzipSync(c).length, 0)} gzip`,
  );
});

test("A2UI and its zod 3 come only by import(), and nothing so loaded has zod 4", () => {
  const late = later();
  expect(late.some((src) => js.get(src)?.includes(A2UI))).toBe(true);
  expect(late.some((src) => js.get(src)?.includes(ZOD3))).toBe(true);
  // A2uiCard and what it imports must not pull @tars/protocol's zod 4 in (m4_design_a2ui.md 6.2),
  // whether into its own chunk or a shared one only it loads.
  for (const src of late) expect(js.get(src), src).not.toContain(ZOD4);
  console.log(
    `later: ${late.map((src) => `${src} = ${gzipSync(js.get(src) as string).length}`).join(", ")} bytes gzip`,
  );
});

test("a chunk A2UI shares with the first load holds neither A2UI nor its zod 3", () => {
  const first = reach(false);
  const late = later();
  // What the late chunks import statically and the first load has too: react and the like.
  const shared = [...reach(false, late)].filter((src) => first.has(src));
  const list = `shared chunks: ${shared.join(", ") || "none"}`;
  for (const src of shared) {
    const code = js.get(src) as string;
    expect(code.includes(ZOD3), `${src} has zod 3; ${list}`).toBe(false);
    expect(code.includes(A2UI), `${src} has A2UI; ${list}`).toBe(false);
  }
});

test("T90 the Plugin page comes only by import(): its add dialog's button is in no first-load file", () => {
  const BUTTON = "建立並前往授權";
  for (const src of firstLoad()) expect(js.get(src)?.includes(BUTTON), src).toBe(false);
  expect(later().some((src) => js.get(src)?.includes(BUTTON))).toBe(true);
});

test("T132 the fonts: no Noto Sans TC; the two JetBrains Mono files under /assets/, none inlined, nothing from another host", () => {
  const styles = [...css.values()].join("\n");
  const urls = [...styles.matchAll(/url\(([^)]+\.woff2)\)/g)].map((m) => m[1] as string);
  expect(assets.filter((f) => /noto-sans-tc/i.test(f))).toEqual([]);
  expect(styles).not.toMatch(/Noto Sans TC Variable/);
  expect(fonts.length).toBe(2);
  expect(fonts.every((f) => /^jetbrains-mono-latin(-ext)?-[\w-]{8}\.woff2$/.test(f))).toBe(true);
  expect(urls.sort()).toEqual(fonts.map((f) => `/assets/${f}`).sort());
  expect(styles).not.toContain("data:font");
  // Outside comments (Tailwind keeps its license line), shown with what is around it.
  const rules = styles.replace(/\/\*[\s\S]*?\*\//g, "");
  expect(rules.match(/.{0,80}https?:\/\/.{0,40}/)?.[0]).toBeUndefined();
  expect(styles).toMatch(/@font-face\{font-family:"?JetBrains Mono"?/);
});

/** Vite's names under assets/: name-<8 base64url characters of the content's hash>.ext. */
const HASHED = /^[^/]+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/;

test("every file under /assets/ is named by its hash, so _headers may cache it a year", () => {
  expect(assets.length).toBeGreaterThan(2);
  expect(assets.filter((f) => !HASHED.test(f))).toEqual([]);
  // public/ is copied to the root as is: nothing of it may land in assets/.
  const pub = readdirSync(join(import.meta.dirname, "public"), {
    recursive: true,
    encoding: "utf8",
  });
  expect(pub.filter((f) => f === "assets" || f.startsWith("assets/"))).toEqual([]);
});

test("T132 voice/capture.ts, the Plugin page and the run setup's menus come only by import()", () => {
  const first = firstLoad();
  const late = later();
  // capture.ts's worklet path; the mode menu's full-access confirm; the MCP page's button.
  for (const marker of ["/voice-pcm.js", "開啟全面放行", "建立並前往授權"]) {
    for (const src of first)
      expect(js.get(src)?.includes(marker), `${marker} in ${src}`).toBe(false);
    expect(
      late.some((src) => js.get(src)?.includes(marker)),
      marker,
    ).toBe(true);
  }
});

test("T133 (a) no style attribute in the built index.html or any chunk", () => {
  for (const [name, text] of [["index.html", html], ...js] as const) {
    expect(text.includes('style="'), name).toBe(false);
    expect(/setAttribute\(\s*["']style["']/.test(text), name).toBe(false);
  }
});
