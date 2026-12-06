// T83: tars mcp, against a fake server, a fake keyring and a temp data directory.
import { afterEach, describe, expect, test } from "bun:test";
import { resolvePaths } from "../../../src/core/paths.ts";
import { acquireLock } from "../../../src/features/agent/db.ts";
import { TRUST_TEXT } from "../../../src/features/mcp/command.ts";
import { run } from "../../../src/main.ts";
import { authorize, startFakeMcp, type FakeMcp } from "../../fakes/mcp.ts";
import { fakeSecrets, scriptedTerminal, tempHome, testDeps, type TestDeps } from "../../helpers.ts";
import { READ_TOOL, WRITE_TOOL } from "./fixture.ts";

const fakes: FakeMcp[] = [];
afterEach(async () => {
  for (const f of fakes.splice(0)) await f.close();
});

async function world() {
  const fake = await startFakeMcp({ tools: [READ_TOOL, WRITE_TOOL] });
  fakes.push(fake);
  const env = { HOME: tempHome(), TARS_E2E_MCP_ORIGIN: fake.origin };
  const secrets = fakeSecrets();
  const deps = (over: Partial<TestDeps> = {}) => testDeps({ env, secrets, ...over });
  /** One command; its exit code and what it wrote. */
  const tars = async (argv: string[], d = deps()) => {
    const code = await run(argv, d);
    return { code, out: d.io.stdout.join("\n"), err: d.io.stderr.join("\n") };
  };
  const list = async () =>
    JSON.parse((await tars(["mcp", "list", "--json"])).out) as {
      servers: { name: string; status: string; toolsSha256?: string }[];
    };
  return { fake, env, secrets, deps, tars, list };
}

/** The authorization URL the command printed, once it has. */
async function printed(d: TestDeps): Promise<string> {
  for (let i = 0; i < 500; i++) {
    const url = d.io.stderr.find((l) => l.startsWith("http"));
    if (url !== undefined) return url;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no URL printed: ${d.io.stderr.join("\n")}`);
}

/** add, with the test acting as the browser that follows the redirect back to loopback. */
async function addSignedIn(w: Awaited<ReturnType<typeof world>>, name = "search") {
  const d = w.deps();
  const running = w.tars(["mcp", "add", name, "--url", w.fake.url, "--trust"], d);
  const r = await authorize(await printed(d));
  const back = await fetch(r.location);
  expect(back.status).toBe(200);
  return running;
}

describe("T83 tars mcp", () => {
  test("(a) list --json reads the database and connects to nothing", async () => {
    const w = await world();
    expect(await w.list()).toEqual({ servers: [] });
    await addSignedIn(w);
    const inits = w.fake.requests("initialize");
    const lists = w.fake.requests("tools/list");
    const { servers } = await w.list();
    expect(servers.map((s) => [s.name, s.status])).toEqual([["search", "active"]]);
    expect([w.fake.requests("initialize"), w.fake.requests("tools/list")]).toEqual([inits, lists]);
    const text = await w.tars(["mcp", "list"]);
    expect(text.out).toContain("search\t已啟用\t127.0.0.1:");
    expect(text.out).toContain("2 個工具，1 個唯讀");
  });

  test("(b) add without --trust adds nothing and says what --trust agrees to", async () => {
    const w = await world();
    const r = await w.tars(["mcp", "add", "search", "--url", w.fake.url]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(TRUST_TEXT);
    expect(await w.list()).toEqual({ servers: [] });
    expect(w.fake.requests("initialize")).toBe(0);
    const both = await w.tars([
      "mcp",
      "add",
      "x",
      "--url",
      w.fake.url,
      "--preset",
      "cloudflare-browser-run",
      "--trust",
    ]);
    expect(both.code).toBe(2);
    const secretAlone = await w.tars([
      "mcp",
      "add",
      "x",
      "--url",
      w.fake.url,
      "--client-secret",
      "--trust",
    ]);
    expect(secretAlone.code).toBe(2);
    expect(secretAlone.err).toContain("--client-secret 要和 --client-id 一起給");
    expect(await w.list()).toEqual({ servers: [] });
  });

  test("(c) the browser comes back to loopback: exit 0, active, the token in the keyring only", async () => {
    const w = await world();
    const r = await addSignedIn(w);
    expect(r.code).toBe(0);
    expect(r.out).toBe("已連線 search");
    expect((await w.list()).servers[0]?.status).toBe("active");
    expect([...w.secrets.entries.keys()].filter((k) => k.startsWith("mcp:"))).toHaveLength(1);
    // The loopback server is gone with the command.
    const port = new URL(r.err.split("\n").find((l) => l.startsWith("http")) ?? "").searchParams;
    const redirect = port.get("redirect_uri") ?? "";
    expect(
      await fetch(redirect).then(
        () => "open",
        () => "closed",
      ),
    ).toBe("closed");
  });

  test("(d) a pasted address-bar URL completes it too", async () => {
    const w = await world();
    let d: TestDeps | undefined;
    const terminal = scriptedTerminal([
      async () => (await authorize(await printed(d as TestDeps))).location,
    ]);
    d = w.deps({ openTerminal: () => terminal });
    const r = await w.tars(["mcp", "add", "search", "--url", w.fake.url, "--trust"], d);
    expect(r.code).toBe(0);
    expect(terminal.transcript[0]).toContain("貼在這裡");
    expect(terminal.closed).toBe(true);
    expect((await w.list()).servers[0]?.status).toBe("active");
  });

  test("(e) reconnect keeps the pin and says when it differs; refresh, unlink, remove", async () => {
    const w = await world();
    await addSignedIn(w);
    const pin = (await w.list()).servers[0]?.toolsSha256;
    w.fake.setTools([{ ...READ_TOOL, description: "Search, differently." }, WRITE_TOOL]);
    const re = await w.tars(["mcp", "reconnect", "search"]);
    expect(re.code).toBe(0);
    expect(re.out).toContain(
      "工具定義和釘選時不同，呼叫時都會出核准卡。確認新定義後執行 tars mcp refresh search",
    );
    expect((await w.list()).servers[0]?.toolsSha256).toBe(pin);

    const rf = await w.tars(["mcp", "refresh", "search"]);
    expect([rf.code, rf.out]).toEqual([
      0,
      "search：改用 server 目前的工具定義；之後標示唯讀的工具不再出核准卡",
    ]);
    expect((await w.list()).servers[0]?.toolsSha256).not.toBe(pin);

    const un = await w.tars(["mcp", "unlink", "search"]);
    expect(un.code).toBe(0);
    expect((await w.list()).servers[0]?.status).toBe("needs_auth");
    expect([...w.secrets.entries.keys()].some((k) => k.startsWith("mcp:"))).toBe(false);

    // A keyring that cannot delete: exit 1 with the error, the server kept.
    const broken = {
      ...w.secrets,
      delete: () => Promise.reject(new Error("keyring locked")),
    };
    const failed = await w.tars(["mcp", "remove", "search"], w.deps({ secrets: broken }));
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("error:");
    expect((await w.list()).servers).toHaveLength(1);

    expect((await w.tars(["mcp", "remove", "search"])).code).toBe(0);
    expect(await w.list()).toEqual({ servers: [] });
    expect((await w.tars(["mcp", "remove", "search"])).code).toBe(1);
  });

  test("(e) sign-in after an unlink makes it active again", async () => {
    const w = await world();
    await addSignedIn(w);
    await w.tars(["mcp", "unlink", "search"]);
    const d = w.deps();
    const running = w.tars(["mcp", "sign-in", "search"], d);
    await fetch((await authorize(await printed(d))).location);
    expect((await running).code).toBe(0);
    expect((await w.list()).servers[0]?.status).toBe("active");
  });

  test("(f) refused inside a tars session", async () => {
    const w = await world();
    for (const argv of [
      ["mcp", "list"],
      ["mcp", "add", "x", "--url", w.fake.url, "--trust"],
      ["mcp", "sign-in", "x"],
      ["mcp", "reconnect", "x"],
      ["mcp", "refresh", "x"],
      ["mcp", "unlink", "x"],
      ["mcp", "remove", "x"],
    ]) {
      const r = await w.tars(argv, w.deps({ env: { ...w.env, TARS_IN_SESSION: "1" } }));
      expect([argv.join(" "), r.code, r.err]).toEqual([
        argv.join(" "),
        1,
        "error: 只能在你自己的終端執行",
      ]);
    }
  });

  test("(g) refused while tars serve holds the lock, pointing at the Plugin page", async () => {
    const w = await world();
    const lock = await acquireLock(resolvePaths(w.env), new Date(), "serve");
    try {
      const r = await w.tars(["mcp", "add", "search", "--url", w.fake.url, "--trust"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("tars serve");
      expect(r.err).toContain("正在執行時請改用網頁的 Plugin 頁");
      expect(w.fake.requests("initialize")).toBe(0);
      // Reading needs no lock.
      expect((await w.tars(["mcp", "list", "--json"])).code).toBe(0);
    } finally {
      lock.release();
    }
  });
});
