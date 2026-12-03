import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseScriptMeta } from "../../src/features/script/metadata.ts";
import { tempHome } from "../helpers.ts";

const PYTHON = "/usr/bin/python3";
const noPython = !existsSync(PYTHON);
const SCRIPT = join(import.meta.dir, "..", "..", "examples", "scripts", "fava-ledger", "script.py");
const SOURCE = readFileSync(SCRIPT, "utf8");

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly auth: string | null;
  readonly body: unknown;
}

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  /** Sent as text/html instead of `json`: a proxy page or a broken body. */
  readonly raw?: string;
}

/** A fake fava on 127.0.0.1: records each request and answers from `answers`, then 200 {}. */
const seen: Seen[] = [];
const everyPath: string[] = [];
let answers: Answer[] = [];
const fava = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const raw = await req.text();
    seen.push({
      method: req.method,
      path: url.pathname + url.search,
      auth: req.headers.get("authorization"),
      body: raw === "" ? undefined : JSON.parse(raw),
    });
    everyPath.push(url.pathname + url.search);
    const a = answers.shift() ?? { status: 200, json: {} };
    if (a.raw !== undefined)
      return new Response(a.raw, { status: a.status, headers: { "content-type": "text/html" } });
    return Response.json(a.json, { status: a.status });
  },
});

/** A server that reads a whole request and closes the socket without answering. */
let dropped = 0;
const dropper = Bun.listen<{ buf: string }>({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    open(s) {
      s.data = { buf: "" };
      dropped++;
    },
    data(s, chunk) {
      s.data.buf += chunk.toString("latin1");
      const end = s.data.buf.indexOf("\r\n\r\n");
      if (end === -1) return;
      const len = Number(/content-length:\s*(\d+)/i.exec(s.data.buf)?.[1] ?? 0);
      if (s.data.buf.length - end - 4 >= len) s.end();
    },
  },
});

afterAll(() => {
  void fava.stop(true);
  dropper.stop(true);
});

beforeEach(() => {
  seen.length = 0;
  answers = [];
  dropped = 0;
});

async function run(args: string[], env: Record<string, string> = {}, port = fava.port) {
  const proc = Bun.spawn([PYTHON, "-I", SCRIPT, ...args], {
    env: {
      PATH: "/usr/bin:/bin",
      TMPDIR: tempHome(),
      TARS_URL_FAVA: `http://127.0.0.1:${port}/beancount`,
      TARS_SECRET: "k",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode: await proc.exited, stdout, stderr };
}

const printed = (stdout: string) => JSON.parse(stdout) as Record<string, unknown>;

const FIELDS = [
  "--source",
  "Assets:TW:Cash",
  "--target",
  "Expenses:Food:Dinner",
  "--amount",
  "190",
  "--narration",
  "晚餐",
];
const UPDATE = [
  "update",
  "--id",
  "abc123",
  "--key",
  "dinner-190",
  ...FIELDS,
  "--date",
  "2026-09-24",
];
const IDEM = "0123456789abcdef0123456789abcdef";

describe("fava-ledger metadata", () => {
  test("parses: external-write on fava, with a card for each new subcommand", () => {
    const meta = parseScriptMeta(SOURCE);
    expect(meta.name).toBe("fava-ledger");
    expect(meta.effects).toBe("external-write");
    expect(meta.secret).toBe("fava");
    expect(Object.keys(meta.cards)).toEqual(
      expect.arrayContaining(["add", "query", "spending", "buy", "update", "delete", "accounts"]),
    );
  });
});

describe.skipIf(noPython)("fava-ledger accounts", () => {
  test("POSTs {} to accounts with the key and prints status and body", async () => {
    const body = { accounts: [{ account: "Assets:TW:Cash", name_zh: "錢包" }], ledger_errors: 0 };
    answers = [{ status: 200, json: body }];
    const r = await run(["accounts"]);
    expect(r.exitCode).toBe(0);
    expect(seen).toEqual([
      {
        method: "POST",
        path: "/beancount/extension/AgentApi/accounts",
        auth: "Bearer k",
        body: {},
      },
    ]);
    expect(printed(r.stdout)).toEqual({ status: 200, body });
  });

  test("any argument is a usage error, before the key is read", async () => {
    const r = await run(["accounts", "--bql", "x"], { TARS_SECRET: "" });
    expect(r.exitCode).toBe(2);
    expect(seen).toEqual([]);
  });
});

describe.skipIf(noPython)("fava-ledger update", () => {
  test("sends the whole transaction with --id and --key, and prints status and body", async () => {
    answers = [{ status: 200, json: { updated: true, id: "abc123" } }];
    const r = await run(UPDATE, { TARS_IDEMPOTENCY_KEY: IDEM });
    expect(r.exitCode).toBe(0);
    expect(seen).toEqual([
      {
        method: "POST",
        path: "/beancount/extension/AgentApi/update",
        auth: "Bearer k",
        body: {
          source: "Assets:TW:Cash",
          target: "Expenses:Food:Dinner",
          amount: "190",
          narration: "晚餐",
          date: "2026-09-24",
          id: "abc123",
          key: "dinner-190",
        },
      },
    ]);
    expect(printed(r.stdout)).toEqual({ status: 200, body: { updated: true, id: "abc123" } });
  });

  test("payee, tags, meta, time and --dry-run go into the body", async () => {
    const r = await run([
      "update",
      "--key",
      "dinner-190",
      ...FIELDS,
      "--time",
      "2026-09-24T19:00:00+08:00",
      "--payee",
      "小吃店",
      "--tag",
      "trip",
      "--meta",
      "note=朋友",
      "--dry-run",
    ]);
    expect(r.exitCode).toBe(0);
    expect(seen[0]?.body).toEqual({
      source: "Assets:TW:Cash",
      target: "Expenses:Food:Dinner",
      amount: "190",
      narration: "晚餐",
      time: "2026-09-24T19:00:00+08:00",
      payee: "小吃店",
      tags: ["trip"],
      meta: { note: "朋友" },
      dry_run: true,
      key: "dinner-190",
    });
  });

  test("only --key: no id; only --id: no key, even with an idempotency key set", async () => {
    await run(["update", "--key", "dinner-190", ...FIELDS, "--date", "2026-09-24"]);
    await run(["update", "--id", "abc123", ...FIELDS, "--date", "2026-09-24"], {
      TARS_IDEMPOTENCY_KEY: IDEM,
    });
    const [byKey, byId] = seen.map((s) => s.body as Record<string, unknown>);
    expect(byKey).toMatchObject({ key: "dinner-190" });
    expect(byKey).not.toHaveProperty("id");
    expect(byId).toMatchObject({ id: "abc123" });
    expect(byId).not.toHaveProperty("key");
    expect(JSON.stringify(seen)).not.toContain(IDEM);
  });

  test.each([
    ["no date or time", ["update", "--key", "k", ...FIELDS]],
    ["an empty date", ["update", "--key", "k", ...FIELDS, "--date", ""]],
    ["neither --id nor --key", ["update", ...FIELDS, "--date", "2026-09-24"]],
    ["both --date and --time", [...UPDATE, "--time", "2026-09-24T19:00:00+08:00"]],
    [
      "a bad amount",
      [
        "update",
        "--key",
        "k",
        ...FIELDS.slice(0, 4),
        "--amount",
        "-1",
        "--narration",
        "x",
        "--date",
        "2026-09-24",
      ],
    ],
    ["a date that does not exist", ["update", "--key", "k", ...FIELDS, "--date", "2026-02-30"]],
    ["a bad --id", ["update", "--id", "a b", ...FIELDS, "--date", "2026-09-24"]],
    ["a bad --key", ["update", "--key", "a b", ...FIELDS, "--date", "2026-09-24"]],
  ])("%s: usage error, nothing sent, before the key is read", async (_, args) => {
    const r = await run(args, { TARS_SECRET: "" });
    expect(r.exitCode).toBe(2);
    expect(seen).toEqual([]);
  });
});

describe.skipIf(noPython)("fava-ledger delete", () => {
  test("--key alone: the body is only the key", async () => {
    answers = [{ status: 200, json: { deleted: true } }];
    const r = await run(["delete", "--key", "dinner-190"], { TARS_IDEMPOTENCY_KEY: IDEM });
    expect(r.exitCode).toBe(0);
    expect(seen).toEqual([
      {
        method: "POST",
        path: "/beancount/extension/AgentApi/delete",
        auth: "Bearer k",
        body: { key: "dinner-190" },
      },
    ]);
    expect(printed(r.stdout)).toEqual({ status: 200, body: { deleted: true } });
  });

  test.each([
    ["neither --id nor --key", ["delete"]],
    ["--dry-run", ["delete", "--key", "k", "--dry-run"]],
    ["a bad --id", ["delete", "--id", "x/y"]],
  ])("%s: usage error, nothing sent", async (_, args) => {
    const r = await run(args, { TARS_SECRET: "" });
    expect(r.exitCode).toBe(2);
    expect(seen).toEqual([]);
  });
});

describe.skipIf(noPython)("fava-ledger errors", () => {
  test("a 409 carries the outer id and entry, exit 4", async () => {
    answers = [
      {
        status: 409,
        json: {
          error: { field: "id", code: "approved", message: "approved", candidates: [] },
          id: "abc",
          entry: '2026-09-24 * "晚餐"',
        },
      },
    ];
    const r = await run(["delete", "--id", "abc"]);
    expect(r.exitCode).toBe(4);
    expect(printed(r.stdout)).toEqual({
      status: 409,
      code: "approved",
      message: "approved",
      field: "id",
      candidates: [],
      id: "abc",
      entry: '2026-09-24 * "晚餐"',
    });
  });

  test("add's key_conflict carries entry too", async () => {
    answers = [
      {
        status: 409,
        json: { error: { field: "key", code: "key_conflict", message: "m" }, entry: "e" },
      },
    ];
    const r = await run(["add", ...FIELDS, "--date", "2026-09-24", "--key", "k"]);
    expect(r.exitCode).toBe(4);
    expect(printed(r.stdout)).toEqual({
      status: 409,
      code: "key_conflict",
      message: "m",
      field: "key",
      entry: "e",
    });
  });

  test("a 500 with a JSON error prints it, exit 1, sent once", async () => {
    answers = [{ status: 500, json: { error: { code: "write_error", message: "看 fava" } } }];
    const r = await run(UPDATE);
    expect(r.exitCode).toBe(1);
    expect(printed(r.stdout)).toEqual({ status: 500, code: "write_error", message: "看 fava" });
    expect(r.stderr).toContain("fava 出錯（500）");
    expect(seen).toHaveLength(1);
  });

  test.each([
    ["update", UPDATE],
    ["delete", ["delete", "--key", "k"]],
  ])("%s: one 503, then the same body again", async (_, args) => {
    answers = [{ status: 503, json: { error: { code: "busy" } } }];
    const r = await run(args as string[]);
    expect(r.exitCode).toBe(0);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.body).toEqual(seen[0]?.body);
  });

  test.each([
    ["update", UPDATE],
    ["delete", ["delete", "--key", "k"]],
  ])("%s: a dropped connection is sent once and reported unknown", async (_, args) => {
    const r = await run(args as string[], {}, dropper.port);
    expect(r.exitCode).toBe(1);
    expect(dropped).toBe(1);
    expect(r.stderr.trim().split("\n")).toHaveLength(1);
    expect(r.stderr).toContain("結果不明");
    // spending never lists a transfer or a buy: only query can tell whether it went through
    expect(r.stderr).toContain("query");
    expect(r.stderr).not.toContain("spending");
    expect(r.stderr).not.toContain("Traceback");
  });

  test.each([
    ["update", UPDATE],
    ["delete", ["delete", "--key", "k"]],
  ])("%s: a 200 that is not JSON may have written, so it is reported unknown", async (_, args) => {
    answers = [{ status: 200, raw: "<html>proxy</html>" }];
    const r = await run(args as string[]);
    expect(r.exitCode).toBe(1);
    expect(seen).toHaveLength(1);
    expect(r.stderr).toContain("結果不明");
    expect(r.stderr).toContain("query");
    expect(r.stderr).not.toContain("spending");
  });

  // add and buy carry a key, so the chat resends them with the same key; reads change nothing.
  test.each([
    ["add", ["add", ...FIELDS, "--date", "2026-09-24", "--key", "dinner-190"]],
    [
      "buy",
      [
        "buy",
        "--commodity",
        "TW0050",
        "--units",
        "10",
        "--price",
        "150",
        "--fee",
        "20",
        "--holdings",
        "Assets:TW:Broker",
        "--settlement",
        "Assets:TW:Bank",
        "--key",
        "b1",
        "--write",
      ],
    ],
    ["query", ["query", "--bql", "SELECT account"]],
    ["spending", ["spending", "--date", "2026-09-24"]],
    ["accounts", ["accounts"]],
  ])("%s: a 200 that is not JSON is a plain failure, sent once", async (_, args) => {
    answers = [{ status: 200, raw: "<html>proxy</html>" }];
    const r = await run(args as string[]);
    expect(r.exitCode).toBe(1);
    expect(seen).toHaveLength(1);
    expect(r.stderr).toContain("fava 回應不是 JSON（200）");
    expect(r.stderr).not.toContain("結果不明");
  });

  test("query on a dropped connection still tries twice", async () => {
    const r = await run(["query", "--bql", "SELECT account"], {}, dropper.port);
    expect(r.exitCode).toBe(1);
    expect(dropped).toBe(2);
  });
});

describe.skipIf(noPython)("fava-ledger, unchanged", () => {
  test("add prints status, key and body; a repeated key adds existing and note", async () => {
    answers = [
      { status: 201, json: { created: true, entry: "e" } },
      { status: 200, json: { created: false, entry: "e" } },
    ];
    const args = ["add", ...FIELDS, "--date", "2026-09-24", "--key", "dinner-190"];
    const first = printed((await run(args)).stdout);
    const again = printed((await run(args)).stdout);
    expect(Object.keys(first)).toEqual(["status", "key", "body"]);
    expect(Object.keys(again)).toEqual(["status", "key", "existing", "note", "body"]);
    expect(seen[0]?.path).toBe("/beancount/extension/AgentApi/transactions");
  });

  test("query GETs /api/query", async () => {
    const r = await run(["query", "--bql", "SELECT account"]);
    expect(r.exitCode).toBe(0);
    expect(seen.map((s) => [s.method, s.path, s.body])).toEqual([
      ["GET", "/beancount/api/query?query_string=SELECT+account", undefined],
    ]);
  });
});

// M1-D3: nothing the script can be asked to do reaches fava's approve.
describe.skipIf(noPython)("fava-ledger has no way to approve", () => {
  test("approve is not a subcommand", async () => {
    const r = await run(["approve", "--key", "k"]);
    expect(r.exitCode).toBe(2);
    expect(seen).toEqual([]);
  });

  test("no request in this file went to approve", () => {
    expect(everyPath.length).toBeGreaterThan(10);
    expect(everyPath.filter((p) => p.includes("approve"))).toEqual([]);
  });

  test("the source names only these endpoints", () => {
    const named = new Set([...SOURCE.matchAll(/\/extension\/AgentApi\/(\w+)/g)].map((m) => m[1]));
    expect([...named].toSorted()).toEqual(
      ["accounts", "delete", "spending", "trades", "transactions", "update"].toSorted(),
    );
  });
});
