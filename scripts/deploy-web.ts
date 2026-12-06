// Builds the web page and deploys the Worker with the owner's values taken from config.toml's
// [link], which tars serve already needs: nothing is typed or kept a second time. The two Worker
// secrets (OWNER_EMAIL, LINK_CERT_FINGERPRINTS) stay in Cloudflare; set them with wrangler secret
// put when they change. Arguments after the script go to wrangler deploy (e.g. --dry-run).
import { join } from "node:path";
import { TarsError } from "../src/core/exit.ts";
import { resolvePaths } from "../src/core/paths.ts";
import { loadConfig, type TarsConfig } from "../src/features/agent/config.ts";
import { linkSettings } from "../src/features/serve/command.ts";

export interface WorkerVars {
  readonly APP_HOST: string;
  readonly LINK_HOST: string;
  readonly ACCESS_TEAM_DOMAIN: string;
  readonly ACCESS_AUD: string;
}

/** The Worker's vars from [link]; the same checks as tars serve, and app_url besides. */
export function workerVars(config: TarsConfig): WorkerVars {
  const link = linkSettings(config, {}, () => undefined);
  const appUrl = config.link?.app_url;
  if (appUrl === undefined)
    throw new TarsError("config.toml 的 [link] 還缺：app_url（網頁的 https://<APP_HOST>）");
  return {
    APP_HOST: new URL(appUrl).hostname,
    LINK_HOST: new URL(link.url).hostname,
    ACCESS_TEAM_DOMAIN: link.teamDomain,
    ACCESS_AUD: link.aud,
  };
}

function run(cmd: string[], cwd: string, env: Record<string, string> = {}): void {
  const p = Bun.spawnSync(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["inherit", "inherit", "inherit"],
  });
  if (p.exitCode !== 0) process.exit(p.exitCode ?? 1);
}

if (import.meta.main) {
  const web = join(import.meta.dir, "..", "apps", "web");
  let vars: WorkerVars;
  try {
    vars = workerVars((await loadConfig(resolvePaths(process.env))).config);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  for (const [k, v] of Object.entries(vars)) console.log(`${k} = ${v}`);
  run(["npx", "vp", "build"], web, { APP_HOST: vars.APP_HOST });
  run(
    [
      "npx",
      "wrangler",
      "deploy",
      ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`]),
      ...process.argv.slice(2),
    ],
    web,
  );
}
