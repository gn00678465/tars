import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classify, type ClassifyContext } from "../../src/features/agent/tars-tool.ts";
import { parseScriptMeta } from "../../src/features/script/metadata.ts";
import { SYSTEM_PYTHON } from "../../src/features/script/supply.ts";
import { isolatedPaths } from "../features/agent/db-fixture.ts";
import { approveSample, installSample } from "../features/script/sample.ts";
import { tempHome } from "../helpers.ts";

const PYTHON = SYSTEM_PYTHON;
const noPython = !existsSync(PYTHON);
const SCRIPT = join(import.meta.dir, "..", "..", "examples", "scripts", "stock-quote", "script.py");
const SOURCE = readFileSync(SCRIPT, "utf8");

/**
 * Runs the script with urllib's opener replaced: each request is recorded and answered from
 * FAKE_ROUTES by data_id; a URL other than FinMind's data endpoint raises, so nothing reaches
 * the network. A route's `raw` is sent as the body text, for numbers JSON.stringify cannot
 * write; `echoAuth` fails the request with the Authorization header in the error.
 */
const WRAPPER = String.raw`
import io, json, os, runpy, sys, urllib.error, urllib.parse, urllib.request

routes = json.loads(os.environ["FAKE_ROUTES"])
log = os.environ["FAKE_LOG"]

def fake_open(self, req, data=None, timeout=None):
    url = urllib.parse.urlsplit(req.full_url)
    if (url.scheme, url.netloc, url.path) != ("https", "api.finmindtrade.com", "/api/v4/data"):
        raise RuntimeError("unexpected url " + req.full_url)
    query = dict(urllib.parse.parse_qsl(url.query))
    follows = any(
        isinstance(h, urllib.request.HTTPRedirectHandler)
        and h.redirect_request(req, None, 302, "Found", {}, "https://elsewhere.invalid/") is not None
        for h in self.handlers
    )
    with open(log, "a") as f:
        f.write(json.dumps({"query": query, "auth": req.get_header("Authorization"),
                            "timeout": timeout, "follows_redirect": follows}) + "\n")
    route = routes[query["data_id"]]
    if route.get("echoAuth"):
        raise urllib.error.URLError("refused " + req.get_header("Authorization"))
    body = route["raw"].encode() if "raw" in route else json.dumps(route.get("body", {})).encode()
    if route.get("http", 200) != 200:
        raise urllib.error.HTTPError(req.full_url, route["http"], "fake", {}, io.BytesIO(body))
    return io.BytesIO(body)

urllib.request.OpenerDirector.open = fake_open
script = sys.argv[1]
sys.argv = sys.argv[1:]
runpy.run_path(script, run_name="__main__")
`;

interface Route {
  readonly http?: number;
  readonly body?: unknown;
  readonly raw?: string;
  readonly echoAuth?: boolean;
}

interface Logged {
  readonly query: Record<string, string>;
  readonly auth: string | null;
  readonly timeout: number;
  readonly follows_redirect: boolean;
}

interface Printed {
  readonly quotes: readonly Record<string, unknown>[];
  readonly missing: readonly { id: string; reason: string }[];
}

async function quote(args: string[], routes: Record<string, Route>, secret?: string) {
  const dir = tempHome();
  const wrapper = join(dir, "wrapper.py");
  const log = join(dir, "requests.jsonl");
  writeFileSync(wrapper, WRAPPER);
  writeFileSync(log, "");
  const proc = Bun.spawn([PYTHON, "-I", wrapper, SCRIPT, ...args], {
    env: {
      PATH: "/usr/bin:/bin",
      TMPDIR: dir,
      FAKE_ROUTES: JSON.stringify(routes),
      FAKE_LOG: log,
      ...(secret === undefined ? {} : { TARS_SECRET: secret }),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const requests = readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Logged);
  return { exitCode: await proc.exited, stdout, stderr, requests };
}

const printed = (stdout: string) => JSON.parse(stdout) as Printed;
const ok = (data: unknown[]): Route => ({ body: { msg: "success", status: 200, data } });
const tw = (date: string, close: number) => ({ date, stock_id: "x", close });
const us = (date: string, Close: number, Adj_Close: number) => ({
  date,
  stock_id: "x",
  Close,
  Adj_Close,
});

/** Taipei's calendar day minus 14, as the script computes it. */
const startDate = () =>
  new Date(Date.now() + 8 * 3_600_000 - 14 * 86_400_000).toISOString().slice(0, 10);

describe("stock-quote metadata", () => {
  test("is read-only, on FinMind's one host, with the finmind key", () => {
    const meta = parseScriptMeta(SOURCE);
    expect(meta.name).toBe("stock-quote");
    expect(meta.effects).toBe("read-only");
    expect(meta.domains).toEqual([{ kind: "host", host: "api.finmindtrade.com" }]);
    expect(meta.secret).toBe("finmind");
    expect([...meta.exit.keys()]).toEqual([0, 1, 2, 3]);
  });

  test("an approved copy runs from chat with no approval card", async () => {
    const paths = isolatedPaths();
    const dir = installSample(paths.scripts, "stock-quote", SOURCE);
    approveSample(join(dir, "versions", "0123456789abcdef"), SOURCE);
    const ctx: ClassifyContext = {
      paths,
      hosts: { file: paths.configFile, hosts: {} },
      approveCommand: (name) => `tars script approve ${name}`,
    };
    const r = await classify(["script", "run", "stock-quote", "--", "--id", "2330"], ctx);
    expect(r.kind).toBe("allow");
  });
});

describe.skipIf(noPython)("stock-quote", () => {
  test("asks FinMind per id with the right dataset, start date and bearer key; no redirects", async () => {
    const run = await quote(
      ["--id", "2330, aapl", "--id", "2330"],
      { "2330": ok([tw("2026-09-25", 1000)]), AAPL: ok([us("2026-09-24", 230, 229)]) },
      " k \n",
    );
    expect(run.exitCode).toBe(0);
    const start = startDate();
    expect(run.requests).toEqual([
      {
        query: { dataset: "TaiwanStockPrice", data_id: "2330", start_date: start },
        auth: "Bearer k",
        timeout: 5,
        follows_redirect: false,
      },
      {
        query: { dataset: "USStockPrice", data_id: "AAPL", start_date: start },
        auth: "Bearer k",
        timeout: 5,
        follows_redirect: false,
      },
    ]);
  });

  test("takes the latest row whatever the order; US uses Close, not Adj_Close", async () => {
    const run = await quote(
      ["--id", "0050,AAPL"],
      {
        "0050": ok([tw("2026-09-23", 178), tw("2026-09-25", 180), tw("2026-09-24", 179)]),
        AAPL: ok([us("2026-09-24", 230, 229), us("2026-09-22", 225, 224), us("2026-09-23", 0, 0)]),
      },
      "k",
    );
    expect(run.exitCode).toBe(0);
    expect(printed(run.stdout)).toEqual({
      quotes: [
        {
          id: "0050",
          market: "tw",
          currency: "TWD",
          close: 180,
          date: "2026-09-25",
          dataset: "TaiwanStockPrice",
        },
        {
          id: "AAPL",
          market: "us",
          currency: "USD",
          close: 230,
          date: "2026-09-24",
          dataset: "USStockPrice",
        },
      ],
      missing: [],
    });
  });

  test("no usable row is no_data and still exit 0", async () => {
    const run = await quote(
      ["--id", "2330,0050"],
      { "2330": ok([tw("2026-09-25", 0)]), "0050": ok([tw("2026-09-25", 180)]) },
      "k",
    );
    expect(run.exitCode).toBe(0);
    expect(printed(run.stdout).missing).toEqual([{ id: "2330", reason: "no_data" }]);
    expect(printed(run.stdout).quotes.map((q) => q.id)).toEqual(["0050"]);
  });

  test("an HTTP 500 fails only that id: exit 1, the JSON still printed", async () => {
    const run = await quote(
      ["--id", "2330,0050"],
      { "2330": { http: 500 }, "0050": ok([tw("2026-09-25", 180)]) },
      "k",
    );
    expect(run.exitCode).toBe(1);
    expect(printed(run.stdout).missing).toEqual([
      { id: "2330", reason: "request_failed: HTTP 500" },
    ]);
    expect(printed(run.stdout).quotes.map((q) => q.id)).toEqual(["0050"]);
    expect(run.stderr).not.toContain("Traceback");
  });

  test("a 402 stops there: that id and every later one is quota, never requested", async () => {
    const run = await quote(
      ["--id", "0050,2330,AAPL"],
      { "0050": ok([tw("2026-09-25", 180)]), "2330": { http: 402 }, AAPL: ok([]) },
      "k",
    );
    expect(run.exitCode).toBe(1);
    expect(run.requests.map((r) => r.query.data_id)).toEqual(["0050", "2330"]);
    expect(printed(run.stdout)).toEqual({
      quotes: [expect.objectContaining({ id: "0050" })],
      missing: [
        { id: "2330", reason: "quota" },
        { id: "AAPL", reason: "quota" },
      ],
    });
  });

  test("NaN, Infinity and an integer too big for a float are no price: valid JSON, no traceback", async () => {
    const huge = `1${"0".repeat(399)}`;
    const raw = (rows: string) => ({ raw: `{"msg":"success","status":200,"data":[${rows}]}` });
    const run = await quote(
      ["--id", "0050,2330,AAPL"],
      {
        "0050": raw('{"date":"2026-09-25","close":1e999},{"date":"2026-09-24","close":179}'),
        "2330": raw('{"date":"2026-09-25","close":NaN},{"date":"2026-09-24","close":-Infinity}'),
        AAPL: raw(`{"date":"2026-09-24","Close":${huge},"Adj_Close":${huge}}`),
      },
      "k",
    );
    expect(run.exitCode).toBe(0);
    expect(run.stderr).not.toContain("Traceback");
    expect(printed(run.stdout)).toEqual({
      quotes: [expect.objectContaining({ id: "0050", close: 179, date: "2026-09-24" })],
      missing: [
        { id: "2330", reason: "no_data" },
        { id: "AAPL", reason: "no_data" },
      ],
    });
  });

  test("a malformed date or status from the API still prints valid JSON", async () => {
    const run = await quote(
      ["--id", "0050,2330"],
      {
        "0050": {
          raw: String.raw`{"status":200,"data":[{"date":"\ud800","close":181},{"date":"2026-9-30","close":182},{"date":"2026-09-25","close":180}]}`,
        },
        "2330": { raw: String.raw`{"status":"\ud800","data":[]}` },
      },
      "k",
    );
    expect(run.exitCode).toBe(1);
    expect(run.stderr).not.toContain("Traceback");
    expect(printed(run.stdout)).toEqual({
      quotes: [expect.objectContaining({ id: "0050", close: 180, date: "2026-09-25" })],
      missing: [{ id: "2330", reason: String.raw`request_failed: FinMind status '\ud800'` }],
    });
  });

  test("a 402 in the body stops the same way as an HTTP 402", async () => {
    const run = await quote(
      ["--id", "0050,2330,AAPL"],
      {
        "0050": ok([tw("2026-09-25", 180)]),
        "2330": { body: { msg: "upper limit", status: 402 } },
        AAPL: ok([]),
      },
      "k",
    );
    expect(run.exitCode).toBe(1);
    expect(run.requests.map((r) => r.query.data_id)).toEqual(["0050", "2330"]);
    expect(printed(run.stdout).missing).toEqual([
      { id: "2330", reason: "quota" },
      { id: "AAPL", reason: "quota" },
    ]);
  });

  test("an error that quotes the key is printed with the key masked", async () => {
    const secret = "fm-secret-7f3a9c";
    const run = await quote(["--id", "2330"], { "2330": { echoAuth: true } }, secret);
    expect(run.exitCode).toBe(1);
    expect(printed(run.stdout).missing).toEqual([
      { id: "2330", reason: "request_failed: refused Bearer <key>" },
    ]);
    expect(run.stdout).not.toContain(secret);
    expect(run.stderr).not.toContain(secret);
  });

  test.each<[string, string | undefined]>([
    ["absent", undefined],
    ["blank", "  \n"],
  ])("no key (%s) ends with 3, one stderr line and no request", async (_, secret) => {
    const run = await quote(["--id", "2330"], {}, secret);
    expect(run.exitCode).toBe(3);
    expect(run.stderr.trim().split("\n")).toHaveLength(1);
    expect(run.stderr).toContain("tars secret set finmind");
    expect(run.stderr).not.toContain("Traceback");
    expect(run.requests).toEqual([]);
  });

  test.each<[string, string[]]>([
    ["no --id", []],
    ["a bad id", ["--id", "23 30"]],
    ["an empty id", ["--id", "2330,"]],
    ["21 ids", ["--id", Array.from({ length: 21 }, (_, i) => String(1000 + i)).join(",")]],
  ])("%s ends with 2 before the key is read", async (_, args) => {
    const run = await quote(args, {});
    expect(run.exitCode).toBe(2);
    expect(run.stderr).not.toContain("Traceback");
    expect(run.requests).toEqual([]);
  });
});
