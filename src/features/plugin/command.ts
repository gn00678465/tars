import type { Command } from "commander";
import type { AgentCommandContext } from "../agent/cli.ts";
import { refuseInSession } from "../agent/cli.ts";
import { BUILTIN_PLUGINS } from "./registry.ts";

export function registerPluginCommands(program: Command, ctx: AgentCommandContext): void {
  const plugin = program
    .command("plugin")
    .description("The plugins built into tars. They are always on; none can be added.");

  plugin
    .command("list")
    .description("List the built-in plugins and the tools each one gives the agent.")
    .option("--json", "print the result as JSON")
    .addHelpText(
      "after",
      `
Read-only. Exit codes: 0 done.

Examples:
  tars plugin list
  tars plugin list --json`,
    )
    .action((opts: { json?: boolean }) => {
      refuseInSession(ctx.env);
      if (opts.json) return ctx.io.out(JSON.stringify({ plugins: BUILTIN_PLUGINS }));
      for (const p of BUILTIN_PLUGINS) {
        ctx.io.out(`${p.name}\t${p.package}@${p.version}\t已啟用`);
        ctx.io.out(`  ${p.description}`);
        ctx.io.out(`  工具：${p.tools.join("、")}`);
      }
    });
}
