import type { ServerMessage, WireMcpServer, WirePlugin } from "@tars/protocol";

/** What a request asked: the list, or one of the operations on the Plugin page. */
export type PluginAsked =
  | "plugins"
  | "list"
  | "add"
  | "signin"
  | "complete"
  | "reconnect"
  | "refresh"
  | "unlink"
  | "remove";

/** The authorization response the callback page read, kept in memory only until it is sent. */
export interface McpCallback {
  readonly state: string;
  readonly code?: string;
  readonly iss?: string;
  readonly error?: string;
}

/**
 * The Plugin page on this page (M4 D10). It is offered only after the local end answered
 * plugin.list: an older one answers bad_message, and then nothing of it shows.
 */
export interface PluginState {
  readonly available: boolean;
  readonly plugins: readonly WirePlugin[];
  readonly servers: readonly WireMcpServer[];
  readonly open: boolean;
  /**
   * One line at the page's top: a sign-in's result, a reconnect that found new definitions, a
   * failure in the local end's words. The page words the rest, out of the first load.
   */
  readonly notice: PluginNotice | undefined;
  /** The add dialog's error, from the local end's own checks. */
  readonly addError: string | undefined;
  /** Where the browser goes next, once the hook has checked it is https. */
  readonly redirect: string | undefined;
  /** Read on the callback page, sent once the local end said hello. */
  readonly callback: McpCallback | undefined;
  /** Requests waiting for their answer, by message id. */
  readonly pending: Readonly<Record<string, PluginAsked>>;
}

export type PluginNotice =
  | { readonly kind: "connected" | "changed"; readonly server: string }
  | { readonly kind: "not_https" }
  | { readonly kind: "error"; readonly text: string };

export const pluginInitial: PluginState = {
  available: false,
  plugins: [],
  servers: [],
  open: false,
  notice: undefined,
  addError: undefined,
  redirect: undefined,
  callback: undefined,
  pending: {},
};

export type PluginEvent =
  | { readonly type: "asked"; readonly id: string; readonly what: PluginAsked }
  /** No answer will come: the connection dropped, or a request waited too long. */
  | { readonly type: "forget"; readonly id?: string }
  | { readonly type: "open"; readonly open: boolean }
  /** Gone to the authorization server, or not: it was not https. */
  | { readonly type: "redirected"; readonly refused?: true }
  | { readonly type: "callback"; readonly callback: McpCallback };

const without = <T>(o: Readonly<Record<string, T>>, key: string) => {
  const { [key]: _, ...rest } = o;
  return rest;
};

export function pluginReduce(s: PluginState, e: PluginEvent): PluginState {
  switch (e.type) {
    case "asked":
      return {
        ...s,
        pending: { ...s.pending, [e.id]: e.what },
        ...(e.what === "add" ? { addError: undefined } : {}),
        ...(e.what === "complete" ? { callback: undefined } : {}),
      };
    case "forget":
      return { ...s, pending: e.id === undefined ? {} : without(s.pending, e.id) };
    case "open":
      return e.open
        ? { ...s, open: true }
        : { ...s, open: false, notice: undefined, addError: undefined };
    case "redirected":
      return { ...s, redirect: undefined, ...(e.refused ? { notice: { kind: "not_https" } } : {}) };
    case "callback":
      return { ...s, open: true, callback: e.callback };
  }
}

/**
 * The page's share of a message, or undefined when it is not one of its own. A pushed
 * mcp.list.result (another page, or the engine finding an expired login) replaces the list whole.
 */
export function pluginMessage(s: PluginState, m: ServerMessage): PluginState | undefined {
  if (m.kind === "mcp.list.result") {
    const base = m.re === undefined ? s : { ...s, pending: without(s.pending, m.re) };
    return { ...base, servers: m.p.servers };
  }
  const asked = m.re === undefined ? undefined : s.pending[m.re];
  if (asked === undefined) return undefined;
  const base = { ...s, pending: without(s.pending, m.re as string) };
  switch (m.kind) {
    case "plugin.list.result":
      return { ...base, available: true, plugins: m.p.plugins };
    case "mcp.result": {
      const o = m.p.outcome;
      const next = { ...base, servers: m.p.servers };
      if (o.kind === "redirect") return { ...next, redirect: o.authorizationUrl };
      if (o.kind === "failed")
        return asked === "add"
          ? { ...next, addError: o.message }
          : { ...next, notice: { kind: "error", text: o.message } };
      if (asked === "complete")
        return { ...next, notice: { kind: "connected", server: o.server ?? "" } };
      if (asked === "reconnect" && o.changed === true)
        return { ...next, notice: { kind: "changed", server: o.server ?? "" } };
      return { ...next, notice: undefined };
    }
    case "nack":
      // An older local end does not know plugin.*: the Plugin page is not offered, no error.
      if (asked === "plugins") return { ...base, available: false, open: false };
      return base;
    default:
      return undefined;
  }
}
