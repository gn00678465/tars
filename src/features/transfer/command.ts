import type { Command } from "commander";
import { resolvePaths } from "../../core/paths.ts";
import { refuseInSession, type AgentCommandContext } from "../agent/cli.ts";
import { PROVIDERS_FILE } from "../agent/endpoints.ts";
import { exportTo } from "./export.ts";
import { importFrom, type ImportResult } from "./import.ts";

export function registerTransferCommands(program: Command, ctx: AgentCommandContext): void {
  program
    .command("export")
    .description("Write this machine's tars data and settings to a .tar.gz for tars import.")
    .argument("<file>", "the archive to write, e.g. tars.tar.gz; never overwritten")
    .addHelpText(
      "after",
      `
Takes SOUL.md, MEMORY.md, each library script's current version with its NOTES.md, the
approved packages, the secret types, your playbooks, config.toml, models.json,
providers.json, the wiki pages,
and a snapshot of agent.db and wiki.db.

Not taken, each named in a warning on stderr: a symlink anywhere below the data or config dir
(a script's current link excepted), anything that is not a regular file, hidden files and
directories, and backups (*.bak*, *~, *.orig, *.swp).

No secret value goes in, and the keyring is not read: LLM API keys, script secrets, MCP tokens
and the link certificate stay behind, as the keyring holds their only copy. config.toml, your
conversations and MEMORY.md go as they are: text you wrote into them is not filtered, a key
pasted there included.

Runs beside tars serve and tars chat; refused while tars wiki sync runs. Linux, macOS and
Windows; an archive from one imports on the others. The file is owner-only (0600, except on
Windows, which has no mode bits) and holds your conversations: keep it like them.

Exit codes: 0 written; 1 failed or the file exists; 2 usage error.

Examples:
  tars export ~/tars-export.tar.gz`,
    )
    .action(async (file: string) => {
      refuseInSession(ctx.env);
      const r = await exportTo(resolvePaths(ctx.env), file, ctx.now(), (w) =>
        ctx.io.err(`warning: ${w}`),
      );
      ctx.io.out(`已匯出 ${r.files} 個檔案（腳本 ${r.scripts} 支）到 ${file}`);
    });

  program
    .command("import")
    .description("Put a tars export in place on a machine that has none of its data yet.")
    .argument("<file>", "an archive tars export wrote")
    .addHelpText(
      "after",
      `
Checks the whole archive first: its manifest, every file's sha256, the end of the archive, and
that it holds nothing else, no link and no path outside the data and config dirs. Refused while
tars serve, tars chat or tars wiki sync runs, when a database is newer than this tars, when a
name cannot exist on this machine (a Windows device name such as CON, or two names that differ
only in case on macOS or Windows), and when anything it would write already exists, each one
listed; nothing is overwritten, and a failure leaves the data and config dirs as they were.
Every MCP server comes back signed out, its per-tool settings kept. Ends with what to do on this
machine: the keys and sign-ins the export left behind, and the scripts whose approval no longer
matches. Each script's current is a symlink, so on Windows importing scripts needs Developer
Mode.

Exit codes: 0 imported; 1 refused or failed; 2 usage error.

Examples:
  tars import ~/tars-export.tar.gz`,
    )
    .action(async (file: string) => {
      refuseInSession(ctx.env);
      printImport(ctx, await importFrom(resolvePaths(ctx.env), file, ctx.now()));
    });
}

function printImport(ctx: AgentCommandContext, r: ImportResult): void {
  const m = r.manifest;
  const count = (prefix: string) => r.archivePaths.filter((p) => p.startsWith(prefix)).length;
  const has = (p: string) => r.archivePaths.includes(p);
  ctx.io.out(`已匯入 ${m.createdAt} 在 ${m.platform} 匯出的資料（tars ${m.tarsVersion}）：`);
  const parts = [
    ...["SOUL.md", "MEMORY.md"].filter((f) => has(`data/${f}`)),
    `腳本 ${r.scripts} 支`,
    `已核可套件 ${count("data/scripts/packages/")} 個`,
    `秘密類型 ${count("data/scripts/secrets/")} 種`,
    `playbook 目錄 ${count("data/playbooks/")} 個檔`,
    `wiki ${count("data/wiki/")} 頁`,
    ...["agent.db", "wiki.db"].filter((f) => has(`data/agent/${f}`)),
    ...["config.toml", "models.json", PROVIDERS_FILE].filter((f) => has(`config/${f}`)),
  ];
  ctx.io.out(`  ${parts.join("、")}`);
  if (r.unapproved.length > 0) {
    ctx.io.out("核准紀錄對不上的腳本（不會執行，要重新送審）：");
    for (const u of r.unapproved) ctx.io.out(`  - ${u.name}：${u.reason}`);
  }
  if (r.leftBehind.length === 0) return ctx.io.out("這台電腦不用另外補設定。");
  ctx.io.out("在這台電腦的終端還要做：");
  for (const t of r.leftBehind) ctx.io.out(`  - ${t}`);
}
