import { TarsError } from "../../core/exit.ts";
import { hostText, parseHost, type ScriptMeta } from "./metadata.ts";

/** config.toml's [hosts]: name to the address as tars hands it over, without a trailing /. */
export type Hosts = Readonly<Record<string, string>>;

export interface HostRegistry {
  /** config.toml, named in the line a missing name asks the user to add. */
  readonly file: string;
  readonly hosts: Hosts;
}

/** SLUG has no _, so two names never share a variable. */
export const urlVar = (name: string) => `TARS_URL_${name.toUpperCase().replaceAll("-", "_")}`;

/**
 * The address in its handed-over form, the host[:port] the sandbox lets through, and host[:port]
 * with the path as the approval card shows it; or why not.
 */
export function parseHostUrl(
  value: unknown,
): { url: string; host: string; shown: string } | string {
  if (typeof value !== "string") return "must be a string";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "is not a URL";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "must be http or https";
  // A key in the address would sit in a plain file and on every approval card.
  if (url.username !== "" || url.password !== "") return "must not hold a user or password";
  if (value.includes("?") || value.includes("#")) return "must not have a query or fragment";
  const host = parseHost(url.host);
  if (typeof host === "string") return host;
  // parseHost allows *. for a script's domains; here it would open every subdomain.
  if (host.host.startsWith("*.")) return "must name one host, not a wildcard";
  if (url.protocol === "http:" && !onPrivateNetwork(host.host))
    return "must be https; http is only for a home or office network address";
  const path = url.pathname.replace(/\/+$/, "");
  // The card's entry crosses the relay, whose protocol caps one entry at 256.
  if (hostText(host).length + path.length > 256)
    return "is too long: host and path over 256 characters";
  return { url: `${url.origin}${path}`, host: hostText(host), shown: `${hostText(host)}${path}` };
}

const PRIVATE_IPV4 = /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

/**
 * Where plain http can only be read on the owner's own network: the key travels in the clear
 * otherwise. Tailscale's 100.64/10, link-local, .home.arpa and IPv6 are not on the list.
 */
function onPrivateNetwork(host: string): boolean {
  if (/^[\d.]+$/.test(host)) return PRIVATE_IPV4.test(host);
  return !host.includes(".") || host.endsWith(".local") || host.endsWith(".lan");
}

/** A plain object's prototype answers hosts["constructor"]; only names config.toml wrote count. */
export const lookup = (hosts: Hosts, name: string): string | undefined =>
  Object.hasOwn(hosts, name) ? hosts[name] : undefined;

export const registeredNames = (meta: ScriptMeta) =>
  meta.domains.flatMap((d) => (d.kind === "registered" ? [d.name] : []));

export const missingHostText = (script: string, name: string, file: string) =>
  `${script} 連線的 "host:${name}" 沒有登記。請使用者在 ${file} 加：[hosts] ${name} = "https://<你的主機>"`;

export interface Resolved {
  /** host[:port] per name: what the sandbox lets through. */
  readonly hosts: Readonly<Record<string, string>>;
  /**
   * host[:port] and path per name, for the approval card and actionHash: the same host with
   * another path (another ledger) is another target.
   */
  readonly shown: Readonly<Record<string, string>>;
  readonly urls: Readonly<Record<string, string>>;
}

/** The script's host: names looked up; a TarsError naming the line to add for the first one missing. */
export function resolveRegistered(meta: ScriptMeta, registry: HostRegistry): Resolved {
  const hosts: Record<string, string> = {};
  const shown: Record<string, string> = {};
  const urls: Record<string, string> = {};
  for (const name of registeredNames(meta)) {
    const url = lookup(registry.hosts, name);
    if (url === undefined) throw new TarsError(missingHostText(meta.name, name, registry.file));
    const parsed = parseHostUrl(url);
    // parseConfig has checked it; a registry built some other way is a bug, not a user error.
    if (typeof parsed === "string") throw new Error(`[hosts] ${name} ${parsed}`);
    hosts[name] = parsed.host;
    shown[name] = parsed.shown;
    urls[name] = parsed.url;
  }
  return { hosts, shown, urls };
}
