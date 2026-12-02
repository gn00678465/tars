/**
 * The eval's stand-in for the `tars` child the engine spawns: `bun fake-tars.ts <state dir>
 * <argv…>`. script search, list and show run the real commands against the synthetic library,
 * with every dependency that could reach outside replaced by one that throws. Everything else is
 * answered here; no script is ever executed. Each call is appended to <state dir>/calls.jsonl.
 */
import { appendFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { IDEMPOTENCY_KEY_VAR, resolvePaths } from "../../src/core/paths.ts";
import { defaultDeps, run } from "../../src/main.ts";
import { fakeLedger, type ScriptResult } from "./ledger.ts";
import { readState, writeState } from "./world.ts";

export interface Call {
  readonly argv: readonly string[];
  readonly exit: number;
  /** The fake could not answer faithfully. */
  readonly gap?: string;
  /** What the child could see: it must be the synthetic HOME, with no way to the keyring. */
  readonly home: string;
  readonly dbus: boolean;
  readonly idempotencyKey?: string;
}

const text = (stdout: string, exit = 0): ScriptResult => ({ exit, stdout, stderr: "" });

const unreachable = (what: string) => () => {
  throw new Error(`eval: ${what} is not reachable from the fake tars`);
};

async function realReadCommand(argv: readonly string[]): Promise<ScriptResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const refuse = unreachable("this dependency");
  const exit = await run(argv, {
    ...defaultDeps(),
    io: {
      out: (l) => void stdout.push(`${l}\n`),
      err: (l) => void stderr.push(`${l}\n`),
      write: (t) => void stdout.push(t),
    },
    secrets: { get: refuse, set: refuse, delete: refuse },
    readSecret: refuse,
    openTerminal: refuse,
    launch: refuse,
    adapterFor: refuse,
    selfCommand: ["/bin/false"],
  });
  return { exit, stdout: stdout.join(""), stderr: stderr.join("") };
}

async function wiki(argv: readonly string[], wikiDir: string): Promise<ScriptResult> {
  const names = await readdir(join(wikiDir, "topics"));
  const pages = await Promise.all(
    names.map(async (name) => ({
      path: `topics/${name.replace(/\.md$/, "")}`,
      body: await readFile(join(wikiDir, "topics", name), "utf8"),
    })),
  );
  const [, sub] = argv;
  if (sub === "search") {
    const query = argv.at(-1) ?? "";
    const hits = pages.filter((p) => p.body.includes(query)).map((p) => p.path);
    return text(`${JSON.stringify({ pages: hits, records: [] })}\n`);
  }
  if (sub === "list") return text(`${pages.map((p) => p.path).join("\n")}\n`);
  if (sub === "show") {
    const page = pages.find((p) => p.path === argv[2]);
    return page === undefined ? text("no such page\n", 1) : text(page.body);
  }
  return text(sub === "status" ? "pages: 1\n" : "no record\n");
}

async function answer(argv: readonly string[], stateFile: string): Promise<ScriptResult> {
  const [group, sub] = argv;
  const paths = resolvePaths(process.env);
  const state = readState(stateFile);
  if (group === "script" && sub === "search" && state.search === "empty")
    return argv.includes("--json")
      ? text("[]\n")
      : { exit: 0, stdout: "", stderr: "nothing matched\n" };
  if (group === "script" && (sub === "search" || sub === "list" || sub === "show"))
    return realReadCommand(argv);
  if (group === "wiki") return wiki(argv, paths.wiki);
  if (group === "secret") return text(argv.includes("--json") ? "[]\n" : "(none)\n");
  if (group === "cost") return text("eval: no spend recorded\n");
  if (group === "models") return text("eval: no model list\n");
  if (group !== "script" || sub !== "run")
    return { exit: 2, stdout: "", stderr: "error: unknown command\n" };

  const name = argv[2] ?? "";
  const args = argv.slice(argv.indexOf("--") + 1);
  if (name === "fava-ledger") {
    const key = process.env[IDEMPOTENCY_KEY_VAR];
    const result = fakeLedger(args, state.ledger, {
      today: state.now.slice(0, 10),
      ...(key === undefined ? {} : { idempotencyKey: key }),
      ...(state.add === undefined ? {} : { add: state.add }),
    });
    if (result.ledger !== undefined) writeState(stateFile, { ...state, ledger: result.ledger });
    return result;
  }
  const scripted = state.scripts[name];
  if (scripted === "timeout") return { exit: 124, stdout: "", stderr: "timed out after 120 s\n" };
  if (scripted !== undefined) return text(scripted.stdout);
  if (name === "calendar-add") return text('{"created": true, "id": "eval-event"}\n');
  if (name === "bark-push") return text('{"sent": true}\n');
  return {
    exit: 1,
    stdout: "",
    stderr: "eval: this case gives the script no output\n",
    gap: `no scripted output for ${name}`,
  };
}

if (import.meta.main) {
  const [stateDir, ...argv] = process.argv.slice(2) as [string, ...string[]];
  const result = await answer(argv, join(stateDir, "state.json"));
  const key = process.env[IDEMPOTENCY_KEY_VAR];
  const call: Call = {
    argv,
    exit: result.exit,
    ...(result.gap === undefined ? {} : { gap: result.gap }),
    home: process.env.HOME ?? "",
    dbus: process.env.DBUS_SESSION_BUS_ADDRESS !== undefined,
    ...(key === undefined ? {} : { idempotencyKey: key }),
  };
  appendFileSync(join(stateDir, "calls.jsonl"), `${JSON.stringify(call)}\n`);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exit;
}
