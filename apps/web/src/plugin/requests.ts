import type { ClientKind } from "@tars/protocol";
import { useEffect } from "react";
import { useForgetAfter } from "../forget-after.ts";
import type { PluginAsked, PluginEvent, PluginState } from "./state.ts";

/**
 * A request with no answer by then is given up. Longer than the knowledge base's: a sign-in and
 * a reconnect wait on another server.
 */
export const PLUGIN_ANSWER_MS = 60_000;

interface Sender {
  send(kind: ClientKind, p?: unknown): string | undefined;
}

export type PluginAsk = (what: PluginAsked, kind: ClientKind, p?: unknown) => void;

/**
 * What the Plugin page asks the local end, and when. `live`: the local end said hello on this
 * connection. `counted`: another page says how many servers there are. `assign` sends the browser
 * to the authorization server.
 */
export function usePluginRequests(
  socket: Sender,
  plugin: PluginState,
  dispatch: (e: PluginEvent) => void,
  live: boolean,
  counted: boolean,
  assign: (url: string) => void,
): PluginAsk {
  const ask: PluginAsk = (what, kind, p = {}) => {
    const id = socket.send(kind, p);
    if (id !== undefined) dispatch({ type: "asked", id, what });
  };

  // Each time the local end is reached: one that answers has a Plugin page to offer.
  useEffect(() => {
    if (live) ask("plugins", "plugin.list");
    else dispatch({ type: "forget" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, socket]);

  // Opening the MCP page reads the servers again; pushes keep it current while it is open.
  const shown = plugin.available && plugin.page === "mcp";
  useEffect(() => {
    if (live && (shown || (plugin.available && counted))) ask("list", "mcp.list");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, shown, plugin.available, counted, socket]);

  // A server's page reads its pinned tools; again after a change that may have moved the pin.
  const { server } = plugin;
  const pin = plugin.servers.find((x) => x.name === server)?.toolsSha256;
  useEffect(() => {
    if (live && shown && server !== undefined) ask("tools", "mcp.tools", { server });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, shown, server, pin, socket]);

  // The callback page's response goes once, after hello; the state forgets it as it goes.
  const { callback } = plugin;
  useEffect(() => {
    if (live && callback !== undefined) ask("complete", "mcp.signin.complete", callback);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, callback, socket]);

  const { redirect } = plugin;
  useEffect(() => {
    if (redirect === undefined) return;
    const https = URL.canParse(redirect) && new URL(redirect).protocol === "https:";
    // The local end sent it, but nothing but https may take this page's place.
    dispatch(https ? { type: "redirected" } : { type: "redirected", refused: true });
    if (https) assign(redirect);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [redirect]);

  useForgetAfter(plugin.pending, PLUGIN_ANSWER_MS, (id) => dispatch({ type: "forget", id }));
  return ask;
}
