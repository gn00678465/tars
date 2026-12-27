// Cross-platform Chromium/Chrome executable resolver for apps/web tools and E2E suites.
import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { chromium } from "playwright-core";

const PLATFORM_PATHS: Readonly<Record<string, readonly string[]>> = {
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
  linux: [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ],
  win32: [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ],
};

const PATH_NAMES = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "chrome",
  "msedge",
] as const;

function isExecutable(file: string): boolean {
  if (!existsSync(file)) return false;
  if (process.platform === "win32") return true;
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(): string | undefined {
  const pathEnv = process.env.PATH ?? "";
  if (pathEnv === "") return undefined;
  const dirs = pathEnv.split(delimiter).filter((d) => d !== "");
  const suffix = process.platform === "win32" ? ".exe" : "";
  for (const dir of dirs) {
    for (const name of PATH_NAMES) {
      const candidate = join(dir, `${name}${suffix}`);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Resolves a local Chromium/Chrome executable path without hardcoded OS assumptions.
 * Order: CHROMIUM env -> platform standard install paths -> PATH lookup -> playwright-core cache.
 */
export function resolveChromium(): string {
  const envPath = process.env.CHROMIUM?.trim();
  if (envPath !== undefined && envPath !== "") {
    if (isExecutable(envPath)) return envPath;
    throw new Error(
      `CHROMIUM="${envPath}" does not exist or is not executable. Unset CHROMIUM or point it to a valid Chrome/Chromium binary.`,
    );
  }

  const platformCandidates = PLATFORM_PATHS[process.platform] ?? [];
  for (const candidate of platformCandidates) {
    if (isExecutable(candidate)) return candidate;
  }

  const fromPath = findInPath();
  if (fromPath !== undefined) return fromPath;

  try {
    const pwPath = chromium.executablePath();
    if (pwPath !== "" && isExecutable(pwPath)) return pwPath;
  } catch {
    // playwright-core may not have a downloaded browser; fall through to actionable error.
  }

  throw new Error(
    [
      `No Chromium or Chrome executable found on ${process.platform}.`,
      `Install Google Chrome / Chromium, run \`playwright-core install chromium\`, or set CHROMIUM=/path/to/chromium.`,
      ...(platformCandidates.length > 0 ? [`Checked: ${platformCandidates.join(", ")}`] : []),
    ].join(" "),
  );
}
