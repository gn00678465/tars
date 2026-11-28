import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig } from "../../../src/features/agent/config.ts";
import { prepareRun, sandboxJob, trialNetwork } from "../../../src/features/script/execute.ts";
import {
  lookup,
  parseHostUrl,
  resolveRegistered,
  urlVar,
  type HostRegistry,
} from "../../../src/features/script/hosts.ts";
import {
  domainText,
  parseScriptMeta,
  requireScriptMeta,
  ScriptMetaError,
} from "../../../src/features/script/metadata.ts";
import { redact, REDACTED } from "../../../src/features/script/redact.ts";
import { sandboxEnv } from "../../../src/features/script/sandbox.ts";
import { fakeSecrets, tempHome } from "../../helpers.ts";
import { sampleScript } from "./sample.ts";

const ADDRESS = "https://memos.example.org/base";
const KEY = "memos_pat_EXAMPLE-0123456789";

const lines = (domains: string, secret?: string) => [
  'name = "memos-todo"',
  'summary = "s"',
  ...(secret === undefined ? [] : [`secret = "${secret}"`]),
  `domains = ${domains}`,
  'effects = "external-write"',
  'args = "a"',
  'outputs = "o"',
  'exit = { 0 = "ok" }',
];
const meta = (domains = '["host:memos"]', secret: string | undefined = "memos") =>
  requireScriptMeta(sampleScript({ tarsLines: lines(domains, secret) }));
const problems = (domains: string, secret?: string) => {
  try {
    parseScriptMeta(sampleScript({ tarsLines: lines(domains, secret) }));
    return [];
  } catch (err) {
    if (!(err instanceof ScriptMetaError)) throw err;
    return err.problems;
  }
};

describe("config.toml [hosts]", () => {
  const parse = (hosts: Record<string, unknown>) => parseConfig({ hosts });

  test("keeps the address with its port and path, without the trailing /", () => {
    const { config, problems } = parse({
      memos: "https://Memos.Example.org/",
      fava: "http://192.168.1.10:5000/beancount/",
    });
    expect(problems).toEqual([]);
    expect(config.hosts).toEqual({
      memos: "https://memos.example.org",
      fava: "http://192.168.1.10:5000/beancount",
    });
  });

  test("no [hosts] registers nothing", () => {
    expect(parseConfig({}).config.hosts).toEqual({});
  });

  test.each([
    ["Memos", "https://a.example", "is not a name"],
    ["memos", 42, "must be a string"],
    ["memos", "memos.example.org", "is not a URL"],
    ["memos", "ftp://memos.example.org", "must be http or https"],
    ["memos", "https://user:pass@memos.example.org", "must not hold a user or password"],
    ["memos", "https://key@memos.example.org", "must not hold a user or password"],
    ["memos", "https://memos.example.org/?token=x", "must not have a query or fragment"],
    ["memos", "https://memos.example.org/#x", "must not have a query or fragment"],
    ["memos", "http://localhost:5230", "never reaches localhost"],
    ["memos", "http://[::1]:5230", "IPv6 is not supported"],
    ["memos", "https://*.example.com/", "must name one host, not a wildcard"],
    ["memos", `https://m.example.org/${"a".repeat(243)}`, "is too long"],
    ["memos", "http://memos.example.org", "must be https"],
    ["memos", "http://8.8.8.8", "must be https"],
    ["memos", "http://172.32.0.1", "must be https"],
    ["memos", "http://100.64.0.1", "must be https"],
    ["memos", "http://169.254.1.1", "must be https"],
    ["memos", "http://nas.home.arpa", "must be https"],
    ["memos", "http://example.local.evil.org", "must be https"],
  ])("[hosts] %s = %p is a problem", (name, value, said) => {
    const { problems } = parse({ [name]: value });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith(`[hosts] ${name} `);
    expect(problems[0]).toContain(said);
  });

  test.each([
    "http://127.0.0.1:5230",
    "http://10.0.0.5",
    "http://172.16.0.1",
    "http://172.31.255.1",
    "http://192.168.1.10:5000/beancount",
    "http://nas.local",
    "http://fava.lan:5000",
    "http://nas",
  ])("http is accepted on a home or office network: %s", (value) => {
    expect(parseConfig({ hosts: { memos: value } }).problems).toEqual([]);
  });

  test("host and path of 256 characters fit the relay's limit", () => {
    const value = `https://m.example.org/${"a".repeat(242)}`;
    expect(parseConfig({ hosts: { memos: value } }).problems).toEqual([]);
  });

  test("[hosts] that is not a table is a problem", () => {
    expect(parseConfig({ hosts: "x" }).problems).toContain("[hosts] must be a table");
  });

  test("the host part is what the sandbox lets through, port included", () => {
    expect(parseHostUrl("http://192.168.1.10:5000/beancount")).toEqual({
      url: "http://192.168.1.10:5000/beancount",
      host: "192.168.1.10:5000",
      shown: "192.168.1.10:5000/beancount",
    });
    expect(parseHostUrl("https://memos.example.org:443/")).toEqual({
      url: "https://memos.example.org",
      host: "memos.example.org",
      shown: "memos.example.org",
    });
  });
});

describe('domains = ["host:<name>"]', () => {
  test("parses to a registered name and prints back as written", () => {
    const m = meta('["host:memos", "host:fava-2"]');
    expect(m.domains).toEqual([
      { kind: "registered", name: "memos" },
      { kind: "registered", name: "fava-2" },
    ]);
    expect(m.domains.map(domainText)).toEqual(["host:memos", "host:fava-2"]);
  });

  test.each([
    ['["host:Memos"]', "the name after host: must be"],
    ['["host:"]', "the name after host: must be"],
    ['["host:memos", "host:memos"]', "is listed twice"],
    ['["secret:url", "host:memos"]', 'cannot be used together; keep "host:"'],
  ])("%s is a problem", (domains, said) => {
    expect(problems(domains, "memos").join("\n")).toContain(said);
  });

  test("works without a secret, for a private service that needs no key", () => {
    expect(meta('["host:memos"]', undefined).domains).toEqual([
      { kind: "registered", name: "memos" },
    ]);
  });

  test("the variable name upper-cases the name and turns - into _", () => {
    expect(urlVar("memos")).toBe("TARS_URL_MEMOS");
    expect(urlVar("fava-2")).toBe("TARS_URL_FAVA_2");
  });
});

describe("a run of a host: script", () => {
  function setup(stored: string | null = KEY, hosts: Record<string, string> = { memos: ADDRESS }) {
    const scriptsDir = tempHome();
    mkdirSync(join(scriptsDir, "secrets"));
    writeFileSync(join(scriptsDir, "secrets", "memos.json"), JSON.stringify({ type: "static" }));
    const registry: HostRegistry = { file: "/home/u/.config/tars/config.toml", hosts };
    let reads = 0;
    return {
      scriptsDir,
      secrets: fakeSecrets(stored === null ? {} : { "script:memos": stored }),
      google: { auth: "http://127.0.0.1:9", token: "http://127.0.0.1:9", timeoutMs: 1000 },
      hosts: async () => {
        reads += 1;
        return registry;
      },
      reads: () => reads,
    };
  }
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => "",
      (err: Error) => err.message,
    );

  test("lets the registered host through, hands over the address and the bare key", async () => {
    const { net, given } = await prepareRun(meta(), 60_000, setup());
    expect(net).toEqual({ kind: "allow", hosts: ["memos.example.org"] });
    expect(given.urls).toEqual({ TARS_URL_MEMOS: ADDRESS });
    expect(given.secret).toBe(KEY);
  });

  test("masks the key, the address and the host name in what the script prints", async () => {
    const { given } = await prepareRun(meta(), 60_000, setup());
    const out = redact(
      `GET ${ADDRESS}/api ${encodeURIComponent(ADDRESS)} memos.example.org ${KEY}`,
      given.needles,
    );
    expect(out).not.toContain("memos.example.org");
    expect(out).not.toContain(KEY);
    expect(out).toContain(REDACTED);
  });

  test("every time the address or host name appears, not only the first", async () => {
    const { given } = await prepareRun(meta(), 60_000, setup());
    const out = redact(
      `a ${ADDRESS} b ${ADDRESS} c memos.example.org d memos.example.org`,
      given.needles,
    );
    expect(out).toBe(`a ${REDACTED} b ${REDACTED} c ${REDACTED} d ${REDACTED}`);
  });

  test("the script's environment holds TARS_URL_<name> and the bare key", async () => {
    const { net, given } = await prepareRun(meta(), 60_000, setup());
    const venv = { dir: "/s/venv", python: "/s/venv/bin/python" };
    const env = sandboxEnv(sandboxJob("/s", venv, { args: [], timeoutMs: 60_000 }, net, given));
    expect(env.TARS_URL_MEMOS).toBe(ADDRESS);
    expect(env.TARS_SECRET).toBe(KEY);
    // M5 G1: the run's key, not a secret; one of its own when the run was given none.
    expect(env.TARS_IDEMPOTENCY_KEY).toMatch(/^[0-9a-f]{32}$/);
    expect(Object.keys(env).toSorted()).toEqual([
      "HOME",
      "LANG",
      "PATH",
      "TARS_IDEMPOTENCY_KEY",
      "TARS_SECRET",
      "TARS_URL_MEMOS",
    ]);
    const given2 = sandboxJob(
      "/s",
      venv,
      { args: [], timeoutMs: 1, key: "b".repeat(32) },
      net,
      given,
    );
    expect(sandboxEnv(given2).TARS_IDEMPOTENCY_KEY).toBe("b".repeat(32));
  });

  test("an unregistered name names the line to add, before the keyring is read", async () => {
    const ctx = setup(null, {});
    const message = await refusal(prepareRun(meta(), 60_000, ctx));
    expect(message).toBe(
      'memos-todo 連線的 "host:memos" 沒有登記。請使用者在 /home/u/.config/tars/config.toml 加：[hosts] memos = "https://<你的主機>"',
    );
    expect(message).not.toContain("JSON");
  });

  test("a value stored as JSON is refused and never handed over", async () => {
    const old = JSON.stringify({ url: ADDRESS, key: KEY });
    const message = await refusal(prepareRun(meta(), 60_000, setup(old)));
    expect(message).toBe(
      "script:memos holds a value in the old format; ask the user to store just the key, in their own terminal: tars secret set memos",
    );
    expect(message).not.toContain(KEY);
    expect(message).not.toContain("memos.example.org");
  });

  test("a script with a fixed host and a JSON value is refused the same way", async () => {
    const old = JSON.stringify({ url: ADDRESS, key: KEY });
    const message = await refusal(prepareRun(meta('["api.example.com"]'), 60_000, setup(old)));
    expect(message).toContain("tars secret set memos");
  });

  test('a "secret:url" script keeps its JSON until it moves to host:', async () => {
    const old = JSON.stringify({ url: "https://bark.example.org", key: KEY });
    const ctx = setup(old);
    const { net, given } = await prepareRun(meta('["secret:url"]'), 60_000, ctx);
    expect(net).toEqual({ kind: "allow", hosts: ["bark.example.org"] });
    expect(given.urls).toEqual({});
    expect(ctx.reads()).toBe(0);
  });

  test("a script without host: never reads config.toml", async () => {
    const ctx = setup();
    await prepareRun(meta('["api.example.com"]'), 60_000, ctx);
    expect(ctx.reads()).toBe(0);
  });

  test("a trial resolves no host: name", () => {
    expect(trialNetwork(meta())).toEqual({ kind: "none" });
    const readOnly = requireScriptMeta(
      sampleScript({
        tarsLines: lines('["host:memos"]', "memos").map((l) =>
          l.startsWith("effects") ? 'effects = "read-only"' : l,
        ),
      }),
    );
    expect(trialNetwork(readOnly)).toEqual({ kind: "none" });
  });
});

describe("names an object's prototype answers to", () => {
  const PROTO = ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"];
  const registry: HostRegistry = { file: "/c/config.toml", hosts: parseConfig({}).config.hosts };

  test.each(PROTO)("%s is not registered in an empty [hosts]", (name) => {
    expect(lookup(registry.hosts, name)).toBeUndefined();
    const m = { ...meta(), domains: [{ kind: "registered" as const, name }] };
    expect(() => resolveRegistered(m, registry)).toThrow(
      `memos-todo 連線的 "host:${name}" 沒有登記。請使用者在 /c/config.toml 加：[hosts] ${name} = "https://<你的主機>"`,
    );
  });

  test("host:constructor parses, and registering it works like any name", () => {
    const { config, problems } = parseConfig({ hosts: { constructor: "https://c.example.org" } });
    expect(problems).toEqual([]);
    const m = meta('["host:constructor"]');
    expect(resolveRegistered(m, { file: "/c", hosts: config.hosts }).hosts).toEqual({
      constructor: "c.example.org",
    });
  });

  test.each(["toString", "__proto__"])("host:%s is not a name a script can write", (name) => {
    expect(problems(`["host:${name}"]`, "memos").join("\n")).toContain(
      "the name after host: must be",
    );
  });
});
