import type { Command } from "commander";
import { mkdir } from "node:fs/promises";
import { TarsError } from "../../core/exit.ts";
import { createExclusive } from "../../core/fs.ts";
import { resolvePaths } from "../../core/paths.ts";
import { PROVIDERS, type Provider } from "../../core/secrets.ts";
import { confirmOnTty, parseProvider, refuseInSession, type AgentCommandContext } from "./cli.ts";
import { deleteKey, setKey, type ByokDeps } from "./byok.ts";
import { CONFIG_TEMPLATE } from "./config.ts";

function keyProblem(provider: Provider, code: string, status?: number): string {
  const http = status === undefined ? "" : `（HTTP ${status}）`;
  switch (code) {
    case "key_malformed":
      return "金鑰只能是可列印的英數與符號，中間沒有空白，沒有儲存";
    case "key_rejected":
      return `${provider} 不接受這把金鑰${http}，沒有儲存；原本的金鑰不變`;
    case "unreachable":
      return `連不上 ${provider}，無法驗證金鑰${http}，沒有儲存；原本的金鑰不變`;
    case "keyring_unavailable":
      return "系統金鑰庫沒有回應，可能鎖住了；金鑰沒有改變";
    default:
      return `${provider} 的端點剛被改過，金鑰沒有改變；再執行一次`;
  }
}

export function registerSetupCommands(program: Command, ctx: AgentCommandContext): void {
  program
    .command("config")
    .description("Settings for tars chat in ~/.config/tars.")
    .command("init")
    .description("Write the config.toml template; an existing file is left alone.")
    .addHelpText(
      "after",
      `
Writes $XDG_CONFIG_HOME/tars/config.toml (default ~/.config/tars/config.toml), with anthropic
enabled and the default budget and limits. Edit it by hand afterwards; tars only reads it.

Exit codes: 0 written, 1 it already exists or inside a tars session, 2 usage error.

Examples:
  tars config init`,
    )
    .action(async () => {
      refuseInSession(ctx.env);
      const paths = resolvePaths(ctx.env);
      await mkdir(paths.config, { recursive: true });
      if (!(await createExclusive(paths.configFile, CONFIG_TEMPLATE)))
        throw new TarsError(`${paths.configFile} 已存在，沒有覆寫`);
      ctx.io.out(`wrote ${paths.configFile}`);
    });

  const byok = (): ByokDeps => ({
    paths: resolvePaths(ctx.env),
    secrets: ctx.secrets,
    env: ctx.env,
    warn: (line) => ctx.io.err(line),
  });

  const key = program
    .command("llm")
    .description("API keys for model providers, kept in the OS keyring as llm:<provider>.")
    .command("key")
    .description("Store, delete or check a provider's API key.");

  key
    .command("set")
    .description("Store a provider's API key, typed on your terminal.")
    .argument("<provider>", PROVIDERS.join(" | "), parseProvider)
    .addHelpText(
      "after",
      `
Reads the key from /dev/tty with echo off, never from stdin or an argument, and asks the
provider about it first, with a request that is not billed. A key that does not pass is not
stored and the old one stays. A provider config.toml leaves off is turned on in providers.json;
tars llm key delete undoes that.

Exit codes: 0 stored; 1 empty or refused key, provider or keyring out of reach, no terminal or
inside a tars session; 2 usage error.

Examples:
  tars llm key set anthropic`,
    )
    .action(async (provider: Provider) => {
      refuseInSession(ctx.env);
      const terminal = ctx.openTerminal();
      let value: string | undefined;
      try {
        value = (await terminal.askHidden(`${provider} API 金鑰：`))?.trim();
      } finally {
        terminal.close();
      }
      if (!value) throw new TarsError("金鑰是空的，沒有儲存");
      const r = await setKey(byok(), provider, value);
      if (!r.ok) throw new TarsError(keyProblem(provider, r.code, r.status));
      ctx.io.out(`stored llm:${provider}`);
    });

  key
    .command("delete")
    .description("Delete a provider's API key after you confirm on your terminal.")
    .argument("<provider>", PROVIDERS.join(" | "), parseProvider)
    .addHelpText(
      "after",
      `
Exit codes: 0 deleted or absent, 1 not confirmed or inside a tars session, 2 usage error.

Examples:
  tars llm key delete anthropic`,
    )
    .action(async (provider: Provider) => {
      refuseInSession(ctx.env);
      if (!(await confirmOnTty(ctx.openTerminal, [`刪除 keyring 裡的 llm:${provider}。`])))
        throw new TarsError("沒有確認，金鑰保留");
      const r = await deleteKey(byok(), provider);
      if (!r.ok) throw new TarsError(keyProblem(provider, r.code));
      ctx.io.out(
        r.result === "deleted" ? `deleted llm:${provider}` : `llm:${provider} was not set`,
      );
    });

  key
    .command("status")
    .description("Say which providers have a key, never the key itself.")
    .addHelpText(
      "after",
      `
Exit codes: 0 done, 1 the keyring cannot be reached.

Examples:
  tars llm key status`,
    )
    .action(async () => {
      for (const provider of PROVIDERS) {
        const set = (await ctx.secrets.get(`llm:${provider}`)) !== null;
        ctx.io.out(`${provider}\t${set ? "已設定" : "未設定"}`);
      }
    });
}
