import type { ServerMessage, WireMcpServer, WireMcpTool, WirePlugin } from "@tars/protocol";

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
  | "remove"
  | "tools"
  | "policy";

/** The authorization response the callback page read, kept in memory only until it is sent. */
export interface McpCallback {
  readonly state: string;
  readonly code?: string;
  readonly iss?: string;
  readonly error?: string;
}

/** The two pages beside the sidebar: the MCP servers, and the built-in plugins. */
export type PluginPageName = "mcp" | "plugins";

/**
 * The MCP and Plugin pages on this page (M4 D10). They are offered only after the local end
 * answered plugin.list: an older one answers bad_message, and then nothing of them shows.
 */
export interface PluginState {
  readonly available: boolean;
  readonly plugins: readonly WirePlugin[];
  readonly servers: readonly WireMcpServer[];
  /** The page shown in the main area, or undefined while neither is. */
  readonly page: PluginPageName | undefined;
  /** On the MCP page: the server whose own page is open, by name. */
  readonly server: string | undefined;
  /** That server's pinned tools, once mcp.tools.result came for it. */
  readonly tools: ServerTools | undefined;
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

export interface ServerTools {
  readonly server: string;
  readonly tools: readonly WireMcpTool[];
  readonly ownClient: boolean;
}

export type PluginNotice =
  | { readonly kind: "connected" | "changed"; readonly server: string }
  | { readonly kind: "not_https" }
  | { readonly kind: "error"; readonly text: string };

export const pluginInitial: PluginState = {
  available: false,
  plugins: [],
  servers: [],
  page: undefined,
  server: undefined,
  tools: undefined,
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
  | { readonly type: "open"; readonly page: PluginPageName | undefined }
  /** One server's page on the MCP page, or back to the list. */
  | { readonly type: "server"; readonly server: string | undefined }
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
      // Leaving the MCP page drops its notice, the add dialog's error and the server it showed.
      return e.page === "mcp"
        ? { ...s, page: e.page, server: undefined, tools: undefined }
        : {
            ...s,
            page: e.page,
            server: undefined,
            tools: undefined,
            notice: undefined,
            addError: undefined,
          };
    case "server":
      return { ...s, server: e.server, tools: undefined, notice: undefined };
    case "redirected":
      return { ...s, redirect: undefined, ...(e.refused ? { notice: { kind: "not_https" } } : {}) };
    case "callback":
      return { ...s, page: "mcp", callback: e.callback };
  }
}

/**
 * The page's share of a message, or undefined when it is not one of its own. A pushed
 * mcp.list.result (another page, or the engine finding an expired login) replaces the list whole.
 */
export function pluginMessage(s: PluginState, m: ServerMessage): PluginState | undefined {
  if (m.kind === "mcp.list.result") {
    const base = m.re === undefined ? s : { ...s, pending: without(s.pending, m.re) };
    // The server whose page is open is gone, or renamed: back to the list.
    const kept = m.p.servers.some((x) => x.name === s.server);
    return {
      ...base,
      servers: m.p.servers,
      ...(kept ? {} : { server: undefined, tools: undefined }),
    };
  }
  const asked = m.re === undefined ? undefined : s.pending[m.re];
  if (asked === undefined) return undefined;
  const base = { ...s, pending: without(s.pending, m.re as string) };
  switch (m.kind) {
    case "plugin.list.result":
      return { ...base, available: true, plugins: m.p.plugins };
    case "mcp.tools.result": {
      // An answer for a server no longer open is late: only its outcome counts.
      const here = m.p.server === s.server;
      const o = m.p.outcome;
      return {
        ...base,
        ...(here
          ? { tools: { server: m.p.server, tools: m.p.tools, ownClient: m.p.ownClient } }
          : {}),
        ...(o?.kind === "failed" ? { notice: { kind: "error", text: o.message } } : {}),
      };
    }
    case "mcp.result": {
      const o = m.p.outcome;
      const gone = !m.p.servers.some((x) => x.name === s.server);
      const next = {
        ...base,
        servers: m.p.servers,
        ...(gone ? { server: undefined, tools: undefined } : {}),
      };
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
      if (asked === "plugins") return { ...base, available: false, page: undefined };
      return base;
    default:
      return undefined;
  }
}
