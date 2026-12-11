import { isIP } from "node:net";
import type { Env } from "../../core/paths.ts";
import { loopbackUrl } from "../agent/provider.ts";
import { blockedKind } from "./net.ts";

export const E2E_MCP_ORIGIN_VAR = "TARS_E2E_MCP_ORIGIN";

export const URL_CHARS = 2048;

export const PRESETS = {
  "cloudflare-browser-run": {
    url: "https://browser.mcp.cloudflare.com/mcp",
    name: "cloudflare-browser",
    description: "Cloudflare Browser Run：用雲端瀏覽器開網頁、讀內容",
  },
} as const;

export type Preset = keyof typeof PRESETS;

/** The e2e fake server's origin, through loopbackUrl: http://127.0.0.1:<port> or undefined; throws otherwise. */
export const e2eMcpOrigin = (env: Env): string | undefined =>
  loopbackUrl(E2E_MCP_ORIGIN_VAR, env[E2E_MCP_ORIGIN_VAR], "http");

export type UrlCheck =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly code: "invalid" | "blocked"; readonly message: string };

/**
 * An MCP server URL the owner gave: https only, no credentials or fragment. A host written as an IP
 * address must be public here already; a host name is checked when guardedFetch resolves it.
 */
export function serverUrl(text: string, env: Env): UrlCheck {
  const invalid = (message: string): UrlCheck => ({ ok: false, code: "invalid", message });
  if (text.length > URL_CHARS) return invalid(`網址超過 ${URL_CHARS} 個字元`);
  if (!URL.canParse(text)) return invalid("不是有效的網址");
  const url = new URL(text);
  if (url.username !== "" || url.password !== "") return invalid("網址不能帶帳號密碼");
  if (url.hash !== "" || text.includes("#")) return invalid("網址不能帶 #");
  const e2e = e2eMcpOrigin(env);
  if (url.protocol === "http:" && e2e !== undefined && url.origin === e2e)
    return { ok: true, url: url.href };
  if (url.protocol !== "https:") return invalid("只接受 https 網址");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const kind = isIP(host) === 0 ? undefined : blockedKind(host);
  if (kind !== undefined)
    return { ok: false, code: "blocked", message: `${host} 是${kind}位址，tars 不連線` };
  return { ok: true, url: url.href };
}

/**
 * The web sign-in's redirect URI, always built here from [link] app_url. The Worker lets only
 * https://${APP_HOST} reach /ws but forwards no origin to this side, so the owner's setting is
 * trusted and nothing a message carries; the protocol has no redirect URI field.
 */
export const webRedirectUrl = (appUrl: string | undefined): string | undefined =>
  appUrl === undefined ? undefined : `${appUrl}/mcp/oauth/callback`;

/** tars mcp sign-in's loopback redirect, as listenForLoopbackSignIn gives it; undefined otherwise. */
export function loopbackRedirectUrl(text: string): string | undefined {
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/callback$/.exec(text)?.[1];
  if (port === undefined || Number(port) > 65535) return undefined;
  const url = new URL(text);
  return url.hostname === "127.0.0.1" && url.pathname === "/callback" && url.search === ""
    ? text
    : undefined;
}
