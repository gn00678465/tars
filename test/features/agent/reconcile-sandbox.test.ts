// G9: the sandbox files a tars killed with SIGKILL left behind go at the next start, not at the
// next script run; a run whose process is still alive keeps its files.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processStartTime } from "../../../src/core/spawn.ts";
import { openEngine } from "../../../src/features/agent/host.ts";
import { createLog } from "../../../src/features/agent/log.ts";
import { fakeSecrets } from "../../helpers.ts";
import { setToolCallState } from "../../../src/features/agent/store.ts";
import { removeStaleRuns } from "../../../src/features/script/sandbox.ts";
import { tempHome } from "../../helpers.ts";
import { agentDb, insertToolCalls, NOW, seedTurn } from "./db-fixture.ts";

let tmp: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.TMPDIR;
  tmp = tempHome();
  process.env.TMPDIR = tmp;
});
afterEach(() => {
  if (saved === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = saved;
});

/** What runSandboxed leaves for one run: its record, its socket and sandbox-runtime's mux socket. */
function leftRun(data: string, pid: number, start: string | undefined) {
  const run = join(data, "run");
  mkdirSync(run, { recursive: true });
  const socket = join(tmp, `claude-http-${pid}.sock`);
  writeFileSync(socket, "");
  const mux = join(tmp, `srt-mux-${pid}-0.sock`);
  writeFileSync(mux, "");
  const record = join(run, `${pid}.json`);
  writeFileSync(record, JSON.stringify({ pid, start, socket }));
  return [record, socket, mux];
}

const exists = (paths: string[]) => paths.map((p) => existsSync(p));

describe("removeStaleRuns", () => {
  test("removes a dead run's record and sockets, keeps a live one's", async () => {
    const data = tempHome();
    const dead = leftRun(data, process.pid + 1_000_000, "1");
    const reused = leftRun(data, process.pid, "1");
    const live = leftRun(data, process.ppid, processStartTime(process.ppid));
    await removeStaleRuns(data);
    expect(exists(dead)).toEqual([false, false, false]);
    expect(exists(reused)).toEqual([false, false, false]);
    expect(exists(live)).toEqual([true, true, true]);
  });

  test("a run just sent SIGKILL counts as dead though /proc still shows it", async () => {
    const data = tempHome();
    const dying = leftRun(data, process.ppid, processStartTime(process.ppid));
    await removeStaleRuns(data, new Set([process.ppid]));
    expect(exists(dying)).toEqual([false, false, false]);
  });
});

describe("openEngine's start", () => {
  test("kills the left child group and removes its sandbox files; another live run keeps its own", async () => {
    const { db, paths } = await agentDb();
    const child = Bun.spawn(["sleep", "30"], { detached: true });
    const start = processStartTime(child.pid);
    const turn = seedTurn(db);
    insertToolCalls(db, [
      { id: "c1", ...turn, step: 1, providerCallId: "tu1", name: "tars", input: { argv: [] } },
    ]);
    setToolCallState(db, "c1", "running", { childPid: child.pid, childStart: start ?? null });
    const left = leftRun(paths.data, child.pid, start);
    const other = leftRun(paths.data, process.ppid, processStartTime(process.ppid));
    const host = await openEngine(
      db,
      paths,
      {
        env: { HOME: paths.home },
        secrets: fakeSecrets(),
        selfCommand: ["false"],
        approveCommand: (name) => `tars script approve ${name}`,
        now: () => NOW,
      },
      createLog(paths.agentLog, () => NOW),
      () => undefined,
    );
    await host.close();
    expect(host.report.killed).toBe(1);
    expect(await child.exited).not.toBe(0);
    expect(exists(left)).toEqual([false, false, false]);
    expect(exists(other)).toEqual([true, true, true]);
  });
});
