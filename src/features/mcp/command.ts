import type { Database } from "bun:sqlite";
import type { Command } from "commander";
import {
  listenForLoopbackSignIn,
  MemoryOAuthStateStore,
  waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";
import { EXIT, TarsError } from "../../core/exit.ts";
import { resolvePaths } from "../../core/paths.ts";
import { refuseInSession, type AgentCommandContext } from "../agent/cli.ts";
import { acquireLock, openDb } from "../agent/db.ts";
import {
  createMcpService,
  type McpOutcome,
  type McpService,
  type McpServerView,
} from "./service.ts";
import { keyringTokens } from "./tokens.ts";
import { PRESETS, type Preset } from "./url.ts";

/** The web page's checkbox, word for word (D10): what --trust agrees to. */
export const TRUST_TEXT =
  "我信任這個 MCP server：它的工具說明與結果會送給模型；標示唯讀的工具，呼叫時不會出核准卡。";

const REFRESH_TEXT = "改用 server 目前的工具定義；之後標示唯讀的工具不再出核准卡";

const CHANGED_TEXT = (name: string) =>
  `工具定義和釘選時不同，呼叫時都會出核准卡。確認新定義後執行 tars mcp refresh ${name}`;

/** One writer of agent.db: tars serve and tars chat hold it while they run. */
async function withService<T>(
  ctx: AgentCommandContext,
  work: (s: McpService) => Promise<T>,
): Promise<T> {
  const paths = resolvePaths(ctx.env);
  const lock = await acquireLock(paths, ctx.now(), "mcp").catch((err: unknown) => {
    if (err instanceof TarsError)
      throw new TarsError(`${err.message}。正在執行時請改用網頁的 Plugin 頁`);
    throw err;
  });
  let db: Database | undefined;
  let service: McpService | undefined;
  try {
    db = await openDb(paths, { notice: (l) => ctx.io.err(l) });
    service = serviceOn(ctx, db);
    return await work(service);
  } finally {
    await service?.close();
    db?.close();
    lock.release();
  }
}

const serviceOn = (ctx: AgentCommandContext, db: Database) =>
  createMcpService({
    db,
    tokens: keyringTokens(ctx.secrets),
    env: ctx.env,
    // Only the web sign-in reads app_url; this command signs in on loopback.
    config: () => ({}),
    now: () => ctx.now().getTime(),
  });

/** An outcome that is not ok fails the command with its message. */
function ensureOk(out: McpOutcome): asserts out is McpOutcome & { kind: "ok" | "redirect" } {
  if (out.kind === "failed") throw new TarsError(out.message);
}

/** Reads the database only: no connection, no lock, nothing migrated. */
function listServers(ctx: AgentCommandContext): McpServerView[] {
  const db = openDb(resolvePaths(ctx.env), { readonly: true });
  if (db === undefined) return [];
  try {
    // A database from before M4 has no servers to list.
    const has = db.query("SELECT 1 FROM sqlite_master WHERE name = 'mcp_servers'").get();
    return has === null ? [] : serviceOn(ctx, db).list();
  } finally {
    db.close();
  }
}

function serverLines(v: McpServerView): string[] {
  const host = URL.canParse(v.url) ? new URL(v.url).host : v.url;
  const status = v.status === "active" ? "已啟用" : "需重新授權";
  const tools = v.tools === undefined ? "" : `\t${v.tools} 個工具，${v.readOnlyTools ?? 0} 個唯讀`;
  const lines = [`${v.name}\t${status}\t${host}${tools}`];
  if (v.description !== "") lines.push(`  ${v.description}`);
  if (v.lastError !== undefined) lines.push(`  連線錯誤：${v.lastError}`);
  return lines;
}

/**
 * The browser step on loopback: prints the authorization URL and waits for the browser to come
 * back, or for the owner to paste the address bar's URL (over SSH the browser cannot reach here).
 * Never opens a browser. `start` gets the redirect URI the loopback server listens on.
 */
async function signInOnLoopback(
  ctx: AgentCommandContext,
  service: McpService,
  serverUrl: string,
  start: (redirectUrl: string) => Promise<McpOutcome>,
): Promise<string> {
  const loopback = await listenForLoopbackSignIn({
    serverUrl,
    store: new MemoryOAuthStateStore(),
    settings: {},
  });
  const paste = new AbortController();
  let terminal: ReturnType<AgentCommandContext["openTerminal"]> | undefined;
  try {
    const out = await start(loopback.redirectUrl);
    ensureOk(out);
    if (out.kind === "ok") return out.server ?? "";
    ctx.io.err("在瀏覽器打開這個網址完成授權：");
    ctx.io.err(out.authorizationUrl);
    const state = new URL(out.authorizationUrl).searchParams.get("state") ?? "";
    try {
      terminal = ctx.openTerminal();
    } catch {
      // No terminal: only the browser's return completes the sign-in.
    }
    const ask = terminal;
    const response = await waitForLoopbackSignIn({
      callback: loopback.callback,
      authorization: {
        kind: "redirect",
        authorizationUrl: out.authorizationUrl,
        redirectUrl: loopback.redirectUrl,
        state,
      },
      ...(ask === undefined
        ? {}
        : {
            promptForRedirectUrl: (signal: AbortSignal) =>
              ask.askAbortable("瀏覽器回不到這台電腦時，把網址列的網址貼在這裡：", signal),
          }),
      signal: paste.signal,
    }).catch((err: unknown) => {
      throw new TarsError(`授權沒有完成：${err instanceof Error ? err.message : String(err)}`);
    });
    const done = await service.signInComplete({
      state: response.state,
      code: response.code,
      ...(response.iss === undefined ? {} : { iss: response.iss }),
    });
    ensureOk(done);
    return done.kind === "ok" ? (done.server ?? out.server) : out.server;
  } finally {
    paste.abort();
    terminal?.close();
    await loopback.callback.close();
  }
}

export function registerMcpCommands(program: Command, ctx: AgentCommandContext): void {
  const mcp = program
    .command("mcp")
    .description(
      "Remote MCP servers the agent can call. Writes are refused while tars serve or tars chat runs; use the web Plugin page then.",
    );

  mcp
    .command("list")
    .description("List the MCP servers, their status and tool counts. Reads the database only.")
    .option("--json", "print the result as JSON")
    .addHelpText(
      "after",
      `
Exit codes: 0 done.

Examples:
  tars mcp list
  tars mcp list --json`,
    )
    .action((opts: { json?: boolean }) => {
      refuseInSession(ctx.env);
      const servers = listServers(ctx);
      if (opts.json) return ctx.io.out(JSON.stringify({ servers }));
      if (servers.length === 0) return ctx.io.out("還沒有接上 MCP server");
      for (const v of servers) for (const l of serverLines(v)) ctx.io.out(l);
    });

  mcp
    .command("add <name>")
    .description("Add a remote MCP server, then sign in to it in a browser (OAuth 2.1 with PKCE).")
    .option("--url <https-url>", "the server's Streamable HTTP endpoint")
    .option("--preset <preset>", `a known server: ${Object.keys(PRESETS).join(", ")}`)
    .option("--description <text>", "what the server is for, shown to the agent")
    .option("--client-id <id>", "a client registered with the server's provider, in place of DCR")
    .option("--client-secret", "with --client-id: ask for its secret on the terminal (no echo)")
    .option("--trust", TRUST_TEXT)
    .addHelpText(
      "after",
      `
Give exactly one of --url and --preset. Without --trust nothing is added.
Prints the authorization URL on stderr; no browser is opened. Exit codes: 0 signed in,
1 refused or failed, 2 usage.
Without --client-id tars registers its own client (DCR). With it, the provider must accept
the redirect URI http://127.0.0.1:<port>/callback with any port; the client id and secret go
to the keyring as mcp-client:<id> and stay there after an unlink.

Examples:
  tars mcp add search --url https://<MCP_SERVER_HOST>/mcp --trust
  tars mcp add browser --preset cloudflare-browser-run --trust
  tars mcp add docs --url https://<MCP_SERVER_HOST>/mcp --client-id <CLIENT_ID> --client-secret --trust`,
    )
    .action(
      async (
        name: string,
        opts: {
          url?: string;
          preset?: string;
          description?: string;
          clientId?: string;
          clientSecret?: boolean;
          trust?: boolean;
        },
      ) => {
        refuseInSession(ctx.env);
        if ((opts.url === undefined) === (opts.preset === undefined))
          throw new TarsError("--url 與 --preset 要給其中一個", EXIT.usage);
        if (opts.preset !== undefined && !(opts.preset in PRESETS))
          throw new TarsError(`--preset 只能是 ${Object.keys(PRESETS).join("、")}`, EXIT.usage);
        if (opts.clientSecret === true && opts.clientId === undefined)
          throw new TarsError("--client-secret 要和 --client-id 一起給", EXIT.usage);
        if (opts.trust !== true)
          throw new TarsError(`沒有加上 --trust，沒有新增。加上它表示：${TRUST_TEXT}`);
        let clientSecret: string | undefined;
        if (opts.clientSecret === true) {
          const terminal = ctx.openTerminal();
          try {
            clientSecret = (await terminal.askHidden("client secret（輸入不顯示）："))?.trim();
          } finally {
            terminal.close();
          }
          if (!clientSecret) throw new TarsError("沒有輸入 client secret，沒有新增");
        }
        const client =
          opts.clientId === undefined
            ? undefined
            : { clientId: opts.clientId.trim(), ...(clientSecret ? { clientSecret } : {}) };
        const preset = opts.preset as Preset | undefined;
        const url = opts.url ?? PRESETS[preset as Preset].url;
        await withService(ctx, async (service) => {
          const server = await signInOnLoopback(ctx, service, url, (redirectUrl) =>
            service.add({
              name,
              ...(opts.url === undefined ? {} : { url: opts.url }),
              ...(preset === undefined ? {} : { preset }),
              ...(opts.description === undefined ? {} : { description: opts.description }),
              ...(client === undefined ? {} : { client }),
              via: { kind: "loopback", redirectUrl },
            }),
          );
          ctx.io.out(`已連線 ${server || name}`);
        });
      },
    );

  mcp
    .command("sign-in <name>")
    .description("Sign in to a server again after its authorization expired or was unlinked.")
    .addHelpText(
      "after",
      `
Prints the authorization URL on stderr and waits for the browser to come back to
http://127.0.0.1:<port>/callback, or for the address bar's URL pasted on the terminal.
Exit codes: 0 signed in, 1 failed.

Examples:
  tars mcp sign-in search`,
    )
    .action(async (name: string) => {
      refuseInSession(ctx.env);
      await withService(ctx, async (service) => {
        const row = service.list().find((v) => v.name === name);
        if (row === undefined) throw new TarsError(`沒有叫 ${name} 的 MCP server`);
        const server = await signInOnLoopback(ctx, service, row.url, (redirectUrl) =>
          service.signInStart(name, { kind: "loopback", redirectUrl }),
        );
        ctx.io.out(`已連線 ${server || name}`);
      });
    });

  mcp
    .command("reconnect <name>")
    .description("Connect again and read the tools; the pinned definitions stay as they are.")
    .addHelpText(
      "after",
      `
Exit codes: 0 connected (also when the definitions differ from the pin), 1 failed.

Examples:
  tars mcp reconnect search`,
    )
    .action(async (name: string) => {
      refuseInSession(ctx.env);
      await withService(ctx, async (service) => {
        const out = await service.reconnect(name);
        ensureOk(out);
        ctx.io.out(`已重新連線 ${name}`);
        if (out.kind === "ok" && out.changed === true) ctx.io.out(CHANGED_TEXT(name));
      });
    });

  mcp
    .command("refresh <name>")
    .description("Take the server's current tool definitions as the new pin.")
    .addHelpText(
      "after",
      `
${REFRESH_TEXT}
Exit codes: 0 done, 1 failed.

Examples:
  tars mcp refresh search`,
    )
    .action(async (name: string) => {
      refuseInSession(ctx.env);
      await withService(ctx, async (service) => {
        ensureOk(await service.refreshDefinitions(name));
        ctx.io.out(`${name}：${REFRESH_TEXT}`);
      });
    });

  mcp
    .command("unlink <name>")
    .description("Delete the server's tokens from the keyring; it stays listed, to sign in again.")
    .addHelpText(
      "after",
      `
Exit codes: 0 done, 1 failed (the keyring included).

Examples:
  tars mcp unlink search`,
    )
    .action(async (name: string) => {
      refuseInSession(ctx.env);
      await withService(ctx, async (service) => {
        ensureOk(await service.unlink(name));
        ctx.io.out(`已取消連結 ${name}`);
      });
    });

  mcp
    .command("remove <name>")
    .description("Delete the server's tokens and the server itself.")
    .addHelpText(
      "after",
      `
Exit codes: 0 done, 1 failed (the keyring included).

Examples:
  tars mcp remove search`,
    )
    .action(async (name: string) => {
      refuseInSession(ctx.env);
      await withService(ctx, async (service) => {
        ensureOk(await service.remove(name));
        ctx.io.out(`已刪除 ${name}`);
      });
    });
}
