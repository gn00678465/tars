import type { ClientMessage, McpWireOutcome, ServerMessage } from "@tars/protocol";
import { BUILTIN_PLUGINS } from "../plugin/registry.ts";
import type { McpService } from "../mcp/service.ts";

export type McpRequest = Extract<
  ClientMessage,
  {
    kind:
      | "plugin.list"
      | "mcp.list"
      | "mcp.add"
      | "mcp.signin.start"
      | "mcp.signin.complete"
      | "mcp.reconnect"
      | "mcp.refresh"
      | "mcp.unlink"
      | "mcp.remove"
      | "mcp.tools"
      | "mcp.tool.policy";
  }
>;

type Answer<K extends ServerMessage["kind"]> = {
  readonly kind: K;
  readonly p: Extract<ServerMessage, { kind: K }>["p"];
};

export type McpAnswer =
  | Answer<"plugin.list.result">
  | Answer<"mcp.list.result">
  | Answer<"mcp.result">
  | Answer<"mcp.tools.result">;

/**
 * The Plugin page's requests. A sign-in from here is always a web one: its redirect URI comes
 * from the local end's own [link] app_url, never from the page.
 */
export async function answerMcp(service: McpService, m: McpRequest): Promise<McpAnswer> {
  const result = (outcome: Awaited<ReturnType<McpService["reconnect"]>>): McpAnswer => ({
    kind: "mcp.result",
    p: { servers: service.list(), outcome },
  });
  // A server that is gone answers mcp.result, so the page's list drops it as well.
  const tools = async (server: string, outcome?: McpWireOutcome): Promise<McpAnswer> => {
    const r = await service.toolsOf(server);
    if (r.kind === "failed") return result(outcome?.kind === "failed" ? outcome : r);
    return {
      kind: "mcp.tools.result",
      p: {
        server: r.server,
        tools: r.tools,
        ownClient: r.ownClient,
        ...(outcome === undefined ? {} : { outcome }),
      },
    };
  };
  switch (m.kind) {
    case "plugin.list":
      return {
        kind: "plugin.list.result",
        p: { plugins: BUILTIN_PLUGINS.map((p) => ({ ...p, tools: [...p.tools] })) },
      };
    case "mcp.list":
      return { kind: "mcp.list.result", p: { servers: service.list() } };
    case "mcp.add":
      return result(
        await service.add({
          name: m.p.name,
          ...(m.p.url === undefined ? {} : { url: m.p.url }),
          ...(m.p.preset === undefined ? {} : { preset: m.p.preset }),
          ...(m.p.description === undefined ? {} : { description: m.p.description }),
          ...(m.p.clientId === undefined
            ? {}
            : {
                client: {
                  clientId: m.p.clientId,
                  ...(m.p.clientSecret === undefined ? {} : { clientSecret: m.p.clientSecret }),
                },
              }),
          via: { kind: "web" },
        }),
      );
    case "mcp.signin.start":
      return result(await service.signInStart(m.p.server, { kind: "web" }));
    case "mcp.signin.complete":
      return result(await service.signInComplete(m.p));
    case "mcp.reconnect":
      return result(await service.reconnect(m.p.server));
    case "mcp.refresh":
      return result(await service.refreshDefinitions(m.p.server));
    case "mcp.unlink":
      return result(await service.unlink(m.p.server));
    case "mcp.remove":
      return result(await service.remove(m.p.server));
    case "mcp.tools":
      return tools(m.p.server);
    case "mcp.tool.policy":
      return tools(m.p.server, service.setToolPolicy(m.p.server, m.p.tools, m.p.policy));
  }
}
