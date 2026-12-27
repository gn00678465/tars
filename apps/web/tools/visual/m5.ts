// The M5 screens (brief T139): each of scenes.ts's 20 screens (M5_SCENES) at its width, 390×844
// as a phone for mobile-*, 1440×900 for desktop-*, served with the app's CSP from headers.ts, its
// steps taken and its screenshot saved to .visual/m5/<name>.png. It fails (exit 1) when, in any
// scene:
// - a step fails or an expected word, label or element is missing (scenes.ts's expect);
// - the console has an error, or the page throws;
// - the page raises a securitypolicyviolation;
// - the page is wider than the viewport (scrollWidth > clientWidth);
// - a visible element's computed color, background-color or border color is chromatic (its
//   channels more than 8 apart) and not --warn, --warn-soft, --warn-ink or --ok, at any alpha;
// and when the index.html the server sends has a style attribute, or any scene's messages (the
// other tools' too) are not what the protocol parses. zod 4's eval probe (page.ts zodProbe) is
// left out, as csp.ts does: it is one violation and its console line, on every load, from the
// first-load entry.
//   node tools/visual/m5.ts [--only <name>]
// Needs Chromium (CHROMIUM, default /usr/bin/chromium).
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { PROTOCOL_VERSION, serverMessage } from "@tars/protocol";
import { chromium, type Page } from "playwright-core";
import { resolveChromium } from "../chromium.ts";
import { buildTree, COLLECT, serve, takeStep, type Violation, zodProbe } from "./page.ts";
import {
  EPOCH,
  M5_NAMES,
  M5_SCENES,
  NOW,
  SCENES,
  type Expect,
  type Push,
  type Scene,
} from "./scenes.ts";

const { values: args } = parseArgs({ options: { only: { type: "string" } } });
const web = resolve(import.meta.dirname, "../..");
const build = join(web, ".visual", "m5-build");
const shots = join(web, ".visual", "m5");

const failures: string[] = [];
/** A problem outside any one scene's run, said at once. */
const fail = (t: string) => {
  failures.push(t);
  console.log(`FAIL ${t}`);
};

// The scenes are the 20 screens, by name and in order.
const names = M5_SCENES.map((s) => s.name);
if (JSON.stringify(names) !== JSON.stringify(M5_NAMES))
  fail(`scenes.ts has ${JSON.stringify(names)}, not the 20 screens`);

/** Every message a scene's local end can send, as the page would get it. */
function messages(s: Scene): { at: string; m: Push }[] {
  const out: { at: string; m: Push }[] = [
    { at: "hello", m: { kind: "hello", p: { epoch: EPOCH, tars: "0.0.1" } } },
    { at: "relay", m: { kind: "relay.status", p: s.relay } },
    ...(s.pushes ?? []).map((m, i) => ({ at: `push ${i}`, m })),
  ];
  const convs = (
    (s.answers["conv.list"] as Push[] | undefined)?.[0]?.p as { convs?: { id: string }[] }
  )?.convs ?? [{ id: "c-none" }];
  for (const [kind, answer] of Object.entries(s.answers)) {
    const asked =
      typeof answer === "function"
        ? convs.flatMap((c) => [
            ...answer({ conv: c.id, p: {} }),
            ...answer({ conv: c.id, p: { before: 1 } }),
          ])
        : answer;
    out.push(...asked.map((m, i) => ({ at: `${kind} ${i}`, m })));
  }
  for (const [i, step] of (s.steps ?? []).entries())
    if ("push" in step) out.push({ at: `step ${i}`, m: step.push });
  return out;
}
for (const s of SCENES)
  for (const { at, m } of messages(s)) {
    const r = serverMessage.safeParse({ v: PROTOCOL_VERSION, id: "s-1", re: "c-1", ...m });
    if (!r.success) {
      const issue = r.error.issues[0];
      fail(
        `${s.name}: ${at} (${m.kind}) does not parse: ${issue?.path.join(".")} ${issue?.message}`,
      );
    }
  }

await buildTree(web, build, true);
const { url, server } = await serve(build);

// The page as the server sends it: a style attribute here is one the CSP refuses.
const html = await (await fetch(`${url}/`)).text();
if (html.includes('style="')) fail('index.html as served has style="');

let isProbe: (v: Violation) => boolean = () => false;
try {
  ({ isProbe } = zodProbe(build, url));
} catch (e) {
  console.log(`zod's eval probe not found (${(e as Error).message}): every violation counts`);
}

mkdirSync(shots, { recursive: true });
for (const f of readdirSync(shots)) if (f.endsWith(".png")) rmSync(join(shots, f));

const browser = await chromium.launch({
  executablePath: resolveChromium(),
  headless: true,
  // The voice scene records: a fake microphone, granted without a prompt.
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
});

/** The state colors' RGB (DESIGN.md): the only chromatic ones a screen may have. */
const STATE_COLORS = [
  [0xe8, 0x73, 0x5a],
  [0x3a, 0x20, 0x19],
  [0x1c, 0x0f, 0x0b],
  [0x7f, 0xb8, 0x94],
];

/**
 * Each visible element's chromatic color that is none of the state colors. A border counts
 * where it is drawn (wider than 0, not none), and a color only where it is not fully transparent.
 */
const CHROMA = (allowed: number[][]) => {
  const probe = document.createElement("i");
  document.body.append(probe);
  const channels = (v: string): number[] | undefined => {
    const rgb = /^rgba?\(([^)]*)\)$/.exec(v);
    if (rgb !== null)
      return (rgb[1] as string)
        .split(/[\s,/]+/)
        .filter((x) => x !== "")
        .map((x) => (x.endsWith("%") ? Number.parseFloat(x) / 100 : Number(x)));
    const srgb = /^color\(srgb ([^)]*)\)$/.exec(v);
    if (srgb !== null) {
      const [r, g, b, a] = (srgb[1] as string)
        .split(/[\s/]+/)
        .filter((x) => x !== "")
        .map(Number);
      return [(r ?? 0) * 255, (g ?? 0) * 255, (b ?? 0) * 255, a ?? 1];
    }
    return undefined;
  };
  /** Any other syntax (oklch, color-mix…) through the browser, as sRGB. */
  const rgbOf = (v: string) => {
    const direct = channels(v);
    if (direct !== undefined) return direct;
    probe.style.setProperty("color", `rgb(from ${v} r g b / alpha)`);
    const seen = channels(getComputedStyle(probe).color);
    probe.style.removeProperty("color");
    return seen;
  };
  const found = new Set<string>();
  for (const el of document.body.querySelectorAll("*")) {
    if (el === probe) continue;
    const box = el.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const st = getComputedStyle(el);
    const props = ["color", "background-color"];
    for (const side of ["top", "right", "bottom", "left"])
      if (
        Number.parseFloat(st.getPropertyValue(`border-${side}-width`)) > 0 &&
        !["none", "hidden"].includes(st.getPropertyValue(`border-${side}-style`))
      )
        props.push(`border-${side}-color`);
    for (const prop of props) {
      const value = st.getPropertyValue(prop);
      const c = rgbOf(value);
      const where = `${el.tagName.toLowerCase()}${el.id === "" ? "" : `#${el.id}`}.${String(
        el.getAttribute("class") ?? "",
      )
        .trim()
        .replace(/\s+/g, ".")}`;
      if (c === undefined) {
        found.add(`${where} ${prop} ${value} (not read)`);
        continue;
      }
      const [r = 0, g = 0, b = 0, a = 1] = c;
      if (a === 0) continue;
      if (Math.max(r, g, b) - Math.min(r, g, b) <= 8) continue;
      const known = allowed.some(
        ([x = 0, y = 0, z = 0]) =>
          Math.abs(r - x) <= 1 && Math.abs(g - y) <= 1 && Math.abs(b - z) <= 1,
      );
      if (!known) found.add(`${where} ${prop} ${value}`);
    }
  }
  probe.remove();
  return [...found];
};

const norm = (t: string) => t.replace(/\s+/g, " ").trim();

/** The scene's expectations that do not hold. */
async function unmet(page: Page, expect: readonly Expect[]): Promise<string[]> {
  const text = norm(await page.evaluate(() => document.body.innerText));
  const bare = text.replace(/\s/g, "");
  const shown = (selector: string) => page.locator(selector).filter({ visible: true });
  const out: string[] = [];
  for (const e of expect) {
    if (typeof e === "string") {
      if (!text.includes(norm(e)) && !bare.includes(e.replace(/\s/g, "")))
        out.push(`no text ${JSON.stringify(e)}`);
    } else if ("re" in e) {
      if (!new RegExp(e.re).test(text)) out.push(`no text matching /${e.re}/`);
    } else if ("label" in e) {
      if ((await shown(`[aria-label="${e.label}"]`).count()) === 0)
        out.push(`no visible [aria-label="${e.label}"]`);
    } else if ("visible" in e) {
      if ((await shown(e.visible).count()) === 0) out.push(`no visible ${e.visible}`);
    } else if ("focused" in e) {
      const focus = await page.evaluate(() => {
        const a = document.activeElement;
        return `${a?.textContent ?? ""} ${a?.getAttribute("aria-label") ?? ""}`;
      });
      if (!focus.includes(e.focused))
        out.push(`the focus is on ${JSON.stringify(norm(focus).slice(0, 40))}, not ${e.focused}`);
    } else if ("absent" in e) {
      if (text.includes(e.absent)) out.push(`text ${JSON.stringify(e.absent)} is shown`);
    } else if ((await shown(`[aria-label="${e.noLabel}"]`).count()) > 0)
      out.push(`[aria-label="${e.noLabel}"] is shown`);
  }
  return out;
}

let passed = 0;
for (const s of M5_SCENES) {
  if (args.only !== undefined && s.name !== args.only) continue;
  const phone = s.name.startsWith("mobile-");
  const context = await browser.newContext({
    ...(phone
      ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
      : { viewport: { width: 1440, height: 900 } }),
    locale: "zh-TW",
    timezoneId: "Asia/Taipei",
    reducedMotion: "reduce",
    permissions: ["microphone"],
  });
  await context.addInitScript(COLLECT);
  const page = await context.newPage();
  const problems: string[] = [];
  const consoled: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") consoled.push(m.text());
  });
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  try {
    await page.clock.setFixedTime(NOW);
    await page.goto(`${url}/?scene=${encodeURIComponent(s.name)}`, { waitUntil: "load" });
    await page.waitForTimeout(500);
    for (const [i, step] of (s.steps ?? []).entries()) {
      try {
        await takeStep(page, step);
      } catch (e) {
        problems.push(
          `step ${i + 1} failed: ${JSON.stringify(step)}: ${(e as Error).message.split("\n")[0]}`,
        );
        break;
      }
      await page.waitForTimeout(250);
    }
    await page.waitForTimeout(500);
    problems.push(...(await unmet(page, s.expect ?? [])));
    const wide = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
    }));
    if (wide.scroll > wide.client)
      problems.push(`wider than the viewport: scrollWidth ${wide.scroll} > ${wide.client}`);
    const chroma = await page.evaluate(CHROMA, STATE_COLORS);
    problems.push(
      ...chroma.slice(0, 20).map((c) => `color outside the state colors: ${c}`),
      ...(chroma.length > 20 ? [`… ${chroma.length - 20} more colors`] : []),
    );
  } catch (e) {
    problems.push((e as Error).message.split("\n")[0] as string);
  }
  await page
    .screenshot({ path: join(shots, `${s.name}.png`), animations: "disabled", caret: "hide" })
    .catch((e: Error) => problems.push(`no screenshot: ${e.message.split("\n")[0]}`));
  const seen = (await page
    .evaluate(() => (globalThis as { cspSeen?: unknown[] }).cspSeen ?? [])
    .catch(() => [])) as Violation[];
  const probes = seen.filter(isProbe).length;
  problems.push(...seen.filter((v) => !isProbe(v)).map((v) => `CSP ${JSON.stringify(v)}`));
  if (probes > 1) problems.push(`zod's eval probe ${probes} times, not once`);
  // The probe's own console line goes with it; any other eval refusal stays.
  let probeLine = probes;
  for (const t of consoled) {
    if (probeLine > 0 && t.includes("'unsafe-eval'")) {
      probeLine -= 1;
      continue;
    }
    problems.push(`console error: ${t.split("\n")[0]}`);
  }
  await context.close();
  if (problems.length === 0) {
    passed += 1;
    console.log(`ok ${s.name}`);
  } else {
    console.log(`FAIL ${s.name}`);
    for (const p of problems) console.log(`  - ${p}`);
    failures.push(...problems.map((p) => `${s.name}: ${p}`));
  }
}

await browser.close();
server.close();
console.log(`screenshots in ${shots}`);
if (failures.length > 0) {
  console.log(`${failures.length} problem(s); ${passed} scene(s) passed`);
  process.exitCode = 1;
} else if (args.only === undefined) console.log(`m5 visual ok ${passed}`);
else console.log(`m5 visual ok ${passed} (only ${args.only})`);
