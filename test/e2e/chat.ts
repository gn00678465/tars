import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cancelConversation, decideOnce } from "../../src/features/agent/approvals.ts";
/** A summary as the fake model writes it; Pi stores the text as given. */
const SUMMARY_HEADINGS = ["Goal", "Progress", "Next Steps"];
import { CONFIG_TEMPLATE } from "../../src/features/agent/config.ts";
import { E2E_BASE_URL_VAR } from "../../src/features/agent/provider.ts";
import { INTERRUPTED } from "../../src/features/agent/reconcile.ts";
import { abortRunning } from "../../src/features/agent/store.ts";
import { capabilities, startFakeAnthropic, tarsCall, text, toolUse } from "../fakes/anthropic.ts";
import { historyProblems } from "../features/agent/engine-fixture.ts";
import { runDialog } from "./pty.ts";
import { finishChecks, printChecks, type Check } from "./sandbox.ts";
import { enterScriptNetns, install, scriptHost } from "./script-host.ts";

const INNER = "TARS_E2E_CHAT_INNER";
const MODEL = "model-e2e";
const KEY = "sk-e2e-fake-key";
const PROMPT = "> ";
const APPROVE = "核准？輸入 yes 或 no：";
/** The engine's fault point at which dist/tars kills itself (T18, T23); see the report. */
const FAULT_VAR = "TARS_E2E_FAULT";
const KILLED = "rc=137";
/** What the model reads for a call cut off at each point (contract 6). */
const LOST = {
  notRun: "程式中斷，這個動作沒有執行",
  waiting: "等待核准時程式中斷，沒有執行",
  approved: "核准後程式中斷，沒有執行",
  done: "這個動作已執行完畢（結束碼 0），但結果在程式中斷時遺失，沒有自動重跑",
};
const LINK = `
[link]
url = "wss://link.example.test/link"
access_team_domain = "team.example.test"
access_aud = "aud-e2e"
owner_email = "owner@example.test"
`;

const script = (
  name: string,
  effects: string,
  body: string,
  domain = "example.com",
) => `# /// script
# requires-python = ">=3.12"
# dependencies = []
#
# [tool.tars]
# name = "${name}"
# summary = "e2e ${name}"
# domains = ["${domain}"]
# effects = "${effects}"
# args = "<anything>"
# outputs = "one line"
# exit = { 0 = "ok" }
# ///
${body}
`;

const summaryText = (tag: string) => SUMMARY_HEADINGS.map((h) => `## ${h}\n- ${tag}`).join("\n\n");

/** How Pi opens the message that holds a compaction's summary (pi-durable's compaction.js). */
const PI_SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";

/**
 * historyProblems less two user messages in a row: Pi sends a cut-off call's result and the next
 * message as two user messages, and Anthropic joins consecutive user turns into one.
 */
const pairingProblems = (messages: Message[]) =>
  historyProblems(messages).filter((p) => {
    const at = /^messages (\d+) and \d+ share a role$/.exec(p);
    return at === null || messages[Number(at[1])]?.role !== "user";
  });

type Body = Record<string, unknown>;
type Block = { type: string; text?: string; content?: string | { text?: string }[] };
type Message = { role: string; content: Block[] };

const messagesOf = (body: Body | undefined) => (body?.messages ?? []) as Message[];
/** A tool_result's text, whether sent as a string or as text blocks. */
const resultText = (b: Block) =>
  typeof b.content === "string" ? b.content : (b.content ?? []).map((c) => c.text ?? "").join("");
const toolResults = (body: Body | undefined) =>
  messagesOf(body)
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((b) => b.type === "tool_result")
    .map(resultText);
const lastToolResult = (body: Body | undefined) => toolResults(body).at(-1) ?? "";
/** The text of the last user message, as the model got it. */
const lastUserText = (body: Body | undefined) => {
  const m = messagesOf(body).findLast((x) => x.role === "user");
  return typeof m?.content === "string"
    ? m.content
    : (m?.content ?? []).map((b) => b.text ?? "").join("");
};
const firstText = (body: Body | undefined) => messagesOf(body)[0]?.content[0]?.text ?? "";
/** The owner's words in the last user message: the block before <tars-status> (M3). */
const ownerText = (body: Body | undefined) => {
  const blocks = messagesOf(body).findLast((x) => x.role === "user")?.content ?? [];
  const status = blocks.findIndex((b) => b.text?.startsWith("<tars-status>") === true);
  return status > 0 ? (blocks[status - 1]?.text ?? "") : "";
};

async function inner(): Promise<number> {
  const { host, python, step } = scriptHost("tars-e2e-chat-");
  const fake = startFakeAnthropic();
  fake.models = [
    {
      id: MODEL,
      display_name: "Model E2E",
      max_input_tokens: 200000,
      max_tokens: 32000,
      capabilities: capabilities(["low", "medium", "high"]),
    },
  ];
  const env = { [E2E_BASE_URL_VAR]: fake.url };
  // The sleeper reports each start here: a count of its runs that does not depend on catching
  // its processes alive.
  let sleeperRuns = 0;
  // The writer reports its TARS_IDEMPOTENCY_KEY at /key/<key>; its first run is told to hang.
  const writerKeys: string[] = [];
  // The marker reports each run at /mark/<tag>: the crash scenarios count its runs by tag.
  const marks: string[] = [];
  const runLog = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      if (path.startsWith("/mark/")) {
        marks.push(path.slice("/mark/".length));
        return new Response("ok");
      }
      if (!path.startsWith("/key/")) {
        sleeperRuns++;
        return new Response("ok");
      }
      writerKeys.push(path.slice("/key/".length));
      return new Response(writerKeys.length === 1 ? "hang" : "go");
    },
  });
  const run = (name: string, command: string, extra: Record<string, string> = {}) =>
    step(name, command, { ...env, ...extra });
  const dialog = (name: string, command: string, turns: { expect: string; send: string }[]) =>
    runDialog(host, { name, command, tty: true, turns, env, waitMs: 30_000 });
  const data = join(host.fakeHome, ".local/share/tars");
  const db = () => new Database(join(data, "agent/agent.db"), { readonly: true });
  const query = <T>(sql: string, ...params: string[]) => {
    const conn = db();
    try {
      return conn.query(sql).all(...params) as T[];
    } finally {
      conn.close();
    }
  };
  const lastConv = () =>
    query<{ id: string }>("SELECT id FROM conversations ORDER BY updated_at DESC LIMIT 1")[0]?.id ??
    "";
  const lastBody = () => fake.messages().at(-1)?.body;
  const markRuns = (tag: string) => marks.filter((m) => m === tag).length;
  /** Writes agent.db from outside, as a dead tars left it; tars's own functions do the writing. */
  const writeDb = <T>(write: (conn: Database) => T): T => {
    const conn = new Database(join(data, "agent/agent.db"));
    try {
      return write(conn);
    } finally {
      conn.close();
    }
  };
  /** Shell lines that wait, up to 30 s, for `sql` on agent.db to give a count above 0. */
  const waitSql = (sql: string) =>
    [
      `i=0; until python3 -c 'import sqlite3, sys; c = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True); sys.exit(0 if c.execute(sys.argv[2]).fetchone()[0] > 0 else 1)' "$HOME/.local/share/tars/agent/agent.db" ${JSON.stringify(sql)} 2>/dev/null; do`,
      '  i=$((i+1)); [ $i -lt 300 ] || { echo "wait-timeout"; break; }; sleep 0.1',
      "done",
    ].join("\n");
  const one = <T>(sql: string, ...params: string[]) => query<T>(sql, ...params)[0];
  const piOpen = (conv: string) =>
    one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM pi_tasks WHERE conversation_id = (SELECT pi_conv_id FROM conversations WHERE id = ?) AND status != 'terminal'",
      conv,
    )?.n;
  const checks: Check[] = [];
  const check = (id: string, claim: string, pass: boolean, evidence: string) =>
    checks.push({ id, claim, pass, evidence });
  const brief = (r: { exitCode: number | null; stdout: string; stderr: string }) =>
    `exit ${r.exitCode}; stdout ${JSON.stringify(r.stdout.slice(0, 200))}; stderr ${JSON.stringify(r.stderr.slice(-400))}`;

  try {
    // --- Setup: tars installed, four approved scripts with their venvs.
    const fixtures = join(host.work, "fixtures");
    mkdirSync(fixtures, { recursive: true });
    writeFileSync(join(fixtures, "SOUL.md"), "# Soul\nE2E soul\n");
    writeFileSync(join(fixtures, "MEMORY.md"), "# Memory\nE2E memory\n");
    const installed = await run(
      "install",
      `tars install --soul ${fixtures}/SOUL.md --memory ${fixtures}/MEMORY.md --no-modify-path`,
    );
    if (installed.exitCode !== 0) throw new Error(`install failed: ${brief(installed)}`);
    const dbPath = `${host.home}/.local/share/tars/agent/agent.db`;
    const scripts = [
      install(
        host,
        "weather",
        script("weather", "read-only", 'import sys\nprint("WEATHER-OK", *sys.argv[1:])'),
      ),
      install(host, "pusher", script("pusher", "external-write", 'print("PUSHED")')),
      install(
        host,
        "sleeper",
        script(
          "sleeper",
          "read-only",
          [
            "import time, urllib.request",
            `urllib.request.urlopen("http://127.0.0.1:${runLog.port}/ran", timeout=5).read()`,
            'print("SLEEPING", flush=True)',
            "time.sleep(60)",
          ].join("\n"),
          `127.0.0.1:${runLog.port}`,
        ),
      ),
      install(
        host,
        "writer",
        script(
          "writer",
          "external-write",
          [
            "import os, time, urllib.request",
            `key = os.environ.get("TARS_IDEMPOTENCY_KEY", "none")`,
            `said = urllib.request.urlopen(f"http://127.0.0.1:${runLog.port}/key/{key}", timeout=5).read()`,
            'print("WROTE", flush=True)',
            'if said == b"hang":',
            "    time.sleep(60)",
          ].join("\n"),
          `127.0.0.1:${runLog.port}`,
        ),
      ),
      install(
        host,
        "marker",
        script(
          "marker",
          "external-write",
          [
            "import sys, urllib.request",
            `urllib.request.urlopen(f"http://127.0.0.1:${runLog.port}/mark/{sys.argv[1]}", timeout=5).read()`,
            'print("MARKED", sys.argv[1])',
          ].join("\n"),
          `127.0.0.1:${runLog.port}`,
        ),
      ),
      install(
        host,
        "dbreader",
        script(
          "dbreader",
          "read-only",
          `try:\n    open(${JSON.stringify(dbPath)}, "rb").read(16)\n    print("DB-READ")\nexcept Exception as e:\n    print("DB-DENIED", type(e).__name__)`,
        ),
      ),
    ];
    const venvs = await run(
      "venvs",
      scripts.map((v) => `python3 -m venv --without-pip ${v}/venv-${python}`).join(" && "),
    );
    if (venvs.exitCode !== 0) throw new Error(`venvs failed: ${brief(venvs)}`);

    // --- 1. CUJ 1: first setup.
    const early = await run("chat-before-setup", "tars chat --message hi");
    check(
      "cuj1-missing",
      "before setup, tars chat exits 1 and names the command to run",
      early.exitCode === 1 && early.stderr.includes("tars config init"),
      brief(early),
    );
    const init = await run("config-init", "tars config init");
    const key = await runDialog(host, {
      name: "llm-key-set",
      command: "tars llm key set anthropic",
      tty: true,
      env,
      turns: [{ expect: "API 金鑰：", send: `${KEY}\n` }],
    });
    const refresh = await run("models-refresh", "tars models refresh");
    const set = await run(
      "models-set",
      `tars models set anthropic/${MODEL} --input 3 --output 15 --cache-read 0.3 --cache-write 3.75 && tars models enable anthropic/${MODEL} && tars models default anthropic/${MODEL}`,
    );
    const list = await run("models-list", "tars models list --json");
    const listed = (() => {
      try {
        return (
          JSON.parse(list.stdout) as {
            models: { id: string; status: string; default?: boolean; pricedAt?: string }[];
          }
        ).models;
      } catch {
        return [];
      }
    })();
    const today = new Date().toISOString().slice(0, 10);
    const entry = listed.find((m) => m.id === MODEL);
    check(
      "cuj1",
      "config init, key set (pty), refresh, set, enable, default: the model is active, default and priced today",
      [init, key, refresh, set, list].every((r) => r.exitCode === 0) &&
        entry?.status === "active" &&
        entry.default === true &&
        entry.pricedAt === today &&
        !(key.transcript + key.stdout + key.stderr).includes(KEY),
      `exits ${[init, key, refresh, set, list].map((r) => r.exitCode).join("/")}; ${JSON.stringify(entry)}`,
    );

    // --- 2. One turn, reply on stdout only.
    fake.reply(text("E2E-REPLY"));
    const once = await run("message", "tars chat --message hello");
    check(
      "message",
      "tars chat --message completes a turn; stdout holds only the reply",
      once.exitCode === 0 && once.stdout === "E2E-REPLY\n" && once.stderr.includes("用量："),
      brief(once),
    );

    // --- 3. Effort.
    fake.reply(text("high ok"));
    const high = await run("effort-high", "tars chat --effort high --message hi");
    const highBody = lastBody() as { output_config?: { effort?: string } } | undefined;
    const max = await run("effort-max", "tars chat --effort max --message hi");
    check(
      "effort",
      "--effort high is sent; a level the model does not support exits 1",
      high.exitCode === 0 &&
        highBody?.output_config?.effort === "high" &&
        max.exitCode === 1 &&
        max.stderr.includes("low, medium, high"),
      `high: ${brief(high)} body ${JSON.stringify(highBody?.output_config)}; max: ${brief(max)}`,
    );

    // --- 4. A free script.
    fake.reply(tarsCall("w1", ["script", "run", "weather", "--", "Taipei"]), text("weather done"));
    const free = await run("free-script", "tars chat --message weather");
    check(
      "free-script",
      "a read-only script with one exact host runs without approval",
      free.exitCode === 0 &&
        lastToolResult(lastBody()).includes("WEATHER-OK Taipei") &&
        free.stderr.includes("→ tars script run weather"),
      `${brief(free)}; result ${JSON.stringify(lastToolResult(lastBody()).slice(0, 200))}`,
    );

    // --- 5. Approval on the pty; without a terminal it is denied.
    fake.reply(tarsCall("p1", ["script", "run", "pusher", "--", "x"]), text("pushed"));
    const approved = await dialog("approve-pty", "tars chat --message push", [
      { expect: APPROVE, send: "yes\n" },
    ]);
    const approvedResult = lastToolResult(lastBody());
    check(
      "approve-pty",
      "the approval card shows on /dev/tty; yes runs the script",
      approved.exitCode === 0 &&
        approved.transcript.includes("腳本：pusher") &&
        approvedResult.includes("PUSHED"),
      `exit ${approved.exitCode}; missed ${approved.missed}; result ${JSON.stringify(approvedResult.slice(0, 200))}`,
    );
    fake.reply(tarsCall("p2", ["script", "run", "pusher", "--", "x"]), text("not pushed"));
    const noTty = await run("approve-no-tty", "tars chat --message push");
    const noTtyResult = lastToolResult(lastBody());
    check(
      "approve-no-tty",
      "--message without a terminal records an approval-needing script as denied",
      noTty.exitCode === 0 &&
        noTty.stderr.includes("沒有終端可以核准") &&
        noTtyResult.includes("擁有者拒絕") &&
        !noTtyResult.includes("PUSHED"),
      `${brief(noTty)}; result ${JSON.stringify(noTtyResult)}`,
    );

    // --- 6. kill -9 while a script runs, then --resume, in one step: each step has its own pid
    // namespace, so only within it can the script's process be seen to outlive tars chat.
    fake.reply(text("ready"));
    await run("kill-9-setup", "tars chat --message start");
    const sleepConv = lastConv();
    // The script's own processes carry MARK-SLEEP; the bracket keeps pgrep off this shell.
    const count = "pgrep -fc 'MARK-[S]LEEP'";
    // The sandbox's sockets in this step's own /tmp and the run records a killed tars leaves.
    const leftFiles =
      "{ ls /tmp | grep -E '^(claude-http-|srt-mux-)'; ls $HOME/.local/share/tars/run 2>/dev/null; } | wc -l";
    fake.reply(tarsCall("s1", ["script", "run", "sleeper", "--", "MARK-SLEEP"]));
    fake.reply(text("after the crash"));
    const killed = await run(
      "kill-9-resume",
      [
        `tars chat --resume ${sleepConv} --message sleep >/dev/null 2>&1 & p=$!`,
        `i=0; while [ "$(${count})" = 0 ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done`,
        "sleep 1",
        `echo "running=$(${count})"`,
        "kill -9 $p; wait $p",
        `echo "left-before=$(${leftFiles})"`,
        `tars chat --resume ${sleepConv.slice(-8)} --message again; echo "rc=$?"`,
        "sleep 1",
        `echo "after=$(${count})"`,
        `echo "left-after=$(${leftFiles})"`,
      ].join("\n"),
    );
    const sleeperCalls = query<{ state: string }>(
      "SELECT state FROM tool_calls WHERE conv_id = ? AND input LIKE '%sleeper%'",
      sleepConv,
    );
    const interruptedText = query<{ body: string }>(
      "SELECT body FROM items WHERE conv_id = ? AND kind = 'tool_result'",
      sleepConv,
    ).map((r) => r.body);
    check(
      "kill-resume",
      "after kill -9 the script's processes outlive tars chat; --resume stops their group, removes the sandbox's sockets and run record, marks the call unknown, and the script ran exactly once",
      /running=[1-9]/.test(killed.stdout) &&
        killed.stderr.includes("清掉 1 個留下的子行程") &&
        killed.stdout.includes("rc=0") &&
        killed.stdout.includes("after=0") &&
        /left-before=[1-9]/.test(killed.stdout) &&
        killed.stdout.includes("left-after=0") &&
        sleeperRuns === 1 &&
        sleeperCalls.length === 1 &&
        sleeperCalls[0]?.state === "interrupted" &&
        interruptedText.some((b) => b.includes("中斷，結果不明")) &&
        pairingProblems(messagesOf(lastBody())).length === 0,
      `${brief(killed)}; runs ${sleeperRuns}; calls ${JSON.stringify(sleeperCalls)}`,
    );

    // --- 6b. M5 G1: kill -9 while an external-write script runs, then the same action again
    // after the restart: the script gets the same TARS_IDEMPOTENCY_KEY, and the card says so.
    // Then once more after that one ended done: a deliberate repeat, with a key of its own.
    fake.reply(text("ready"));
    await run("key-setup", "tars chat --message start");
    const keyConv = lastConv();
    const write = ["script", "run", "writer", "--", "MARK-WRITE"];
    fake.reply(tarsCall("k1", write));
    fake.reply(tarsCall("k2", write), text("written"));
    fake.reply(tarsCall("k3", write), text("written again"));
    const writing = "pgrep -fc 'MARK-[W]RITE'";
    const NOTE = "上一次同樣的動作結果不明，這次會用同一個去重鍵";
    const keyFrom = fake.messages().length;
    const keyed = await dialog(
      "key-kill-9-resume",
      [
        `tars chat --resume ${keyConv} --message write >/dev/null 2>&1 & p=$!`,
        `i=0; while [ "$(${writing})" = 0 ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done`,
        "sleep 1",
        "kill -9 $p; wait $p",
        `tars chat --resume ${keyConv} --message again; echo "rc=$?"`,
        `tars chat --resume ${keyConv} --message more; echo "rc2=$?"`,
      ].join("\n"),
      [
        { expect: APPROVE, send: "yes\n" },
        { expect: NOTE, send: "" },
        { expect: APPROVE, send: "yes\n" },
        { expect: APPROVE, send: "yes\n" },
      ],
    );
    const writerStates = query<{ state: string; k: string }>(
      "SELECT state, idempotency_key AS k FROM tool_calls WHERE conv_id = ? AND input LIKE '%writer%' ORDER BY rowid",
      keyConv,
    );
    const [k1, k2, k3] = writerKeys;
    // The killed run's request, then the first one after the restart: it carries k1's result.
    const keyAgain = toolResults(fake.messages()[keyFrom + 1]?.body);
    check(
      "T17 key-resume",
      "T17: after kill -9 while the tars child runs, the call is interrupted and the model reads INTERRUPTED; the same external-write action again reuses the key, its card says so; after a done the same action gets a new key",
      keyed.missed === undefined &&
        (keyAgain.at(-1) ?? "").includes(INTERRUPTED) &&
        keyed.stdout.includes("rc=0") &&
        keyed.stdout.includes("rc2=0") &&
        writerKeys.length === 3 &&
        /^[0-9a-f]{32}$/.test(k1 ?? "") &&
        k2 === k1 &&
        k3 !== k1 &&
        /^[0-9a-f]{32}$/.test(k3 ?? "") &&
        keyed.transcript.split(NOTE).length === 2 &&
        JSON.stringify(writerStates) ===
          JSON.stringify([
            { state: "interrupted", k: k1 },
            { state: "done", k: k1 },
            { state: "done", k: k3 },
          ]),
      `exit ${keyed.exitCode}; missed ${keyed.missed}; results after restart ${JSON.stringify(keyAgain)}; keys ${JSON.stringify(writerKeys)}; calls ${JSON.stringify(writerStates)}; stdout ${JSON.stringify(keyed.stdout.slice(-300))}; stderr ${JSON.stringify(keyed.stderr.slice(-400))}`,
    );

    // --- 6c. T1: kill -9 while the model streams. start() aborts Pi's task and sends nothing.
    fake.reply(text("T1-FIRST"));
    await run("t1-setup", "tars chat --message T1-first");
    const t1Conv = lastConv();
    fake.reply({ kind: "hang" });
    const t1Kill = await run(
      "t1-kill",
      [
        `tars chat --resume ${t1Conv} --message T1-second >/dev/null 2>&1 & p=$!`,
        waitSql(
          `SELECT COUNT(*) FROM usage u JOIN turns t ON t.id = u.turn_id WHERE t.conv_id = '${t1Conv}' AND t.state = 'running' AND u.state = 'reserved'`,
        ),
        "sleep 1",
        'kill -9 $p; wait $p; echo "rc=$?"',
      ].join("\n"),
    );
    const t1Turn =
      one<{ id: string }>(
        "SELECT id FROM turns WHERE conv_id = ? ORDER BY started_at DESC LIMIT 1",
        t1Conv,
      )?.id ?? "";
    const t1Killed = fake.messages().length;
    const t1Start = await dialog("t1-start", `tars chat --resume ${t1Conv}`, [
      { expect: PROMPT, send: "\u0004" },
    ]);
    const t1Requests = fake.messages().length - t1Killed;
    const t1State = one<{ state: string }>("SELECT state FROM turns WHERE id = ?", t1Turn)?.state;
    const t1Usage = query<{ state: string }>("SELECT state FROM usage WHERE turn_id = ?", t1Turn);
    const t1Items = query<{ kind: string; seq: number }>(
      "SELECT kind, seq FROM items WHERE turn_id = ? ORDER BY seq",
      t1Turn,
    );
    const t1Open = piOpen(t1Conv);
    fake.reply(text("T1-THIRD"));
    const t1Next = await run("t1-next", `tars chat --resume ${t1Conv} --message T1-third`);
    const t1Body = lastBody();
    const t1History = JSON.stringify(messagesOf(t1Body));
    check(
      "T1 killed-while-streaming",
      "T1: kill -9 while the model streams: after start() the turn is interrupted, Pi's task terminal, no request before the next input, the reservation an estimate, the error row last in the turn; the next input completes with the earlier turn in its history",
      t1Kill.stdout.includes(KILLED) &&
        t1Start.exitCode === 0 &&
        t1Requests === 0 &&
        t1State === "interrupted" &&
        t1Usage.length > 0 &&
        t1Usage.every((u) => u.state === "estimated") &&
        t1Items.at(-1)?.kind === "error" &&
        t1Items.filter((i) => i.kind === "error").length === 1 &&
        t1Open === 0 &&
        t1Next.exitCode === 0 &&
        t1Next.stdout === "T1-THIRD\n" &&
        t1History.includes("T1-first") &&
        t1History.includes("T1-FIRST") &&
        lastUserText(t1Body).includes("T1-third") &&
        pairingProblems(messagesOf(t1Body)).length === 0,
      `kill ${brief(t1Kill)}; start exit ${t1Start.exitCode} missed ${t1Start.missed}; requests ${t1Requests}; turn ${t1State}; usage ${JSON.stringify(t1Usage)}; items ${JSON.stringify(t1Items)}; open tasks ${t1Open}; next ${brief(t1Next)}`,
    );

    // --- 6d. T2, T3a, T8b: kill -9 while a card waits on the terminal. The marker writes outside,
    // so its call needs a card; each run of it is counted by its tag.
    const killAtCard = async (tag: string) => {
      fake.reply(tarsCall(`c-${tag}`, ["script", "run", "marker", "--", tag]));
      const killed = await dialog(
        `${tag}-kill`,
        [
          `tars chat --message ${tag}-push >/dev/null 2>&1 & p=$!`,
          waitSql(
            `SELECT COUNT(*) FROM approvals a JOIN tool_calls c ON c.id = a.tool_call_id WHERE a.state = 'pending' AND c.input LIKE '%${tag}%'`,
          ),
          "sleep 1",
          'kill -9 $p; wait $p; echo "rc=$?"',
        ].join("\n"),
        [{ expect: APPROVE, send: "" }],
      );
      const conv = lastConv();
      const card = () =>
        one<{
          id: string;
          hash: string;
          state: string;
          decided_via: string | null;
          signaled_at: number | null;
          signal_result: string | null;
        }>(
          "SELECT id, hash, state, decided_via, signaled_at, signal_result FROM approvals WHERE conv_id = ?",
          conv,
        );
      const call = () =>
        one<{ state: string }>("SELECT state FROM tool_calls WHERE conv_id = ?", conv)?.state;
      const turn = () =>
        one<{ state: string }>(
          "SELECT state FROM turns WHERE conv_id = ? ORDER BY started_at LIMIT 1",
          conv,
        )?.state;
      return { killed, conv, card, call, turn };
    };
    /** The next input on `conv`: one request, the model's reply on stdout. */
    const nextInput = async (name: string, conv: string, message: string) => {
      fake.reply(text(`${message}-REPLY`));
      const from = fake.messages().length;
      const r = await run(name, `tars chat --resume ${conv} --message ${message}`);
      return { r, requests: fake.messages().length - from, body: lastBody() };
    };

    const t2 = await killAtCard("T2");
    const t2Next = await nextInput("T2-next", t2.conv, "T2-next");
    const t2Card = t2.card();
    check(
      "T2 killed-at-card",
      "T2: kill -9 while a card waits: after the restart it is expired by restart, the script never ran, and the next input's request says it was not run while waiting",
      t2.killed.missed === undefined &&
        t2.killed.stdout.includes(KILLED) &&
        t2Card?.state === "expired" &&
        t2Card.decided_via === "restart" &&
        t2.call() === "expired" &&
        markRuns("T2") === 0 &&
        t2Next.r.exitCode === 0 &&
        t2Next.requests === 1 &&
        toolResults(t2Next.body).some((t) => t.includes(LOST.waiting)),
      `kill exit ${t2.killed.exitCode} missed ${t2.killed.missed} stdout ${JSON.stringify(t2.killed.stdout)}; card ${JSON.stringify(t2Card)}; call ${t2.call()}; runs ${markRuns("T2")}; next ${brief(t2Next.r)}; results ${JSON.stringify(toolResults(t2Next.body))}`,
    );

    // T3a: engine.abort's first step committed (tars's own functions, in its one transaction),
    // the process killed before Pi's conversation was aborted.
    const t3a = await killAtCard("T3a");
    const abortedAt = Date.now();
    writeDb((conn) =>
      conn
        .transaction(() => {
          cancelConversation(conn, t3a.conv, abortedAt);
          abortRunning(conn, t3a.conv, abortedAt);
        })
        .immediate(),
    );
    const t3aNext = await nextInput("T3a-next", t3a.conv, "T3a-next");
    const t3aCard = t3a.card();
    check(
      "T3a killed-between-abort-steps",
      "T3a: tars marked the card cancelled and the turn aborted, then the process died before Pi aborted: after the restart the script never ran and the turn did not go on; the next input is the only request",
      t3a.killed.missed === undefined &&
        t3a.killed.stdout.includes(KILLED) &&
        t3aCard?.state === "cancelled" &&
        t3aCard.decided_via === "abort" &&
        t3a.call() === "cancelled" &&
        t3a.turn() === "aborted" &&
        piOpen(t3a.conv) === 0 &&
        markRuns("T3a") === 0 &&
        t3aNext.r.exitCode === 0 &&
        t3aNext.requests === 1 &&
        lastUserText(t3aNext.body).includes("T3a-next"),
      `kill exit ${t3a.killed.exitCode} missed ${t3a.killed.missed}; card ${JSON.stringify(t3aCard)}; call ${t3a.call()}; turn ${t3a.turn()}; open tasks ${piOpen(t3a.conv)}; runs ${markRuns("T3a")}; next ${brief(t3aNext.r)} requests ${t3aNext.requests}`,
    );

    // T8b: the owner's yes committed (decide's compare-and-set), the process killed before its
    // signal reached Pi.
    const t8b = await killAtCard("T8b");
    const pending = t8b.card();
    const decided = writeDb((conn) =>
      decideOnce(
        conn,
        {
          id: pending?.id ?? "",
          decision: "approved",
          hash: pending?.hash ?? "",
          via: "tty",
          now: Date.now(),
        },
        () => {},
      ),
    );
    const t8bNext = await nextInput("T8b-next", t8b.conv, "T8b-next");
    const t8bCard = t8b.card();
    check(
      "T8b killed-after-cas",
      "T8b: the yes committed and the process died before the signal: after the restart the script never ran, the call is skipped, the signal is recorded as closed or not_found, and the model reads that it was not run after approval",
      t8b.killed.missed === undefined &&
        t8b.killed.stdout.includes(KILLED) &&
        decided.kind === "ok" &&
        t8bCard?.state === "approved" &&
        t8bCard.signaled_at !== null &&
        ["closed", "not_found"].includes(t8bCard.signal_result ?? "") &&
        t8b.call() === "skipped" &&
        markRuns("T8b") === 0 &&
        t8bNext.r.exitCode === 0 &&
        t8bNext.requests === 1 &&
        toolResults(t8bNext.body).some((t) => t.includes(LOST.approved)),
      `kill exit ${t8b.killed.exitCode} missed ${t8b.killed.missed}; decide ${JSON.stringify(decided)}; card ${JSON.stringify(t8bCard)}; call ${t8b.call()}; runs ${markRuns("T8b")}; next ${brief(t8bNext.r)}; results ${JSON.stringify(toolResults(t8bNext.body))}`,
    );

    // --- 6e. T18 and T23: dist/tars kills itself at an engine fault point (FAULT_VAR).
    // T18: a free script's call cut off before its row, after it, and after the run was recorded.
    // The card and the running child are T2, T8b and T17 above.
    for (const [point, row, said] of [
      ["call", undefined, LOST.notRun],
      ["received", "skipped", LOST.notRun],
      ["ran", "done", LOST.done],
    ] as const) {
      fake.reply(tarsCall(`f-${point}`, ["script", "run", "weather", "--", `T18-${point}`]));
      const killed = await run(`T18-${point}`, `tars chat --message T18-${point}; echo "rc=$?"`, {
        [FAULT_VAR]: point,
      });
      const conv = lastConv();
      const next = await nextInput(`T18-${point}-next`, conv, `T18-${point}-next`);
      const calls = query<{ state: string }>(
        "SELECT state FROM tool_calls WHERE conv_id = ?",
        conv,
      );
      const results = query<{ body: string }>(
        "SELECT body FROM items WHERE conv_id = ? AND kind = 'tool_result'",
        conv,
      ).map((r) => JSON.parse(r.body) as { status: string; text: string });
      check(
        `T18 killed-at-${point}`,
        `T18: killed at ${point}: tool_calls ${row ?? "has no row"}, one tool_result row with the same status, and the model reads what happened`,
        killed.stdout.includes(KILLED) &&
          JSON.stringify(calls.map((c) => c.state)) ===
            JSON.stringify(row === undefined ? [] : [row]) &&
          results.length === 1 &&
          results[0]?.status === (row ?? "skipped") &&
          results[0]?.text === said &&
          next.r.exitCode === 0 &&
          next.requests === 1 &&
          toolResults(next.body).some((t) => t.includes(said)),
        `${brief(killed)}; calls ${JSON.stringify(calls)}; results ${JSON.stringify(results)}; next ${brief(next.r)} requests ${next.requests}`,
      );
    }

    // T23: killed after each step of a turn's creation. Before B3 no request was sent; a request
    // B3 or B4 let out gets the fake's 500, since nothing is queued for it.
    for (const point of ["A", "B1", "B2", "B3", "B4"] as const) {
      const piBefore =
        one<{ n: number }>("SELECT COALESCE(MAX(id), 0) AS n FROM pi_conversations")?.n ?? 0;
      const from = fake.messages().length;
      const killed = await run(`T23-${point}`, `tars chat --message T23-${point}; echo "rc=$?"`, {
        [FAULT_VAR]: point,
      });
      const sent = fake.messages().length - from;
      const conv = lastConv();
      const linked = one<{ pi: number | null }>(
        "SELECT pi_conv_id AS pi FROM conversations WHERE id = ?",
        conv,
      )?.pi;
      const orphanEntries =
        one<{ n: number }>(
          "SELECT COUNT(*) AS n FROM pi_entries WHERE conversation_id IN (SELECT id FROM pi_conversations WHERE id > ? AND id NOT IN (SELECT pi_conv_id FROM conversations WHERE pi_conv_id IS NOT NULL))",
          String(piBefore),
        )?.n ?? -1;
      const next = await nextInput(`T23-${point}-next`, conv, `T23-${point}-next`);
      const first = one<{ state: string; start: number | null }>(
        "SELECT state, pi_entry_start AS start FROM turns WHERE conv_id = ? ORDER BY started_at LIMIT 1",
        conv,
      );
      const early = point === "A" || point === "B1" || point === "B2";
      check(
        `T23 killed-after-${point}`,
        `T23: killed after ${point}: the turn is interrupted and the restart sends no request of its own; the next input is one request${point === "B1" ? "; the orphan Pi conversation has no entries" : ""}${point === "B3" ? "; start() recorded the turn's start entry" : ""}`,
        killed.stdout.includes(KILLED) &&
          (!early || sent === 0) &&
          (point !== "B1" || (linked === null && orphanEntries === 0)) &&
          first?.state === "interrupted" &&
          (point !== "B3" || first.start !== null) &&
          next.r.exitCode === 0 &&
          next.requests === 1 &&
          lastUserText(next.body).includes(`T23-${point}-next`),
        `${brief(killed)}; sent ${sent}; linked ${linked}; orphan entries ${orphanEntries}; first turn ${JSON.stringify(first)}; next ${brief(next.r)} requests ${next.requests}`,
      );
    }

    // --- 7. Inside a tars session.
    const inSession = await run("in-session", "tars chat --message hi", { TARS_IN_SESSION: "1" });
    check(
      "in-session",
      "TARS_IN_SESSION=1 tars chat is refused",
      inSession.exitCode === 1 && inSession.stderr.includes("只給你自己終端的 tars chat 用"),
      brief(inSession),
    );

    // --- 8. T20: one writer of agent.db's Pi tables. [link] lets tars serve start; with no
    // certificate in the keyring it holds the lock and connects nowhere.
    const configFile = join(host.fakeHome, ".config/tars/config.toml");
    const config = readFileSync(configFile, "utf8");
    writeFileSync(configFile, config + LINK);
    const lockInfo = "$HOME/.local/share/tars/agent/lock.json";
    const holderOf = (pid: string, command: string) =>
      `對話資料庫正由 tars ${command} 使用（pid ${pid}，`;
    fake.reply({ kind: "hang" });
    const two = await run(
      "T20-two-chats",
      [
        "tars chat --message first >/dev/null 2>&1 & p=$!",
        waitSql("SELECT COUNT(*) FROM turns WHERE state = 'running'"),
        'tars chat --message second; echo "chat-rc=$? first=$p"',
        'tars serve; echo "serve-rc=$?"',
        "kill $p; wait $p",
      ].join("\n"),
    );
    const firstPid = /first=(\d+)/.exec(two.stdout)?.[1] ?? "?";
    check(
      "T20 second-chat-or-serve",
      "T20: while tars chat holds agent.db, a second tars chat and tars serve are refused and name it",
      two.stdout.includes("chat-rc=1") &&
        two.stdout.includes("serve-rc=1") &&
        two.stderr.split(holderOf(firstPid, "chat")).length === 3,
      brief(two),
    );
    // Opening Pi's storage creates its tables in agent.db, and openDb creates agent.db: on a
    // data dir with only the lock, the refused commands leave no agent.db.
    const HOLD = [
      "import json, os, sqlite3, sys, time",
      "c = sqlite3.connect(sys.argv[1], isolation_level=None)",
      'c.execute("PRAGMA locking_mode=EXCLUSIVE")',
      'c.execute("BEGIN EXCLUSIVE")',
      'c.execute("CREATE TABLE IF NOT EXISTS h(x)")',
      'c.execute("COMMIT")',
      'open(sys.argv[2], "w").write(json.dumps({"pid": os.getpid(), "startedAt": int(time.time() * 1000), "command": "serve"}))',
      "time.sleep(60)",
    ].join("\n");
    const fresh = await run(
      "T20-fresh-data-dir",
      [
        "d=$HOME/t20-data; mkdir -p $d/agent",
        `python3 -c '${HOLD}' $d/agent/lock.db $d/agent/lock.json & h=$!`,
        "i=0; until [ -s $d/agent/lock.json ] || [ $i -ge 100 ]; do sleep 0.1; i=$((i+1)); done",
        'TARS_DATA_DIR=$d tars chat --message hi; echo "chat-rc=$? holder=$h"',
        'TARS_DATA_DIR=$d tars serve; echo "serve-rc=$?"',
        'echo "files=$(ls $d/agent | tr "\\n" " ")"; kill $h',
      ].join("\n"),
    );
    const holder = /holder=(\d+)/.exec(fresh.stdout)?.[1] ?? "?";
    check(
      "T20 refused-before-pi",
      "T20: a refused tars chat or tars serve opens neither agent.db nor Pi's storage",
      fresh.stdout.includes("chat-rc=1") &&
        fresh.stdout.includes("serve-rc=1") &&
        fresh.stderr.split(holderOf(holder, "serve")).length === 3 &&
        /^files=.*lock\.json/m.test(fresh.stdout) &&
        !/^files=.*agent\.db/m.test(fresh.stdout),
      brief(fresh),
    );
    const served = await dialog(
      "T20-serve-cost-adjust",
      [
        "tars serve >$HOME/serve.log 2>&1 & s=$!",
        `i=0; until grep -q "\\"pid\\":$s,.*\\"command\\":\\"serve\\"" ${lockInfo} 2>/dev/null; do i=$((i+1)); [ $i -lt 300 ] || break; sleep 0.1; done`,
        "sleep 2",
        'tars chat --message hi; echo "chat-rc=$? serve=$s"',
        'tars cost adjust anthropic --spent 0.01 --note e2e-T20; echo "adjust-rc=$?"',
        'kill -INT $s; wait $s; echo "serve-rc=$?"',
      ].join("\n"),
      [{ expect: "確定？輸入 yes 或 no：", send: "yes\n" }],
    );
    const servePid = /serve=(\d+)/.exec(served.stdout)?.[1] ?? "?";
    const adjusted = query<{ spent: number }>(
      "SELECT spent_usd AS spent FROM adjustments WHERE note = 'e2e-T20'",
    );
    check(
      "T20 cost-adjust-beside-serve",
      "T20: while tars serve runs, tars chat is refused and names it, and tars cost adjust records",
      served.missed === undefined &&
        served.stdout.includes("chat-rc=1") &&
        served.stderr.includes(holderOf(servePid, "serve")) &&
        served.stdout.includes("adjust-rc=0") &&
        adjusted.length === 1 &&
        adjusted[0]?.spent === 0.01,
      `exit ${served.exitCode}; missed ${served.missed}; stdout ${JSON.stringify(served.stdout)}; stderr ${JSON.stringify(served.stderr.slice(-600))}; adjustments ${JSON.stringify(adjusted)}`,
    );
    writeFileSync(configFile, config);

    // --- 9. A script cannot read agent.db.
    fake.reply(tarsCall("d1", ["script", "run", "dbreader"]), text("db done"));
    const dbRead = await run("db-read", "tars chat --message db");
    const dbResult = lastToolResult(lastBody());
    check(
      "agent-db",
      "a script run through the loop cannot read agent.db",
      dbRead.exitCode === 0 && dbResult.includes("DB-DENIED") && !dbResult.includes("DB-READ"),
      `${brief(dbRead)}; result ${JSON.stringify(dbResult.slice(0, 200))}`,
    );

    // --- 10. tars memory is blocked.
    const memory = join(data, "MEMORY.md");
    const sha = () => createHash("sha256").update(readFileSync(memory)).digest("hex");
    const before = sha();
    fake.reply(
      tarsCall("m1", [
        "memory",
        "remember",
        "--id",
        "x",
        "--section",
        "偏好",
        "--text",
        "y",
        "--source",
        "user",
      ]),
      text("ok"),
    );
    const blocked = await run("memory-blocked", "tars chat --message remember");
    check(
      "memory-blocked",
      "tars memory remember through the tool is blocked and MEMORY.md is unchanged",
      blocked.exitCode === 0 && blocked.stderr.includes("已擋下") && sha() === before,
      brief(blocked),
    );

    // --- 11. A base URL that is not plain loopback.
    const badUrl = { [E2E_BASE_URL_VAR]: "http://127.0.0.1:80@x" };
    const badChat = await run("bad-url-chat", "tars chat --message hi", badUrl);
    const badRefresh = await run("bad-url-refresh", "tars models refresh", badUrl);
    check(
      "bad-url",
      "tars chat and tars models refresh refuse a base URL that is not plain loopback",
      badChat.exitCode === 1 && badRefresh.exitCode === 1,
      `chat ${brief(badChat)}; refresh ${brief(badRefresh)}`,
    );

    // --- 11b. 429 to the last retry, and a keyring that cannot be reached: each named as it is.
    const limited = {
      kind: "http_error",
      status: 429,
      type: "rate_limit_error",
      retryAfter: "0",
    } as const;
    fake.reply(limited, limited, limited);
    const rate = await run("rate-limited", "tars chat --message rate");
    const rateErrors = query<{ body: string }>(
      "SELECT body FROM items WHERE kind = 'error' ORDER BY rowid DESC LIMIT 1",
    ).map((r) => JSON.parse(r.body) as { code: string; data?: { attempts?: number } });
    check(
      "rate-limited",
      "429 to the last retry ends as rate_limited, in the terminal and in the error item",
      rate.stderr.includes("失敗：provider 的流量限制（HTTP 429），重試用完了") &&
        rateErrors[0]?.code === "rate_limited" &&
        rateErrors[0]?.data?.attempts === 3,
      `${brief(rate)}; error ${JSON.stringify(rateErrors[0])}`,
    );
    const keyring = await run(
      "keyring-unreachable",
      "DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent/bus tars chat --message hi",
    );
    check(
      "keyring-unreachable",
      "a keyring that cannot be reached is said as such, not as a missing key",
      keyring.exitCode === 1 &&
        keyring.stderr.includes("讀不到本機的系統金鑰庫") &&
        !keyring.stderr.includes("沒有 anthropic 的 API 金鑰"),
      brief(keyring),
    );

    // --- 12. Q5: /tmp/claude exists.
    fake.reply(tarsCall("q1", ["script", "run", "weather", "--", "q5"]), text("q5 done"));
    const q5 = await run("q5", "mkdir -p /tmp/claude && tars chat --message q5");
    const q5Result = lastToolResult(lastBody());
    const q5Calls = query<{ state: string }>(
      "SELECT state FROM tool_calls WHERE input LIKE '%\"q5\"%'",
    );
    check(
      "q5",
      "with /tmp/claude present the script is refused, the call ends failed, and the turn completes",
      q5.exitCode === 0 &&
        q5Result.includes("/tmp/claude exists") &&
        !q5Result.includes("WEATHER-OK") &&
        q5.stderr.includes("← failed") &&
        q5Calls.length === 1 &&
        q5Calls[0]?.state === "failed",
      `${brief(q5)}; calls ${JSON.stringify(q5Calls)}; tool result ${JSON.stringify(q5Result.slice(0, 300))}`,
    );

    // --- 13. Compaction. The engine judges a conversation's size by its own estimate of the
    // whole request (0.6 token a byte), not by the usage a reply reports. A unit is about 20000
    // tokens, so the line at 2.5 units plus 4500 holds for a system prompt and tools of 0 to
    // 14500 tokens: below it with two units, above it with three.
    const UNIT = 20_000;
    const line = 2.5 * UNIT + 4500;
    writeFileSync(
      join(host.fakeHome, ".config/tars/config.toml"),
      CONFIG_TEMPLATE.replace(/^max_input_tokens = .*$/m, `max_input_tokens = ${line * 2}`)
        .replace(/^compact_keep_recent_tokens = .*$/m, "compact_keep_recent_tokens = 1000")
        .replace(/^compact_max_output_tokens = .*$/m, "compact_max_output_tokens = 1024")
        .replace(/^context_warn_ratio = .*$/m, "context_warn_ratio = 0.40")
        .replace(/^context_compact_ratio = .*$/m, "context_compact_ratio = 0.50")
        .replace(/^context_stop_ratio = .*$/m, "context_stop_ratio = 0.95"),
    );
    // 天氣資料 is 12 bytes: 7.2 tokens by the estimate.
    const big = (n: number, units = 1) =>
      `第 ${n} 段：${"天氣資料".repeat(Math.round((units * UNIT) / 7.2))}`;
    fake.reply(text("one"));
    const c1 = await run("compact-1", `tars chat --message "${big(1)}"`);
    const conv = lastConv();
    const resume = (name: string, message: string) =>
      run(name, `tars chat --resume ${conv} --message "${message}"`);
    fake.reply(tarsCall("cw", ["script", "run", "weather", "--", "c2"]), text("two"));
    const c2 = await resume("compact-2", big(2));
    const itemsBefore = query<{ seq: number; body: string }>(
      "SELECT seq, body FROM items WHERE conv_id = ? ORDER BY seq",
      conv,
    );
    const auto0 = fake.messages().length;
    fake.reply(text(summaryText("first")), text("three"));
    const c3 = await resume("compact-auto", big(3));
    const autoSummaryBody = fake.messages()[auto0]?.body;
    const afterAuto = lastBody();
    const manual0 = fake.messages().length;
    fake.reply(text(summaryText("second")));
    const manual = await dialog("compact-manual", `tars chat --resume ${conv}`, [
      { expect: PROMPT, send: "/compact 保留天氣\n" },
      { expect: PROMPT, send: "\u0004" },
    ]);
    const manualBody = fake.messages()[manual0]?.body;
    fake.reply(text("four"));
    const c4 = await resume("compact-4", "after compaction one");
    const body4 = lastBody();
    fake.reply(text("five"));
    const c5 = await resume("compact-5", big(5));
    const body5 = lastBody();
    // Auto compaction starts on the next message; its summary request never answers.
    fake.reply({ kind: "hang" });
    const killedCompact = await run(
      "compact-kill-9",
      `tars chat --resume ${conv} --message "${big(6, 2)}" >/dev/null 2>&1 & p=$!; sleep 4; kill -9 $p; wait $p; echo killed`,
    );
    fake.reply(text(summaryText("third")), text("six"));
    const c6 = await resume("compact-after-kill", big(6, 2));
    const compactions = query<{ body: string }>(
      "SELECT body FROM items WHERE conv_id = ? AND kind = 'compaction' ORDER BY seq",
      conv,
    );
    const interruptedCompactions = query<{ id: string }>(
      "SELECT id FROM turns WHERE conv_id = ? AND kind = 'compaction' AND state = 'interrupted'",
      conv,
    );
    const itemsAfter = query<{ seq: number; body: string }>(
      "SELECT seq, body FROM items WHERE conv_id = ? AND seq <= ? ORDER BY seq",
      conv,
      String(itemsBefore.at(-1)?.seq ?? 0),
    );
    const laterBodies = [afterAuto, body4, body5, lastBody()];
    check(
      "compaction",
      "auto compaction, /compact with a focus, kill -9 during a summary: three compactions, valid history, old rows unchanged",
      [c1, c2, c3, c4, c5, c6].every((r) => r.exitCode === 0) &&
        manual.exitCode === 0 &&
        killedCompact.stdout.includes("killed") &&
        compactions.length === 3 &&
        interruptedCompactions.length === 1 &&
        firstText(autoSummaryBody).startsWith("<conversation>") &&
        !firstText(autoSummaryBody).includes(PI_SUMMARY_PREFIX) &&
        firstText(manualBody).includes(`${PI_SUMMARY_PREFIX}${summaryText("first")}`) &&
        firstText(manualBody).includes("Additional focus: 保留天氣") &&
        laterBodies.every(
          (b) =>
            firstText(b).startsWith(PI_SUMMARY_PREFIX) &&
            pairingProblems(messagesOf(b)).length === 0,
        ) &&
        JSON.stringify(itemsAfter) === JSON.stringify(itemsBefore),
      `exits ${[c1, c2, c3, c4, c5, c6].map((r) => r.exitCode).join("/")} manual ${manual.exitCode} (missed ${manual.missed}); compactions ${compactions.length}; interrupted ${interruptedCompactions.length}; stderr ${JSON.stringify(c3.stderr.slice(-300))}`,
    );

    // --- 14. Slash commands on the pty.
    const slash0 = fake.messages().length;
    fake.reply(toolUse("sk", "skill_load", { name: "socratic-tutor" }), text("tutor"));
    const slash = await dialog("slash", "tars chat", [
      { expect: PROMPT, send: "/socratic-tutor 我想學線性代數\n" },
      { expect: PROMPT, send: "/memory 記住這個\n" },
      { expect: PROMPT, send: "/model\n" },
      { expect: PROMPT, send: "/cost\n" },
      { expect: PROMPT, send: "\u0004" },
    ]);
    const sent = fake.messages().slice(slash0);
    const skillText = ownerText(sent[0]?.body);
    check(
      "slash",
      "/socratic-tutor sends the fixed text and the model loads the skill; /memory, /model, /cost send nothing",
      slash.exitCode === 0 &&
        sent.length === 2 &&
        skillText ===
          "請用 skill「socratic-tutor」處理下面的內容。先用 skill_load 讀它。\n\n我想學線性代數" &&
        slash.stderr.includes("要在 tars claude 裡用") &&
        slash.stderr.includes(`目前的模型：anthropic/${MODEL}`) &&
        slash.stderr.includes("anthropic: 本期已用"),
      `exit ${slash.exitCode}; missed ${slash.missed}; requests ${sent.length}; text ${JSON.stringify(skillText)}; stderr ${JSON.stringify(slash.stderr.slice(-400))}`,
    );

    // --- 15. Archive: out of the list, kept apart, not resumable, taken back.
    const convList = await run("arch-list", "tars chat --list");
    const archiveId = convList.stdout.split("\n")[0]?.split("\t")[0] ?? "";
    const countsBefore = query<{ n: number }>(
      "SELECT (SELECT COUNT(*) FROM conversations) + (SELECT COUNT(*) FROM items) + (SELECT COUNT(*) FROM usage) AS n",
    )[0]?.n;
    const archivedRun = await run("arch-archive", `tars chat --archive ${archiveId}`);
    const listAfter = await run("arch-list-after", "tars chat --list");
    const listArchived = await run("arch-list-archived", "tars chat --list --archived");
    const requestsBefore = fake.messages().length;
    const resumeArchived = await run(
      "arch-resume",
      `tars chat --resume ${archiveId} --message again`,
    );
    const dry = await run("arch-dry", "tars chat --archive-older-than 1 --dry-run");
    const unarchived = await run("arch-unarchive", `tars chat --unarchive ${archiveId}`);
    const listBack = await run("arch-list-back", "tars chat --list");
    const countsAfter = query<{ n: number }>(
      "SELECT (SELECT COUNT(*) FROM conversations) + (SELECT COUNT(*) FROM items) + (SELECT COUNT(*) FROM usage) AS n",
    )[0]?.n;
    check(
      "archive",
      "--archive takes a conversation out of --list into --list --archived; --resume refuses it; --unarchive brings it back; no data is lost",
      archiveId !== "" &&
        archivedRun.exitCode === 0 &&
        !listAfter.stdout.includes(archiveId) &&
        listArchived.stdout.startsWith(archiveId) &&
        resumeArchived.exitCode === 1 &&
        resumeArchived.stderr.includes("--unarchive") &&
        fake.messages().length === requestsBefore &&
        dry.exitCode === 0 &&
        unarchived.exitCode === 0 &&
        listBack.stdout.includes(archiveId) &&
        countsBefore === countsAfter,
      `exits ${[archivedRun, resumeArchived, dry, unarchived].map((r) => r.exitCode).join("/")}; resume stderr ${JSON.stringify(resumeArchived.stderr.slice(-200))}; counts ${countsBefore}/${countsAfter}`,
    );
  } finally {
    await fake.stop();
    await runLog.stop(true);
  }
  printChecks(checks);
  return finishChecks(checks, host.work);
}

if (import.meta.main)
  process.exitCode = process.env[INNER]
    ? await inner()
    : enterScriptNetns(import.meta.path, INNER, "e2e:chat");
