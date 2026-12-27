import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseServer,
  parseVersionNack,
  PROTOCOL_VERSION,
  skillInvocationText,
  SKILL_TEXT,
  SNAPSHOT_BYTES,
  TOOL_TEXT_BYTES,
  type FrameToRelay,
  type ServerMessage,
  type WireApproval,
  type WireItem,
  type WireStatus,
  VOICE_SAMPLE_RATE,
} from "@tars/protocol";
import type { ByokOutcome, ByokResult, ByokSealResult } from "@tars/protocol";
import { readDrawnView } from "@tars/protocol/ui-view";
import { utcDay } from "../../../src/features/agent/catalog.ts";
import type { ProviderConfig } from "../../../src/features/agent/config.ts";
import { E2E_GEMINI_LIVE_VAR, VOICE_USD_PER_MINUTE } from "../../../src/features/serve/voice.ts";
/** A summary as the fake model writes it; Pi stores the text as given. */
const SUMMARY_HEADINGS = ["Goal", "Progress", "Next Steps"];
import { estimateTokens, utf8Bytes } from "../../../src/features/agent/bytes.ts";
import { CONFIG_TEMPLATE, loadConfig } from "../../../src/features/agent/config.ts";
import { live, startFakeLive, type FakeLive } from "../../fakes/gemini-live.ts";
import { adjust } from "../../../src/features/agent/ledger.ts";
import * as approvals from "../../../src/features/agent/approvals.ts";
import * as questions from "../../../src/features/agent/questions.ts";
import * as store from "../../../src/features/agent/store.ts";
import { ScriptGate } from "../../../src/features/serve/scripts.ts";
import { Dispatch, DROP } from "../../../src/features/serve/dispatch.ts";
import { wireLookup } from "../../../src/features/serve/wire.ts";
import type { Verdict } from "../../../src/features/serve/access.ts";
import { tarsCall, text, toolUse } from "../../fakes/anthropic.ts";
import sample from "../../../apps/web/src/components/ledger-form.sample.json";
import {
  INVESTOR_GROUPS,
  institutionalResult,
  institutionalScreen,
  playbookBql,
  stockResult,
  stockScreen,
} from "../../../apps/web/src/components/view/screens.sample.ts";
import { seedTurn } from "../agent/db-fixture.ts";
import { tempHome, testDeps } from "../../helpers.ts";
import { goodKey, startKeyApi, type FakeKeyApi } from "../../fakes/key-api.ts";
import { sealed } from "./byok-fixture.ts";
import {
  configWith,
  engineHarness,
  writeCatalog,
  MODEL_ENTRY,
  type EngineHarness,
  type HarnessOptions,
} from "../agent/engine-fixture.ts";
import { installSample, sampleScript } from "../script/sample.ts";
import { addScript } from "../agent/pi-fixture.ts";
import { ruleFor } from "../../../src/features/agent/core/grants.ts";
import { adapterFor } from "../../../src/features/agent/provider.ts";
import { run } from "../../../src/main.ts";
import { openWikiDb } from "../../../src/features/wiki/db.ts";
import { readTurnParts, sourceRef } from "../../../src/features/wiki/evidence.ts";
import {
  CONN_A,
  CONN_B,
  manualTimers,
  recordedLog,
  testHub,
  type RecordedLog,
  type ManualTimers,
  type TestHub,
} from "./fixture.ts";

const VERSION = "0123456789abcdef";
const harnesses: EngineHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
});

function fakeTars(body: string): string {
  const path = join(tempHome(), "fake-tars");
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

interface Setup {
  h: EngineHarness;
  hub: TestHub;
  timers: ManualTimers;
  d: Dispatch;
  frames: FrameToRelay[];
  /** Finishes the checks waiting on jwt "held". */
  release(): void;
  /** How many checks are waiting on jwt "held". */
  checking(): number;
  log: RecordedLog;
  db: Database;
  reconciled: string[];
  env: Record<string, string>;
  /** Sends a client message from `conn`. */
  msg(conn: string, kind: string, p: unknown, extra?: Record<string, unknown>): Promise<string>;
  open(conn: string, jwt?: string): Promise<void>;
  /** open + hello. */
  ready(conn: string): Promise<void>;
}

let ids = 0;
const CERT_EXPIRES = 1_900_000_000_000;
/** A skill in the local end's skills directory, as tars install leaves it. */
function skillIn(s: Setup, name: string, description: string): void {
  mkdirSync(join(s.h.paths.skills, name), { recursive: true });
  writeFileSync(
    join(s.h.paths.skills, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\nbody\n`,
  );
}

async function setup(
  extra: Omit<HarnessOptions, "selfCommand"> = {},
  o: {
    /** Another tars serve on this harness's agent.db and engine, as after a restart. */
    readonly h?: EngineHarness;
    readonly sleep?: (ms: number) => Promise<void>;
    /** In place of the script gate's count, which status() waits on. */
    readonly scriptsAwaiting?: () => Promise<number>;
  } = {},
): Promise<Setup> {
  const h = o.h ?? (await engineHarness({ selfCommand: [fakeTars('echo "ran $*"')], ...extra }));
  if (o.h === undefined) harnesses.push(h);
  const timers = manualTimers(h.clock.now().getTime());
  const log = recordedLog();
  const hub = testHub({ timers, log, lookup: wireLookup(h.db) });
  const frames: FrameToRelay[] = [];
  const reconciled: string[] = [];
  const env: Record<string, string> = {};
  const held: (() => void)[] = [];
  const verdicts: Record<string, Verdict> = {
    good: { ok: true, exp: Number.MAX_SAFE_INTEGER },
    short: { ok: true, exp: timers.now() + 1000 },
    bad: { ok: false, reason: "denied" },
    nokeys: { ok: false, reason: "keys_unavailable" },
  };
  const d = new Dispatch({
    db: h.db,
    paths: h.paths,
    engine: h.engine,
    verifier: {
      verify: async (jwt) => {
        if (jwt === "throw") throw new Error("boom");
        // Access's keys still on their way: the test lets the check finish.
        if (jwt === "held") await new Promise<void>((done) => held.push(done));
        return verdicts[jwt === "held" ? "good" : jwt] ?? { ok: false, reason: "denied" };
      },
    },
    hub,
    version: "0.0.1",
    log,
    now: timers.now,
    sendFrame: (f) => {
      frames.push(f);
      if (f.t === "drop") hub.registry.remove(f.conn);
    },
    config: async () => (await loadConfig(h.paths)).config,
    reconcile: async (p) => void reconciled.push(p),
    sleep: o.sleep ?? ((ms) => Bun.sleep(Math.min(ms, 5))),
    changed: () => undefined,
    certExpiresAt: () => CERT_EXPIRES,
    secrets: h.secrets,
    mcp: h.mcp,
    scripts: Object.assign(
      new ScriptGate({
        scriptsDir: h.paths.scripts,
        gate: () => {
          throw new Error("no approval in this test");
        },
        now: timers.now,
        log: log,
      }),
      o.scriptsAwaiting === undefined ? {} : { awaiting: o.scriptsAwaiting },
    ),
    env,
    warn: () => undefined,
    voiceTiming: { flushMs: 20 },
  });
  const s: Setup = {
    h,
    hub,
    timers,
    d,
    frames,
    release: () => {
      for (const done of held.splice(0)) done();
    },
    log,
    checking: () => held.length,
    db: h.db,
    reconciled,
    env,
    async msg(conn, kind, p, extra = {}) {
      const id = `c-${++ids}`;
      await d.onFrame({ t: "msg", conn, m: { v: PROTOCOL_VERSION, id, kind, p, ...extra } });
      return id;
    },
    open: (conn, jwt = "good") => d.onFrame({ t: "open", conn, jwt, country: "TW", ua: "Firefox" }),
    async ready(conn) {
      await s.open(conn);
      await s.msg(conn, "hello", {});
    },
  };
  return s;
}

const wireBytesOf = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
const reply = (s: Setup, conn: string, re: string) => s.hub.to(conn).find((m) => m.re === re);
const reason = (m: ServerMessage | undefined) => (m?.p as { reason?: string } | undefined)?.reason;
const allValid = (s: Setup) => {
  const bad = s.hub.sent.filter((x) => !parseServer(JSON.stringify(x.m)).ok).map((x) => x.m);
  expect(bad).toEqual([]);
};
const ended = (s: Setup, conn: string) =>
  s.hub.to(conn, "turn").some((m) => (m.p as { state: string }).state !== "started");

describe("Dispatch: connections", () => {
  test("open: checked here; a bad login is dropped 4003, unfetchable keys 4004", async () => {
    const s = await setup();
    await s.open(CONN_A);
    expect(s.hub.registry.get(CONN_A)).toMatchObject({
      country: "TW",
      ua: "Firefox",
      hello: false,
    });
    await s.open(CONN_B, "bad");
    await s.open("33333333-3333-4333-8333-333333333333", "nokeys");
    expect(s.frames).toEqual([
      { t: "drop", conn: CONN_B, code: DROP.auth },
      { t: "drop", conn: "33333333-3333-4333-8333-333333333333", code: DROP.keys },
    ]);
    expect(s.hub.registry.get(CONN_B)).toBeUndefined();
  });

  test("a message from a connection this side never checked gets not_allowed and a drop", async () => {
    const s = await setup();
    await s.msg(CONN_A, "conv.list", {});
    expect(s.frames).toHaveLength(2);
    expect(s.frames[0]).toMatchObject({
      t: "msg",
      to: CONN_A,
      m: { kind: "nack", p: { reason: "not_allowed" } },
    });
    expect(s.frames[1]).toEqual({ t: "drop", conn: CONN_A, code: DROP.auth });
  });

  test("before hello only hello is answered; hello gives epoch, status, pending approvals", async () => {
    const s = await setup();
    await s.open(CONN_A);
    const early = await s.msg(CONN_A, "conv.list", {});
    expect(reply(s, CONN_A, early)?.p).toEqual({ reason: "version", need: "client" });
    const hi = await s.msg(CONN_A, "hello", {});
    expect(reply(s, CONN_A, hi)).toMatchObject({
      kind: "hello",
      p: { epoch: store.readEpoch(s.db), tars: "0.0.1" },
    });
    expect(s.hub.to(CONN_A).map((m) => m.kind)).toEqual(["nack", "hello", "status"]);
    allValid(s);
  });

  test("a malformed message is bad_message; a newer version asks for a newer local end", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    const bad = await s.msg(CONN_A, "conv.list", { extra: 1 });
    expect(reason(reply(s, CONN_A, bad))).toBe("bad_message");
    await s.d.onFrame({
      t: "msg",
      conn: CONN_A,
      m: { v: PROTOCOL_VERSION + 1, id: "v-1", kind: "hello", p: {} },
    });
    expect(reply(s, CONN_A, "v-1")?.p).toEqual({ reason: "version", need: "local" });
  });

  test("an older page's hello is refused in its own version, asking for a newer page", async () => {
    const s = await setup();
    await s.open(CONN_A);
    const old = PROTOCOL_VERSION - 1;
    await s.d.onFrame({ t: "msg", conn: CONN_A, m: { v: old, id: "v-0", kind: "hello", p: {} } });
    expect(reply(s, CONN_A, "v-0")).toMatchObject({
      v: old,
      kind: "nack",
      p: { reason: "version", need: "client" },
    });
    expect(parseVersionNack(JSON.stringify(reply(s, CONN_A, "v-0")))).toEqual({
      re: "v-0",
      need: "client",
    });
  });

  test("a turn that starts while status waits on its parts: the status sent says it runs", async () => {
    // The page ends a turn it shows when a status says none runs (Router ruling #113).
    let held: ((n: number) => void) | undefined;
    let hold = false;
    const s = await setup(
      {},
      {
        sleep: (ms) => Bun.sleep(ms),
        scriptsAwaiting: () =>
          hold ? new Promise<number>((done) => (held = done)) : Promise.resolve(0),
      },
    );
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    hold = true;
    const asked = s.msg(CONN_A, "status.get", {});
    await until(() => held !== undefined);
    s.h.fake.reply({ kind: "hang" });
    await s.msg(CONN_B, "turn.submit", { requestId: "r-1", text: "嗨" });
    expect(s.d.current).toBeDefined();
    hold = false;
    held?.(0);
    const re = await asked;
    expect((reply(s, CONN_A, re)?.p as WireStatus | undefined)?.turnRunning).toBe(true);
    await until(() => s.d.current?.frontend.turnId !== undefined);
    await s.d.stop(5000);
  });

  test("SIGINT's stop aborts the turn and waits for its cleanup", async () => {
    // Real waits: the engine's abort goes through Pi, more than the 5 ms the other tests wait.
    const s = await setup({}, { sleep: (ms) => Bun.sleep(ms) });
    await s.ready(CONN_A);
    s.h.fake.reply({ kind: "hang" });
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "嗨" });
    await until(() => s.d.current?.frontend.turnId !== undefined);
    await s.d.stop(5000);
    expect(s.d.current).toBeUndefined();
  });

  test("a failing handler is logged, not thrown, with where it failed and nothing personal", async () => {
    const s = await setup();
    await s.open(CONN_A, "throw");
    expect(s.hub.registry.size).toBe(0);
    expect(s.log.lines.filter((l) => l.event === "warning")).toEqual([
      {
        event: "warning",
        fields: { connId: store.shortId(CONN_A), frame: "open", errorName: "Error" },
      },
    ]);
  });

  test("a connection with 32 frames waiting is dropped 4005; what it queued does nothing", async () => {
    const s = await setup();
    const waiting = [s.open(CONN_A, "held")];
    for (let i = 0; i < 31; i++) waiting.push(s.msg(CONN_A, "hello", {}).then(() => undefined));
    expect(s.frames).toEqual([]);
    waiting.push(s.msg(CONN_A, "conv.list", {}).then(() => undefined));
    waiting.push(s.msg(CONN_A, "conv.list", {}).then(() => undefined));
    expect(s.frames).toEqual([{ t: "drop", conn: CONN_A, code: DROP.flood }]);
    s.release();
    await Promise.all(waiting);
    expect(s.hub.registry.get(CONN_A)).toBeUndefined();
    expect(s.hub.sent).toEqual([]);
    expect(s.frames).toHaveLength(1);
    expect(s.log.lines).toContainEqual({
      event: "conn",
      fields: { state: "closed", connId: store.shortId(CONN_A), code: DROP.flood, count: 32 },
    });
    // Another connection never waited on it.
    await s.ready(CONN_B);
    expect(s.hub.to(CONN_B).map((m) => m.kind)).toEqual(["hello", "status"]);
  });

  describe("dropped 4005 while its open is already being checked", () => {
    async function floodWhileChecking(s: Setup) {
      const waiting = [s.open(CONN_A, "held")];
      await until(() => s.checking() === 1);
      for (let i = 0; i < 30; i++) waiting.push(s.msg(CONN_A, "hello", {}).then(() => undefined));
      waiting.push(
        s
          .msg(CONN_A, "turn.submit", { requestId: "r-flood", text: "不該執行" })
          .then(() => undefined),
      );
      waiting.push(s.msg(CONN_A, "conv.list", {}).then(() => undefined));
      expect(s.frames).toEqual([{ t: "drop", conn: CONN_A, code: DROP.flood }]);
      return waiting;
    }
    const nothingRan = (s: Setup) => {
      expect(s.hub.registry.get(CONN_A)).toBeUndefined();
      expect(s.hub.sent).toEqual([]);
      expect(s.d.current).toBeUndefined();
      expect(store.findTurnByRequest(s.db, "r-flood")).toBeUndefined();
      expect(s.frames).toHaveLength(1);
    };

    test("the check finishing afterwards does not register it again", async () => {
      const s = await setup();
      const waiting = await floodWhileChecking(s);
      s.release();
      await Promise.all(waiting);
      nothingRan(s);
    });

    test("the relay's close arriving first does not bring its queue back", async () => {
      const s = await setup();
      const waiting = await floodWhileChecking(s);
      await s.d.onFrame({ t: "close", conn: CONN_A });
      s.release();
      await Promise.all(waiting);
      nothingRan(s);
    });
  });

  test("a message right behind its open waits for the check, not refused", async () => {
    const s = await setup();
    const open = s.open(CONN_A);
    const hi = s.msg(CONN_A, "hello", {});
    await Promise.all([open, hi]);
    expect(s.hub.to(CONN_A).map((m) => m.kind)).toEqual(["hello", "status"]);
    expect(s.frames).toEqual([]);
  });

  test("a link that reset while an open was being checked: the open and what queued behind it do nothing", async () => {
    const s = await setup();
    const open = s.open(CONN_A, "held");
    const hi = s.msg(CONN_A, "hello", {});
    const sub = s.msg(CONN_A, "turn.submit", { requestId: "r-old", text: "舊的" });
    await until(() => s.hub.registry.size === 0 && s.frames.length === 0);
    s.d.reset();
    s.release();
    await Promise.all([open, hi, sub]);
    expect(s.hub.registry.get(CONN_A)).toBeUndefined();
    expect(s.d.current).toBeUndefined();
    expect(s.hub.sent).toEqual([]);
    expect(s.frames).toEqual([]);
    expect(store.findTurnByRequest(s.db, "r-old")).toBeUndefined();
  });

  test("close unregisters", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    await s.d.onFrame({ t: "close", conn: CONN_A });
    expect(s.hub.registry.get(CONN_A)).toBeUndefined();
  });
});

describe("Dispatch: turns", () => {
  test("a new conversation: ack, started, the user item, the reply, the end, status for everyone", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    s.h.fake.reply(text("你好，我是 tars"));
    const id = await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "嗨" });
    expect(reply(s, CONN_A, id)?.kind).toBe("ack");
    await until(() => ended(s, CONN_A));
    await until(() => s.d.current === undefined);
    await s.d.running;
    const kinds = s.hub.to(CONN_A).map((m) => m.kind);
    expect(kinds.slice(kinds.indexOf("ack"))).toEqual([
      "ack",
      "turn",
      "item",
      "turn.phase",
      "turn.phase",
      "delta",
      "item",
      "item",
      "turn",
      "conv.context",
      "status",
    ]);
    // Waiting on the model, then its first token; nothing to the device that has not opened it.
    expect(s.hub.to(CONN_A, "turn.phase").map((m) => (m.p as { phase: string }).phase)).toEqual([
      "thinking",
      "replying",
    ]);
    expect(s.hub.to(CONN_B, "turn.phase")).toEqual([]);
    expect(s.hub.to(CONN_A, "conv.context")[0]?.p).toMatchObject({
      contextLimit: 200_000,
      warnRatio: 0.6,
      compactRatio: 0.75,
    });
    const items = s.hub
      .to(CONN_A, "item")
      .map((m) => (m.p as { item: { kind: string } }).item.kind);
    // A reply's rows in its Pi entry's order: the text, then its request's usage (contract 3).
    expect(items).toEqual(["user", "assistant", "usage"]);
    expect(s.hub.to(CONN_B, "item")).toEqual([]);
    expect(s.hub.to(CONN_B, "turn").map((m) => (m.p as { state: string }).state)).toEqual([
      "started",
      "completed",
    ]);
    expect(s.hub.to(CONN_B, "status").length).toBeGreaterThanOrEqual(2);
    expect(s.reconciled).toEqual(["anthropic"]);
    const turnId = (s.hub.to(CONN_A, "turn")[0]!.p as { turn: string }).turn;
    expect(store.findTurnByRequest(s.db, "r-1")?.id).toBe(turnId);
    allValid(s);
  });

  test("a resend of a finished request is acked with its turn and not run again; other text is refused", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    s.h.fake.reply(text("一"));
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "嗨" });
    await until(() => ended(s, CONN_A));
    await s.d.running;
    const turnId = store.findTurnByRequest(s.db, "r-1")?.id;
    const again = await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "嗨" });
    expect(reply(s, CONN_A, again)).toMatchObject({ kind: "ack", p: { turn: turnId } });
    const other = await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "別的" });
    expect(reason(reply(s, CONN_A, other))).toBe("bad_message");
    expect(s.h.fake.messages()).toHaveLength(1);
  });

  test("the resend's ack names the conversation too, for a page that missed the turn's start", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    s.h.fake.reply(text("一"));
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "嗨" });
    await until(() => ended(s, CONN_A));
    await s.d.running;
    const turn = store.findTurnByRequest(s.db, "r-1");
    await s.ready(CONN_B);
    const again = await s.msg(CONN_B, "turn.submit", { requestId: "r-1", text: "嗨" });
    expect(reply(s, CONN_B, again)).toMatchObject({
      kind: "ack",
      conv: turn?.convId,
      p: { turn: turn?.id },
    });
    allValid(s);
  });

  describe("a failure before the turn exists", () => {
    async function failsThenRuns(s: Setup, fix: () => void) {
      await s.msg(CONN_A, "turn.submit", { requestId: "r-x", text: "嗨" });
      await s.d.running;
      expect(s.hub.to(CONN_A, "turn").map((m) => m.p)).toEqual([
        { requestId: "r-x", state: "failed" },
      ]);
      expect(s.d.current).toBeUndefined();
      fix();
      // The page's resend of the same request is taken as new, not answered from memory.
      s.h.fake.reply(text("好"));
      const again = await s.msg(CONN_A, "turn.submit", { requestId: "r-x", text: "嗨" });
      expect(reply(s, CONN_A, again)).toMatchObject({ kind: "ack", p: {} });
      await s.d.running;
      expect(store.findTurnByRequest(s.db, "r-x")).toBeDefined();
      allValid(s);
    }

    test("the notification it waits for throws", async () => {
      const s = await setup();
      await s.ready(CONN_A);
      const idle = s.hub.notifier.idle.bind(s.hub.notifier);
      let fail = true;
      s.hub.notifier.idle = async () => {
        if (fail) throw new Error("notify");
        return idle();
      };
      await failsThenRuns(s, () => (fail = false));
    });

    test("config.toml cannot be read", async () => {
      const s = await setup();
      await s.ready(CONN_A);
      const file = s.h.paths.configFile;
      const good = readFileSync(file, "utf8");
      writeFileSync(file, "[providers\n");
      await failsThenRuns(s, () => writeFileSync(file, good));
    });
  });

  describe("a failure after the turn exists", () => {
    test("between the commit and turn_start: the failure names the turn and its conversation", async () => {
      const s = await setup();
      await s.ready(CONN_A);
      const run = s.h.engine.runTurn.bind(s.h.engine);
      s.h.engine.runTurn = (input, frontend, signal) =>
        run(
          input,
          {
            ...frontend,
            emit: (e) => {
              if (e.type === "turn_start") throw new Error("after commit");
              frontend.emit(e);
            },
          } as typeof frontend,
          signal,
        );
      await s.msg(CONN_A, "turn.submit", { requestId: "r-y", text: "嗨" });
      await s.d.running;
      const row = store.findTurnByRequest(s.db, "r-y");
      expect(row).toBeDefined();
      const sent = s.hub.to(CONN_A, "turn");
      expect(sent.map((m) => m.p)).toEqual([{ turn: row?.id, requestId: "r-y", state: "failed" }]);
      expect(sent[0]?.conv).toBe(row?.convId);
      expect(s.d.current).toBeUndefined();
      // The request stays known: its resend is acked with the same turn, not run again.
      const again = await s.msg(CONN_A, "turn.submit", { requestId: "r-y", text: "嗨" });
      expect(reply(s, CONN_A, again)).toMatchObject({ kind: "ack", p: { turn: row?.id } });
    });

    test("the database lookup in the catch throws too: still forgotten, still failed", async () => {
      const s = await setup();
      await s.ready(CONN_A);
      s.hub.notifier.idle = async () => {
        throw new Error("notify");
      };
      const find = store.findTurnByRequest;
      // The resend check before the run still works; the database is gone by the catch.
      let calls = 0;
      const spied = spyOn(store, "findTurnByRequest").mockImplementation((db, id) => {
        if (++calls === 1) return find(db, id);
        throw new Error("db gone");
      });
      try {
        await s.msg(CONN_A, "turn.submit", { requestId: "r-z", text: "嗨" });
        await s.d.running;
      } finally {
        spied.mockRestore();
      }
      expect(calls).toBe(2);
      expect(s.hub.to(CONN_A, "turn").map((m) => m.p)).toEqual([
        { requestId: "r-z", state: "failed" },
      ]);
      expect(s.d.current).toBeUndefined();
    });
  });

  test("continuing a conversation uses its own model; an unknown conversation is not_found", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    s.h.fake.reply(text("一"), text("二"));
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "嗨" });
    await until(() => ended(s, CONN_A));
    await s.d.running;
    const conv = store.findTurnByRequest(s.db, "r-1")!.convId;
    await s.msg(CONN_A, "turn.submit", { requestId: "r-2", text: "再一次" }, { conv });
    await until(() => s.d.current === undefined && s.h.fake.messages().length === 2);
    expect(store.findTurnByRequest(s.db, "r-2")?.convId).toBe(conv);
    const lost = await s.msg(
      CONN_A,
      "turn.submit",
      { requestId: "r-3", text: "x" },
      { conv: "no-such-conv" },
    );
    expect(reason(reply(s, CONN_A, lost))).toBe("not_found");
  });

  test("no usable default model: rejected, with the reason", async () => {
    const s = await setup();
    writeFileSync(s.h.paths.modelsFile, JSON.stringify({ version: 1, models: [] }));
    await s.ready(CONN_A);
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "嗨" });
    await until(() => s.d.current === undefined);
    await s.d.running;
    expect(s.hub.to(CONN_A, "turn")[0]?.p).toMatchObject({
      requestId: "r-1",
      state: "rejected",
      reason: "unknown_model",
    });
    expect(s.d.pending.size).toBe(0);
  });

  test("an expired login cannot submit", async () => {
    const s = await setup();
    await s.open(CONN_A, "short");
    await s.msg(CONN_A, "hello", {});
    (s.hub.timers as ManualTimers).advance(1000);
    expect(s.hub.registry.get(CONN_A)).toBeUndefined();
    // Gone from the registry: the next message is not_allowed, and nothing runs.
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "嗨" });
    expect(s.frames.at(-1)).toEqual({ t: "drop", conn: CONN_A, code: DROP.auth });
    expect(s.d.current).toBeUndefined();
  });
});

interface Pending {
  readonly approvalId: string;
  readonly hash: string;
  readonly expiresAt: number;
}

async function waiting() {
  const s = await setup();
  installSample(
    s.h.paths.scripts,
    "push",
    sampleScript({
      name: "push",
      tarsLines: [
        'name = "push"',
        'summary = "推播"',
        'domains = ["api.example.com"]',
        'effects = "external-write"',
        'args = "--city <名稱>"',
        'outputs = "一行"',
        'exit = { 0 = "成功" }',
      ],
    }),
    VERSION,
  );
  await s.ready(CONN_A);
  await s.ready(CONN_B);
  s.h.fake.reply(
    tarsCall("tu1", ["script", "run", "push", "--", "--city", "Taipei"]),
    text("送出了"),
  );
  await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "推播" });
  await until(() => s.hub.to(CONN_B, "approval.request").length === 1);
  const req = s.hub.to(CONN_B, "approval.request")[0]!.p as { approval: Pending };
  return { s, approval: req.approval };
}

const decideMsg = (s: Setup, conn: string, a: Pending, decision: "approved" | "denied") =>
  s.msg(conn, "approval.decide", { approvalId: a.approvalId, decision, hash: a.hash });

describe("Dispatch: approvals while a turn runs", () => {
  test("another device approves; the decision is recorded via remote and everyone hears it", async () => {
    const { s, approval } = await waiting();
    const busy = await s.msg(CONN_B, "turn.submit", { requestId: "r-2", text: "另一件" });
    expect(reason(reply(s, CONN_B, busy))).toBe("busy");
    const d = await decideMsg(s, CONN_B, approval, "approved");
    expect(reply(s, CONN_B, d)?.kind).toBe("ack");
    await until(() => ended(s, CONN_A));
    await s.d.running;
    // The first device, late: told what was decided, and that another device did.
    const late = await decideMsg(s, CONN_A, approval, "denied");
    expect(reply(s, CONN_A, late)?.p).toEqual({
      reason: "already_decided",
      state: "approved",
      source: "other_device",
    });
    const { decided_at: at } = s.db.query("SELECT decided_at FROM approvals").get() as {
      decided_at: number;
    };
    for (const [conn, source] of [
      [CONN_A, "other_device"],
      [CONN_B, "this"],
    ] as const)
      expect(s.hub.to(conn, "approval.resolved")[0]?.p).toEqual({
        approvalId: approval.approvalId,
        state: "approved",
        via: "remote",
        at,
        source,
      });
    expect(s.db.query("SELECT state, decided_via, decided_conn FROM approvals").all()).toEqual([
      { state: "approved", decided_via: "remote", decided_conn: CONN_B },
    ]);
    expect(s.h.runs).toHaveLength(1);
    allValid(s);
  });

  test("a second decision right after the first committed is answered, not left waiting on Pi", async () => {
    const { s, approval } = await waiting();
    const first = await decideMsg(s, CONN_B, approval, "approved");
    expect(reply(s, CONN_B, first)?.kind).toBe("ack");
    // No pause: Pi is still committing what the first one woke.
    const late = await decideMsg(s, CONN_A, approval, "denied");
    expect(s.log.lines.filter((l) => l.event === "warning")).toEqual([]);
    expect(reply(s, CONN_A, late)?.p).toEqual({
      reason: "already_decided",
      state: "approved",
      source: "other_device",
    });
    await until(() => ended(s, CONN_A));
    await s.d.running;
  });

  test("a device that says hello while it waits gets the pending request", async () => {
    const { s } = await waiting();
    const late = "44444444-4444-4444-8444-444444444444";
    await s.ready(late);
    expect(s.hub.to(late).map((m) => m.kind)).toEqual(["hello", "status", "approval.request"]);
    expect(
      s.hub.to(late, "status")[0]!.p as { pendingApprovals: number; turnRunning: boolean },
    ).toMatchObject({ pendingApprovals: 1, turnRunning: true });
    s.d.current?.controller.abort();
    await until(() => s.d.current === undefined);
    await s.d.running;
  });

  test("turn.abort for the running conversation cancels the approval and ends the turn", async () => {
    const { s, approval } = await waiting();
    const conv = s.d.current!.frontend.convId!;
    const id = await s.msg(CONN_B, "turn.abort", {}, { conv });
    expect(reply(s, CONN_B, id)?.kind).toBe("ack");
    await until(() => s.d.current === undefined);
    await s.d.running;
    expect(s.hub.to(CONN_A, "approval.resolved")[0]?.p).toMatchObject({
      approvalId: approval.approvalId,
      state: "cancelled",
      via: "abort",
    });
    expect(s.hub.to(CONN_A, "turn").at(-1)?.p).toMatchObject({ state: "aborted" });
  });

  test("a decision for an approval that does not exist is not_found", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    const d = await s.msg(CONN_A, "approval.decide", {
      approvalId: "x",
      decision: "approved",
      hash: "a".repeat(64),
    });
    expect(reply(s, CONN_A, d)?.p).toEqual({ reason: "not_found" });
  });

  test("a wrong hash is hash_mismatch, and the card still takes the right one", async () => {
    const { s, approval } = await waiting();
    const bad = await decideMsg(s, CONN_A, { ...approval, hash: "b".repeat(64) }, "approved");
    expect(reply(s, CONN_A, bad)?.p).toEqual({ reason: "hash_mismatch" });
    const good = await decideMsg(s, CONN_A, approval, "denied");
    expect(reply(s, CONN_A, good)?.kind).toBe("ack");
    await until(() => ended(s, CONN_A));
    await s.d.running;
    expect(s.h.runs).toEqual([]);
  });

  describe("T5 already_decided with its state, wherever the decision finds the card", () => {
    test("T5 after the turn ended: the state the card was left in", async () => {
      const { s, approval } = await waiting();
      const first = await decideMsg(s, CONN_B, approval, "denied");
      expect(reply(s, CONN_B, first)?.kind).toBe("ack");
      await until(() => ended(s, CONN_A));
      await s.d.running;
      expect(s.d.current).toBeUndefined();
      const again = await decideMsg(s, CONN_A, approval, "approved");
      expect(reply(s, CONN_A, again)?.p).toEqual({
        reason: "already_decided",
        state: "denied",
        source: "other_device",
      });
      expect(s.h.runs).toEqual([]);
      allValid(s);
    });

    test("T5 after a restart: expired by it, on a serve that never ran the turn", async () => {
      const { s, approval } = await waiting();
      const report = await s.h.restart();
      expect(report.approvals).toBe(1);
      const after = await setup({}, { h: s.h });
      await after.ready(CONN_A);
      const d = await decideMsg(after, CONN_A, approval, "approved");
      expect(reply(after, CONN_A, d)?.p).toEqual({ reason: "already_decided", state: "expired" });
      expect(s.db.query("SELECT state, decided_via FROM approvals").all()).toEqual([
        { state: "expired", decided_via: "restart" },
      ]);
      expect(s.h.runs).toEqual([]);
      allValid(after);
    });

    test("T5 with no frontend of this serve: a card the terminal's frontend showed and answered", async () => {
      const s = await setup();
      installSample(
        s.h.paths.scripts,
        "push",
        sampleScript({
          name: "push",
          tarsLines: [
            'name = "push"',
            'summary = "推播"',
            'domains = ["api.example.com"]',
            'effects = "external-write"',
            'args = "--city <名稱>"',
            'outputs = "一行"',
            'exit = { 0 = "成功" }',
          ],
        }),
        VERSION,
      );
      await s.ready(CONN_A);
      s.h.frontend.answer = async () => "denied";
      s.h.fake.reply(
        tarsCall("tu1", ["script", "run", "push", "--", "--city", "Taipei"]),
        text("好"),
      );
      const out = await s.h.turn("推播");
      expect(out.kind).toBe("ended");
      expect(s.d.current).toBeUndefined();
      const card = s.h.frontend.approvals[0]!;
      const d = await decideMsg(s, CONN_A, { ...card, approvalId: card.id }, "approved");
      expect(reply(s, CONN_A, d)?.p).toEqual({
        reason: "already_decided",
        state: "denied",
        source: "other_device",
      });
      expect(s.h.runs).toEqual([]);
    });
  });

  test("T6 the first decision arrives after the card ran out: already_decided expired, no ack, no source", async () => {
    const { s, approval } = await waiting();
    // Past expires_at by the engine's clock, before the gate's own wake-up has run.
    s.h.clock.set(approval.expiresAt + 1);
    const d = await decideMsg(s, CONN_B, approval, "approved");
    expect(reply(s, CONN_B, d)?.kind).toBe("nack");
    expect(reply(s, CONN_B, d)?.p).toEqual({ reason: "already_decided", state: "expired" });
    expect(s.hub.to(CONN_B, "ack").filter((m) => m.re === d)).toEqual([]);
    expect(s.db.query("SELECT state, decided_via FROM approvals").all()).toEqual([
      { state: "expired", decided_via: "timeout" },
    ]);
    await s.h.timers.advance(approval.expiresAt - s.h.clock.now().getTime() + 600_000);
    await until(() => ended(s, CONN_A));
    await s.d.running;
    expect(s.h.runs).toEqual([]);
    allValid(s);
  });
});

describe("Dispatch: contract 7 sources and a page's reconciliation", () => {
  const CONN_C = "33333333-3333-4333-8333-333333333333";

  test.each(["approved", "denied"] as const)(
    "T4 two connections send opposite decisions, %s first: the first acks, the second hears the first from another device",
    async (first) => {
      const { s, approval } = await waiting();
      const second = first === "approved" ? "denied" : "approved";
      const a = await decideMsg(s, CONN_B, approval, first);
      const b = await decideMsg(s, CONN_A, approval, second);
      expect(reply(s, CONN_B, a)?.kind).toBe("ack");
      expect(reply(s, CONN_A, b)).toMatchObject({
        kind: "nack",
        p: { reason: "already_decided", state: first, source: "other_device" },
      });
      await until(() => ended(s, CONN_A));
      await s.d.running;
      // The tool ran by the first decision only: once approved, never denied.
      expect(s.h.runs).toHaveLength(first === "approved" ? 1 : 0);
      expect(s.db.query("SELECT state, decided_conn FROM approvals").all()).toEqual([
        { state: first, decided_conn: CONN_B },
      ]);
      allValid(s);
    },
  );

  test("T7 source: the same connection again is this; after a reconnect other_device; not_found stays not_found", async () => {
    const { s, approval } = await waiting();
    const first = await decideMsg(s, CONN_B, approval, "approved");
    expect(reply(s, CONN_B, first)?.kind).toBe("ack");
    const again = await decideMsg(s, CONN_B, approval, "approved");
    expect(reply(s, CONN_B, again)?.p).toEqual({
      reason: "already_decided",
      state: "approved",
      source: "this",
    });
    // The same browser reconnected: a new connection id, which the local end cannot tie back.
    await s.ready(CONN_C);
    const back = await decideMsg(s, CONN_C, approval, "approved");
    expect(reply(s, CONN_C, back)?.p).toMatchObject({ source: "other_device" });
    const unknown = await decideMsg(
      s,
      CONN_C,
      { ...approval, approvalId: "01a1fd71-be41-71e7-809a-4bb1e56800ff" },
      "approved",
    );
    expect(reply(s, CONN_C, unknown)?.p).toEqual({ reason: "not_found" });
    await until(() => ended(s, CONN_A));
    await s.d.running;
    expect(s.h.runs).toHaveLength(1);
  });

  test("T7 source: decided at the terminal, a page's decision hears other_device", async () => {
    const s = await setup();
    installSample(
      s.h.paths.scripts,
      "push",
      sampleScript({
        name: "push",
        tarsLines: [
          'name = "push"',
          'summary = "推播"',
          'domains = ["api.example.com"]',
          'effects = "external-write"',
          'args = "--city <名稱>"',
          'outputs = "一行"',
          'exit = { 0 = "成功" }',
        ],
      }),
      VERSION,
    );
    await s.ready(CONN_A);
    s.h.frontend.answer = async () => "denied";
    s.h.fake.reply(
      tarsCall("tu1", ["script", "run", "push", "--", "--city", "Taipei"]),
      text("好"),
    );
    await s.h.turn("推播");
    const card = s.h.frontend.approvals[0]!;
    expect(s.db.query("SELECT decided_via FROM approvals").get()).toEqual({ decided_via: "tty" });
    const d = await decideMsg(s, CONN_A, { ...card, approvalId: card.id }, "approved");
    expect(reply(s, CONN_A, d)?.p).toEqual({
      reason: "already_decided",
      state: "denied",
      source: "other_device",
    });
  });

  test("hello's pending: a card settled while the page was away gets its result; an unknown id nothing", async () => {
    const { s, approval } = await waiting();
    const d = await decideMsg(s, CONN_B, approval, "denied");
    expect(reply(s, CONN_B, d)?.kind).toBe("ack");
    await until(() => ended(s, CONN_A));
    await s.d.running;
    await s.open(CONN_C);
    const unknown = "01a1fd71-be41-71e7-809a-4bb1e56800ff";
    await s.msg(CONN_C, "hello", { pending: [approval.approvalId, unknown] });
    const at = (s.db.query("SELECT decided_at FROM approvals").get() as { decided_at: number })
      .decided_at;
    expect(s.hub.to(CONN_C).map((m) => m.kind)).toEqual(["hello", "status", "approval.resolved"]);
    expect(s.hub.to(CONN_C, "approval.resolved")[0]?.p).toEqual({
      approvalId: approval.approvalId,
      state: "denied",
      via: "remote",
      at,
      source: "other_device",
    });
    allValid(s);
  });
});

describe("Dispatch: snapshots", () => {
  const withItems = (n: number, size: number) =>
    withReplies(Array.from({ length: n }, (_, i) => `${i}:${"字".repeat(size)}`));

  async function withReplies(replies: string[]) {
    const s = await setup();
    const n = replies.length;
    s.h.fake.reply(...replies.map((r) => text(r)));
    let conv: string | undefined;
    for (let i = 0; i < n; i++) {
      const out = await s.h.engine.runTurn(
        {
          provider: "anthropic",
          model: "model-a",
          effort: "medium",
          text: `q${i}`,
          ...(conv === undefined ? {} : { convId: conv }),
        },
        s.h.frontend,
        new AbortController().signal,
      );
      if (out.kind !== "ended") throw new Error(`turn did not end: ${JSON.stringify(out)}`);
      conv = out.convId;
    }
    await s.ready(CONN_A);
    return { s, conv: conv as string };
  }

  test("the newest items, oldest first, with more when older ones exist", async () => {
    const { s, conv } = await withItems(30, 10);
    const id = await s.msg(CONN_A, "conv.open", {}, { conv });
    const snap = reply(s, CONN_A, id)!;
    expect(snap.kind).toBe("conv.snapshot");
    const p = snap.p as { items: { seq: number }[]; more: boolean; epoch: string };
    expect(p.items).toHaveLength(50);
    expect(p.more).toBe(true);
    const seqs = p.items.map((i) => i.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(s.hub.registry.get(CONN_A)!.subscribed).toBe(conv);
    const older = await s.msg(CONN_A, "conv.open", { before: seqs[0] }, { conv });
    const q = reply(s, CONN_A, older)!.p as { items: { seq: number }[] };
    expect(Math.max(...q.items.map((i) => i.seq))).toBeLessThan(seqs[0]!);
    allValid(s);
  });

  test("the byte budget keeps the snapshot under SNAPSHOT_BYTES", async () => {
    // Eight replies of 30 KB: over SNAPSHOT_BYTES, within the model's window (the engine measures it).
    const { s, conv } = await withItems(8, 10_000);
    const id = await s.msg(CONN_A, "conv.open", {}, { conv });
    const snap = reply(s, CONN_A, id)!;
    expect(
      Buffer.byteLength(JSON.stringify((snap.p as { items: unknown[] }).items)),
    ).toBeLessThanOrEqual(SNAPSHOT_BYTES);
    expect((snap.p as { more: boolean }).more).toBe(true);
  });

  test("a newest item that JSON escapes to over the budget still comes, so paging can go on", async () => {
    const { s, conv } = await withReplies(["早的", "\u0001".repeat(60_000)]);
    const id = await s.msg(CONN_A, "conv.open", {}, { conv });
    const snap = reply(s, CONN_A, id)!;
    const p = snap.p as {
      items: { seq: number; kind: string; truncated?: boolean }[];
      more: boolean;
    };
    // The reply's usage row comes after it (contract 3: a Pi entry's rows by sub).
    expect(p.items.slice(-2)).toMatchObject([
      { kind: "assistant", truncated: true },
      { kind: "usage" },
    ]);
    expect(wireBytesOf(p.items)).toBeLessThanOrEqual(SNAPSHOT_BYTES);
    const older = await s.msg(CONN_A, "conv.open", { before: p.items[0]!.seq }, { conv });
    expect(reply(s, CONN_A, older)?.kind).toBe("conv.snapshot");
    allValid(s);
  });

  test("status lists the skills for the / menu, local-only marked, and the certificate's expiry", async () => {
    const s = await setup();
    skillIn(s, "demo", "長".repeat(400));
    skillIn(s, "memory", "記憶");
    await s.open(CONN_A, "good");
    await s.msg(CONN_A, "hello", {});
    const st = await s.msg(CONN_A, "status.get", {});
    const p = reply(s, CONN_A, st)!.p as {
      skills: { name: string; description: string; localOnly: boolean }[];
      certExpiresAt: number;
    };
    expect(p.skills.map((k) => [k.name, k.localOnly])).toEqual([
      ["demo", false],
      ["memory", true],
    ]);
    // Cut to what the protocol takes, and said to be cut.
    expect(p.skills[0]!.description).toHaveLength(SKILL_TEXT);
    expect(p.skills[0]!.description.endsWith("…")).toBe(true);
    expect(p.certExpiresAt).toBe(CERT_EXPIRES);
    allValid(s);
  });

  test("status reads the skills at most once a minute: one added shows on the next read", async () => {
    const s = await setup();
    skillIn(s, "demo", "示範");
    await s.open(CONN_A, "good");
    await s.msg(CONN_A, "hello", {});
    const names = async () =>
      (
        (
          reply(s, CONN_A, await s.msg(CONN_A, "status.get", {}))?.p as
            | { skills: { name: string }[] }
            | undefined
        )?.skills ?? []
      ).map((k) => k.name);
    expect(await names()).toEqual(["demo"]);
    skillIn(s, "memory", "記憶");
    (s.hub.timers as ManualTimers).advance(59_000);
    expect(await names()).toEqual(["demo"]);
    (s.hub.timers as ManualTimers).advance(1_000);
    expect(await names()).toEqual(["demo", "memory"]);
  });

  test("an unknown conversation is not_found; conv.list lists them", async () => {
    const { s, conv } = await withItems(1, 1);
    const id = await s.msg(CONN_A, "conv.open", {}, { conv: "nope" });
    expect(reason(reply(s, CONN_A, id))).toBe("not_found");
    const list = await s.msg(CONN_A, "conv.list", {});
    expect(
      (reply(s, CONN_A, list)!.p as { convs: { id: string }[] }).convs.map((c) => c.id),
    ).toEqual([conv]);
    const st = await s.msg(CONN_A, "status.get", {});
    expect(reply(s, CONN_A, st)?.kind).toBe("status");
    allValid(s);
  });
});

describe("another model: models.get, a new conversation on it, a fork", () => {
  const SMALL = "small-model";
  const models = {
    extraModels: [
      // A window so small that one turn of text is too long to carry.
      { ...MODEL_ENTRY, id: SMALL, label: "Small", default: false, contextWindow: 200 },
      { ...MODEL_ENTRY, provider: "gemini" as const, id: "g", label: "G", default: false },
    ],
  };
  // The same model under another id, with a window a turn fits in.
  const wide = { extraModels: [{ ...MODEL_ENTRY, id: SMALL, label: "Small", default: false }] };
  const B = { provider: "anthropic", id: SMALL };
  const turnOf = (s: Setup, conn: string, requestId: string) =>
    s.hub
      .to(conn, "turn")
      .map((m) => m.p as { requestId?: string; state: string; reason?: string })
      .find((p) => p.requestId === requestId && p.state !== "started");

  /** The Pi entry of the conversation's assistant row with this text. */
  const entryOf = (s: Setup, conv: string, text: string) =>
    (
      s.db
        .query(
          "SELECT pi_entry AS e FROM items WHERE conv_id = ? AND kind = 'assistant' AND json_extract(body, '$.text') = ?",
        )
        .get(conv, text) as { e: number }
    ).e;

  async function firstConversation(s: Setup): Promise<string> {
    s.h.fake.reply(text("一"));
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "嗨".repeat(200) });
    await until(() => ended(s, CONN_A));
    await s.d.running;
    return store.findTurnByRequest(s.db, "r-1")?.convId as string;
  }

  test("models.get: every active model, the default marked, the unusable with their reason", async () => {
    const s = await setup(models);
    await s.ready(CONN_A);
    const id = await s.msg(CONN_A, "models.get", {});
    const r = reply(s, CONN_A, id);
    expect(r?.kind).toBe("models.result");
    type Listed = { id: string; isDefault: boolean; window?: number; unusable?: string };
    const listed = (r?.p as { models?: Listed[] } | undefined)?.models ?? [];
    expect(listed.map((m) => [m.id, m.isDefault, m.unusable])).toEqual([
      [MODEL_ENTRY.id, true, undefined],
      [SMALL, false, undefined],
      ["g", false, "provider_disabled"],
    ]);
    expect(listed[1]?.window).toBe(200);
    expect(listed[2]?.window).toBeUndefined();
    allValid(s);
  });

  test("model alone: a new conversation on that model", async () => {
    const s = await setup(wide);
    await s.ready(CONN_A);
    s.h.fake.reply(text("好"));
    await s.msg(CONN_A, "turn.submit", { requestId: "r-b", text: "嗨", model: B });
    await until(() => ended(s, CONN_A));
    await s.d.running;
    const conv = store.getConversation(
      s.db,
      store.findTurnByRequest(s.db, "r-b")?.convId as string,
    );
    expect([conv.provider, conv.model, conv.fork]).toEqual(["anthropic", SMALL, undefined]);
  });

  test("fork: a new conversation from the last complete reply, keeps the level, and is resent as itself", async () => {
    const s = await setup(wide);
    await s.ready(CONN_A);
    const parent = await firstConversation(s);
    s.h.fake.reply(text("分叉了"));
    const p = { requestId: "r-2", text: "繼續", model: B, fork: { conv: parent } };
    await s.msg(CONN_A, "turn.submit", p);
    await until(() => turnOf(s, CONN_A, "r-2") !== undefined);
    await s.d.running;
    const made = store.getConversation(
      s.db,
      store.findTurnByRequest(s.db, "r-2")?.convId as string,
    );
    const reply1 = entryOf(s, parent, "一");
    expect([made.model, made.fork, made.effort]).toEqual([
      SMALL,
      { of: parent, entry: reply1 },
      store.getConversation(s.db, parent).effort,
    ]);
    // The copied rows are history, not news: only the new message and its reply go out.
    const kinds = s.hub
      .to(CONN_A, "item")
      .filter((m) => m.conv === made.id)
      .map((m) => (m.p as { item: { kind: string } }).item.kind);
    expect(kinds).toEqual(["user", "assistant", "usage"]);
    const again = await s.msg(CONN_A, "turn.submit", p);
    expect(reply(s, CONN_A, again)?.kind).toBe("ack");
    const elsewhere = await s.msg(CONN_A, "turn.submit", {
      ...p,
      model: { provider: "anthropic", id: MODEL_ENTRY.id },
    });
    expect(reason(reply(s, CONN_A, elsewhere))).toBe("bad_message");
    const otherFork = await s.msg(CONN_A, "turn.submit", { ...p, fork: { conv: made.id } });
    expect(reason(reply(s, CONN_A, otherFork))).toBe("bad_message");
    expect(s.h.fake.messages()).toHaveLength(2);
    allValid(s);
  });

  test("T27 the last turn failed: the fork starts at the earlier complete reply, through the whole turn", async () => {
    const s = await setup(wide);
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    const parent = await firstConversation(s);
    s.h.fake.reply({ kind: "http_error", status: 400, type: "invalid_request_error" });
    await s.msg(
      CONN_A,
      "turn.submit",
      { requestId: "r-bad", text: "失敗的那句" },
      { conv: parent },
    );
    await until(() => turnOf(s, CONN_A, "r-bad") !== undefined);
    await s.d.running;
    expect(turnOf(s, CONN_A, "r-bad")?.state).toBe("failed");
    s.h.fake.reply(text("換了模型"));
    const id = await s.msg(CONN_A, "turn.submit", {
      requestId: "r-fork",
      text: "換模型後",
      model: B,
      fork: { conv: parent },
    });
    expect(reply(s, CONN_A, id)?.kind).toBe("ack");
    await until(() => turnOf(s, CONN_A, "r-fork") !== undefined);
    await s.d.running;
    expect(turnOf(s, CONN_A, "r-fork")?.state).toBe("completed");
    const made = store.getConversation(
      s.db,
      store.findTurnByRequest(s.db, "r-fork")?.convId as string,
    );
    expect(made.fork).toEqual({ of: parent, entry: entryOf(s, parent, "一") });
    // The request carries the first exchange and the new message, not the failed turn's.
    const sent = JSON.stringify(s.h.fake.messages().at(-1)?.body);
    expect(s.h.fake.messages().at(-1)?.body.model).toBe(SMALL);
    expect(sent).toContain("換模型後");
    expect(sent).toContain("一");
    expect(sent).not.toContain("失敗的那句");
    // Every page hears the turn; the list says where it was forked from.
    expect(
      s.hub
        .to(CONN_B, "turn")
        .filter((m) => m.conv === made.id)
        .map((m) => (m.p as { state: string }).state),
    ).toEqual(["started", "completed"]);
    const list = await s.msg(CONN_B, "conv.list", {});
    const convs = (
      reply(s, CONN_B, list)!.p as { convs: { id: string; forkOf?: string; forkEntry?: number }[] }
    ).convs;
    expect(convs.find((c) => c.id === made.id)).toMatchObject({
      forkOf: parent,
      forkEntry: made.fork?.entry,
    });
    // Its snapshot: the copied history up to the fork point, then its own turn.
    const open = await s.msg(CONN_B, "conv.open", {}, { conv: made.id });
    const items = (
      reply(s, CONN_B, open)!.p as { items: { kind: string; text?: string; entry?: number }[] }
    ).items;
    expect(items.filter((i) => i.kind === "user").map((i) => i.text)).toEqual([
      "嗨".repeat(200),
      "換模型後",
    ]);
    expect(items.find((i) => i.kind === "assistant")).toMatchObject({
      text: "一",
      entry: made.fork?.entry,
    });
    allValid(s);
  });

  test("fork_point_invalid: a conversation with no complete reply to fork from, told as a turn's rejection", async () => {
    const s = await setup(wide);
    await s.ready(CONN_A);
    s.h.fake.reply({ kind: "http_error", status: 400, type: "invalid_request_error" });
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "嗨" });
    await until(() => turnOf(s, CONN_A, "r-1") !== undefined);
    await s.d.running;
    const parent = store.findTurnByRequest(s.db, "r-1")?.convId as string;
    const before = store.listConversations(s.db).length;
    await s.msg(CONN_A, "turn.submit", {
      requestId: "r-2",
      text: "換",
      model: B,
      fork: { conv: parent },
    });
    await until(() => turnOf(s, CONN_A, "r-2") !== undefined);
    expect(turnOf(s, CONN_A, "r-2")).toMatchObject({
      state: "rejected",
      reason: "fork_point_invalid",
    });
    expect(store.listConversations(s.db)).toHaveLength(before);
    expect(s.h.fake.messages()).toHaveLength(1);
    allValid(s);
  });

  test("model or fork on an open conversation, a fork of one that does not exist, a provider no one has", async () => {
    const s = await setup(models);
    await s.ready(CONN_A);
    const parent = await firstConversation(s);
    const onConv = await s.msg(
      CONN_A,
      "turn.submit",
      { requestId: "r-4", text: "x", model: B },
      { conv: parent },
    );
    expect(reason(reply(s, CONN_A, onConv))).toBe("bad_message");
    const missing = await s.msg(CONN_A, "turn.submit", {
      requestId: "r-5",
      text: "x",
      model: B,
      fork: { conv: "nope" },
    });
    expect(reason(reply(s, CONN_A, missing))).toBe("not_found");
    await s.msg(CONN_A, "turn.submit", {
      requestId: "r-6",
      text: "x",
      model: { provider: "nope", id: "m" },
    });
    await until(() => turnOf(s, CONN_A, "r-6") !== undefined);
    expect(turnOf(s, CONN_A, "r-6")).toMatchObject({ state: "rejected", reason: "unknown_model" });
    expect(s.h.fake.messages()).toHaveLength(1);
  });
});

describe("effort: the levels models.get lists, a turn's level, a conversation's", () => {
  const PLAIN = "plain-model";
  // A model that takes no level, and the default one that takes low, medium and high.
  const models = {
    extraModels: [{ ...MODEL_ENTRY, id: PLAIN, label: "Plain", default: false, effortLevels: [] }],
  };
  const turnOf = (s: Setup, requestId: string) =>
    s.hub
      .to(CONN_A, "turn")
      .map((m) => m.p as { requestId?: string; state: string; reason?: string })
      .find((p) => p.requestId === requestId && p.state !== "started");
  const turnEffort = (s: Setup, requestId: string) =>
    (
      s.db
        .query("SELECT effort FROM turns WHERE id = ?")
        .get(store.findTurnByRequest(s.db, requestId)?.id ?? "") as { effort: string | null }
    ).effort;
  async function send(s: Setup, p: Record<string, unknown>, conv?: string) {
    s.h.fake.reply(text("好"));
    await s.msg(CONN_A, "turn.submit", p, conv === undefined ? {} : { conv });
    await until(() => turnOf(s, p.requestId as string) !== undefined);
    await s.d.running;
    return turnOf(s, p.requestId as string);
  }

  test("models.get: each model's levels, lowest first, and the level a new conversation gets", async () => {
    const s = await setup(models);
    await s.ready(CONN_A);
    const r = reply(s, CONN_A, await s.msg(CONN_A, "models.get", {}));
    type Listed = { id: string; effortLevels?: string[]; defaultEffort?: string };
    const listed = (r?.p as { models: Listed[] } | undefined)?.models ?? [];
    expect(listed.map((m) => [m.id, m.effortLevels, m.defaultEffort])).toEqual([
      [MODEL_ENTRY.id, ["low", "medium", "high"], "medium"],
      [PLAIN, [], undefined],
    ]);
    allValid(s);
  });

  test("on a conversation: the level is sent from that turn on and kept; one the model does not take is refused", async () => {
    const s = await setup(models);
    await s.ready(CONN_A);
    await send(s, { requestId: "r-1", text: "嗨" });
    const conv = store.findTurnByRequest(s.db, "r-1")?.convId as string;
    expect(store.getConversation(s.db, conv).effort).toBe("medium");

    expect(await send(s, { requestId: "r-2", text: "再想想", effort: "high" }, conv)).toMatchObject(
      {
        state: "completed",
      },
    );
    expect(turnEffort(s, "r-2")).toBe("high");
    expect(store.getConversation(s.db, conv).effort).toBe("high");
    // The next turn, sent without one, keeps it.
    await send(s, { requestId: "r-3", text: "繼續" }, conv);
    expect(turnEffort(s, "r-3")).toBe("high");

    const calls = s.h.fake.messages().length;
    for (const [requestId, effort] of [
      ["r-4", "max"],
      ["r-5", "ultra"],
    ] as const)
      expect(await send(s, { requestId, text: "x", effort }, conv)).toMatchObject({
        state: "rejected",
        reason: "effort_unsupported",
      });
    expect(s.h.fake.messages()).toHaveLength(calls);
    expect(store.getConversation(s.db, conv).effort).toBe("high");

    s.hub.sent.length = 0;
    const listed = reply(s, CONN_A, await s.msg(CONN_A, "conv.list", {}));
    expect(
      (listed?.p as { convs: { id: string; effort?: string }[] } | undefined)?.convs ?? [],
    ).toContainEqual(expect.objectContaining({ id: conv, effort: "high" }));
    allValid(s);
  });

  test("a new conversation: its level with its model; any level on a model that takes none is refused", async () => {
    const s = await setup(models);
    await s.ready(CONN_A);
    await send(s, { requestId: "r-1", text: "嗨", effort: "low" });
    const made = store.findTurnByRequest(s.db, "r-1")?.convId as string;
    expect(store.getConversation(s.db, made).effort).toBe("low");
    expect(turnEffort(s, "r-1")).toBe("low");
    expect(
      await send(s, {
        requestId: "r-2",
        text: "嗨",
        model: { provider: "anthropic", id: PLAIN },
        effort: "low",
      }),
    ).toMatchObject({ state: "rejected", reason: "effort_unsupported" });
  });
});

describe("Dispatch: the knowledge base (wiki.*)", () => {
  test("each request gets its result, only to the page that asked, and no model runs", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    const asked: [string, object][] = [
      ["wiki.status", {}],
      ["wiki.list", {}],
      ["wiki.page", { path: "people/nobody" }],
      ["wiki.search", { query: "西屯" }],
      ["wiki.source", { ref: "deadbeef/deadbeef" }],
    ];
    for (const [kind, p] of asked) {
      const id = await s.msg(CONN_A, kind, p);
      expect(reply(s, CONN_A, id)?.kind).toBe(`${kind}.result` as ServerMessage["kind"]);
    }
    expect(reply(s, CONN_A, await s.msg(CONN_A, "wiki.status", {}))?.p).toMatchObject({
      synced: false,
      total: 0,
    });
    expect(s.hub.to(CONN_B).filter((m) => m.kind.startsWith("wiki."))).toEqual([]);
    expect(s.h.fake.messages()).toEqual([]);
    allValid(s);
  });

  test("a login run out gets auth_expired, and nothing is read", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    // Only the check before reading fails: the hub itself sends to a connection it still holds.
    spyOn(s.hub.registry, "valid").mockReturnValueOnce(false);
    const id = await s.msg(CONN_A, "wiki.status", {});
    expect(reply(s, CONN_A, id)?.kind).toBe("nack");
    expect(reason(reply(s, CONN_A, id))).toBe("auth_expired");
    expect(s.hub.to(CONN_A, "wiki.status.result")).toEqual([]);
  });

  test("a wiki.db from a newer tars: a version nack that asks for the local end", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    const { openWikiDb } = await import("../../../src/features/wiki/db.ts");
    const db = await openWikiDb(s.h.paths);
    db.run("UPDATE meta SET value = '99' WHERE key = 'schema_version'");
    db.close();
    const id = await s.msg(CONN_A, "wiki.list", {});
    expect(reply(s, CONN_A, id)?.p).toEqual({ reason: "version", need: "local" });
  });

  test("a request outside the rules is bad_message, as an older local end answers any wiki.*", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    const id = await s.msg(CONN_A, "wiki.page", { path: "people/../../MEMORY" });
    expect(reason(reply(s, CONN_A, id))).toBe("bad_message");
  });
});

describe("conv.compact: the terminal's /compact from a page", () => {
  // keep_recent 1,000 tokens: a few long turns leave earlier ones to replace.
  const SHORT_KEEP = configWith({ compact_keep_recent_tokens: 1000 });
  const SUMMARY = SUMMARY_HEADINGS.map((h) => `## ${h}\n- (none)`).join("\n\n");

  async function longConv(s: Setup): Promise<string> {
    let convId: string | undefined;
    for (let i = 0; i < 4; i++) {
      s.h.fake.reply(text("a".repeat(3000)));
      const out = await s.h.engine.runTurn(
        {
          provider: "anthropic",
          model: MODEL_ENTRY.id,
          effort: "medium",
          text: `${"u".repeat(3000)} ${i}`,
          ...(convId === undefined ? {} : { convId }),
        },
        s.h.frontend,
        new AbortController().signal,
      );
      if (out.kind !== "ended") throw new Error("turn did not run");
      convId = out.convId;
    }
    return convId as string;
  }

  async function opened(): Promise<{ s: Setup; conv: string; items: () => number }> {
    const s = await setup({ config: SHORT_KEEP });
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    const conv = await longConv(s);
    await s.msg(CONN_B, "conv.open", {}, { conv });
    const items = () => store.readItems(s.db, conv).length;
    return { s, conv, items };
  }

  const states = (s: Setup, conn: string) =>
    s.hub.to(conn, "compact").map((m) => (m.p as { state: string }).state);
  const done = (s: Setup) => until(() => s.d.current === undefined).then(() => s.d.running);

  test("done: started, the compaction item with its figures, completed, then the context", async () => {
    const { s, conv, items } = await opened();
    const before = items();
    s.h.fake.reply(text(SUMMARY));
    const id = await s.msg(CONN_A, "conv.compact", { focus: "保留路徑" }, { conv });
    expect(reply(s, CONN_A, id)?.kind).toBe("ack");
    await done(s);
    expect(states(s, CONN_A)).toEqual(["started", "completed"]);
    // The other device has it open: it hears the same.
    expect(states(s, CONN_B)).toEqual(["started", "completed"]);
    const item = s.hub
      .to(CONN_B, "item")
      .map((m) => (m.p as { item: Record<string, unknown> }).item)
      .find((i) => i.kind === "compaction");
    expect(item?.trigger).toBe("manual");
    expect(item?.count).toBeGreaterThan(0);
    expect(item?.keptTokens).toBeGreaterThan(0);
    // The summary and its request's usage, both from the pi.compaction entry (contract 3).
    expect(
      store
        .readItems(s.db, conv)
        .slice(before)
        .map((i) => i.kind),
    ).toEqual(["compaction", "usage"]);
    expect(items()).toBe(before + 2);
    const prompt = JSON.stringify(s.h.fake.messages().at(-1)?.body);
    expect(prompt).toContain("Additional focus: 保留路徑");
    allValid(s);
    const context = s.hub.to(CONN_A, "conv.context").at(-1)?.p as {
      lastCompactedAt?: number;
      contextUsed: number;
      estimated?: boolean;
    };
    expect(context.lastCompactedAt).toBe(s.h.clock.now().getTime());
    // The measured total is zeroed: the kept turns and the summary, as an estimate, not 0.
    expect(store.getConversation(s.db, conv).lastTotalInputTokens).toBe(0);
    expect(context.contextUsed).toBe(
      (item?.keptTokens as number) + estimateTokens(utf8Bytes(SUMMARY)),
    );
    expect(context.estimated).toBe(true);
    // The owner asked for it: the notice says so, not that the context is near its limit.
    const notices = s.hub.to(CONN_B, "notice").map((m) => m.p);
    expect(notices).toContainEqual({ code: "compact_start", data: { trigger: "manual" } });
  });

  test("the next request measures the context again: no estimate after it", async () => {
    const { s, conv } = await opened();
    s.h.fake.reply(text(SUMMARY));
    await s.msg(CONN_A, "conv.compact", {}, { conv });
    await done(s);
    s.h.fake.reply(text("好"));
    await s.msg(
      CONN_A,
      "turn.submit",
      { requestId: "req-after-compact", text: "暗號是？" },
      { conv },
    );
    await done(s);
    const context = s.hub.to(CONN_A, "conv.context").at(-1)?.p as {
      contextUsed: number;
      estimated?: boolean;
    };
    expect(context.estimated).toBeUndefined();
    expect(context.contextUsed).toBe(store.getConversation(s.db, conv).lastTotalInputTokens);
    expect(context.contextUsed).toBeGreaterThan(0);
  });

  test("one at a time: a second compact and a turn while it runs are busy", async () => {
    const { s, conv } = await opened();
    s.h.fake.reply({ kind: "hang" });
    await s.msg(CONN_A, "conv.compact", {}, { conv });
    const again = await s.msg(CONN_B, "conv.compact", {}, { conv });
    expect(reason(reply(s, CONN_B, again))).toBe("busy");
    // A page that reloads meanwhile sees it under way, though it has no turn to show.
    const open = await s.msg(CONN_B, "conv.open", {}, { conv });
    expect(reply(s, CONN_B, open)?.p).toMatchObject({ compacting: true });
    expect(
      (reply(s, CONN_B, open)?.p as { running?: unknown } | undefined)?.running,
    ).toBeUndefined();
    const turn = await s.msg(CONN_B, "turn.submit", { requestId: "r-x", text: "hi" }, { conv });
    expect(reason(reply(s, CONN_B, turn))).toBe("busy");
    s.d.current?.controller.abort();
    await done(s);
  });

  test("turn.abort stops it: aborted, the conversation as it was", async () => {
    const { s, conv, items } = await opened();
    const before = items();
    const requests = s.h.fake.messages().length;
    s.h.fake.reply({ kind: "hang" });
    await s.msg(CONN_A, "conv.compact", {}, { conv });
    await until(() => s.h.fake.messages().length > requests);
    const stop = await s.msg(CONN_B, "turn.abort", {}, { conv });
    expect(reply(s, CONN_B, stop)?.kind).toBe("ack");
    await done(s);
    expect(states(s, CONN_A)).toEqual(["started", "aborted"]);
    const after = await s.msg(CONN_B, "conv.open", {}, { conv });
    expect(
      (reply(s, CONN_B, after)?.p as { compacting?: true } | undefined)?.compacting,
    ).toBeUndefined();
    expect(items()).toBe(before);
    expect(s.db.query("SELECT state FROM turns WHERE kind = 'compaction'").all()).toEqual([
      { state: "aborted" },
    ]);
  });

  test("a provider failure: failed with its reason, the conversation as it was", async () => {
    const { s, conv, items } = await opened();
    const before = items();
    s.h.fake.reply({ kind: "http_error", status: 400, type: "invalid_request_error" });
    await s.msg(CONN_A, "conv.compact", {}, { conv });
    await done(s);
    expect(s.hub.to(CONN_A, "compact").at(-1)?.p).toEqual({
      state: "failed",
      reason: "bad_request",
    });
    expect(items()).toBe(before);
  });

  test("a conversation that does not exist, and a short one with nothing to replace", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    const missing = await s.msg(CONN_A, "conv.compact", {}, { conv: "nope" });
    expect(reason(reply(s, CONN_A, missing))).toBe("not_found");
    s.h.fake.reply(text("hi"));
    const out = await s.h.engine.runTurn(
      { provider: "anthropic", model: MODEL_ENTRY.id, effort: "medium", text: "hi" },
      s.h.frontend,
      new AbortController().signal,
    );
    const conv = out.kind === "ended" ? out.convId : "";
    await s.msg(CONN_A, "conv.compact", {}, { conv });
    await done(s);
    expect(states(s, CONN_A)).toEqual(["started", "skipped"]);
  });
});

describe("status and models.result: period, estimate, prices, the table", () => {
  test("status: month and an estimate by default; a bill figure alone is not an estimate", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    const provider = () =>
      (s.hub.to(CONN_A, "status").at(-1)?.p as WireStatus | undefined)?.providers.find(
        (p) => p.name === "anthropic",
      );
    expect(provider()).toMatchObject({ period: "month", estimated: true });
    adjust(s.db, "anthropic", 12.5, undefined, s.h.clock.now());
    await s.msg(CONN_A, "status.get", {});
    expect(provider()).toMatchObject({ spentUsd: 12.5, estimated: false });
  });

  test("status: how many candidates wait, byok, and nothing about old prices or a spent budget", async () => {
    const s = await setup();
    adjust(s.db, "anthropic", 99, undefined, s.h.clock.now());
    writeCatalog(s.h.paths, [
      { ...MODEL_ENTRY, pricedAt: "2026-01-10" },
      { ...MODEL_ENTRY, id: "seen", default: false, status: "candidate" },
    ]);
    await s.ready(CONN_A);
    const p = s.hub.to(CONN_A, "status").at(-1)?.p as WireStatus;
    expect(p.prices).toBeUndefined();
    expect([p.candidates, p.retired, p.pricesWarn, p.byok]).toEqual([1, 0, false, true]);
    expect(p.providers.map((b) => b.stopped)).not.toContain(true);
  });

  test("models.result: the whole list as a read-only table, without asking a provider", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    const requests = s.h.fake.messages().length;
    const before = readFileSync(s.h.paths.modelsFile, "utf8");
    await s.msg(CONN_A, "models.get", {});
    const p = s.hub.to(CONN_A, "models.result").at(-1)?.p as {
      catalog: { id: string; status: string; price?: object }[];
      catalogTotal: number;
      updatedAt: string;
    };
    expect(p.catalogTotal).toBe(p.catalog.length);
    expect(p.catalog[0]).toMatchObject({
      id: MODEL_ENTRY.id,
      status: "active",
      price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      pricedAt: "2026-11-19",
    });
    expect(p.updatedAt).toBe("2026-11-19");
    expect(s.h.fake.messages()).toHaveLength(requests);
    expect(readFileSync(s.h.paths.modelsFile, "utf8")).toBe(before);
    allValid(s);
  });
});

describe("conv.archive: putting a conversation away from a page", () => {
  async function archivable() {
    const s = await setup();
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    s.h.fake.reply(text("好"), text("好"));
    const turn = async (convId?: string) => {
      const out = await s.h.engine.runTurn(
        {
          provider: "anthropic",
          model: "model-a",
          effort: "medium",
          text: "q",
          ...(convId === undefined ? {} : { convId }),
        },
        s.h.frontend,
        new AbortController().signal,
      );
      if (out.kind !== "ended") throw new Error(`turn did not end: ${JSON.stringify(out)}`);
      return out.convId;
    };
    const conv = await turn();
    const other = await turn();
    return { s, conv, other };
  }
  const listed = (s: Setup, conn: string) =>
    (s.hub.to(conn, "conv.list.result").at(-1) as { p: { convs: { id: string }[] } }).p.convs.map(
      (c) => c.id,
    );

  test("status says the local end takes it", async () => {
    const { s } = await archivable();
    const id = await s.msg(CONN_A, "status.get", {});
    expect((reply(s, CONN_A, id) as { p: WireStatus }).p.archive).toBe(true);
  });

  test("archived: acked, every device gets the new list, the one with it open is told, the data stays", async () => {
    const { s, conv, other } = await archivable();
    await s.msg(CONN_B, "conv.open", {}, { conv });
    const id = await s.msg(CONN_A, "conv.archive", { archived: true }, { conv });
    expect(reply(s, CONN_A, id)?.kind).toBe("ack");
    expect(listed(s, CONN_A)).toEqual([other]);
    expect(listed(s, CONN_B)).toEqual([other]);
    const notice = s.hub.to(CONN_B, "notice").at(-1);
    expect(notice?.p).toEqual({ code: "conv_archived", data: { conv } });
    expect(notice?.conv).toBe(conv);
    expect(store.getConversation(s.db, conv).archivedAt).toBeNumber();
    expect(store.readItems(s.db, conv).length).toBeGreaterThan(0);
    const list = await s.msg(CONN_A, "conv.list", {});
    expect(
      (reply(s, CONN_A, list)!.p as { convs: { id: string }[] }).convs.map((c) => c.id),
    ).toEqual([other]);
    allValid(s);
  });

  test("an archived conversation is not opened, continued, compacted or forked from", async () => {
    const { s, conv } = await archivable();
    await s.msg(CONN_A, "conv.archive", { archived: true }, { conv });
    for (const [kind, p, extra] of [
      ["conv.open", {}, { conv }],
      ["turn.submit", { requestId: "r-1", text: "再說" }, { conv }],
      ["conv.compact", {}, { conv }],
      [
        "turn.submit",
        {
          requestId: "r-2",
          text: "接續",
          model: { provider: "anthropic", id: "model-a" },
          fork: { conv },
        },
        {},
      ],
    ] as const) {
      const id = await s.msg(CONN_B, kind, p, extra);
      expect(reason(reply(s, CONN_B, id))).toBe("conv_archived");
    }
    expect(s.d.current).toBeUndefined();
    allValid(s);
  });

  test("a turn or an approval of the conversation, or a turn the local end has accepted, refuses it", async () => {
    const { s, conv, other } = await archivable();
    seedTurn(s.db, { convId: conv });
    const id = await s.msg(CONN_A, "conv.archive", { archived: true }, { conv });
    expect(reason(reply(s, CONN_A, id))).toBe("conv_active");
    expect(store.getConversation(s.db, conv).archivedAt).toBeUndefined();

    // A turn accepted a moment ago has no row yet: the one the local end holds counts.
    s.h.fake.reply(text("慢"));
    const gate = Promise.withResolvers<void>();
    const hold = spyOn(s.hub.notifier, "idle").mockImplementation(() => gate.promise);
    await s.msg(CONN_A, "turn.submit", { requestId: "r-slow", text: "x" }, { conv: other });
    const again = await s.msg(CONN_B, "conv.archive", { archived: true }, { conv: other });
    expect(reason(reply(s, CONN_B, again))).toBe("conv_active");
    gate.resolve();
    hold.mockRestore();
    await s.d.running;
  });

  test("taking it back: only what this connection archived last, within a minute", async () => {
    const { s, conv, other } = await archivable();
    await s.msg(CONN_A, "conv.archive", { archived: true }, { conv });
    // Another connection, another conversation, nothing archived by this one yet.
    const b = await s.msg(CONN_B, "conv.archive", { archived: false }, { conv });
    expect(reason(reply(s, CONN_B, b))).toBe("not_allowed");
    const o = await s.msg(CONN_A, "conv.archive", { archived: false }, { conv: other });
    expect(reason(reply(s, CONN_A, o))).toBe("not_allowed");
    expect(store.getConversation(s.db, conv).archivedAt).toBeNumber();

    const ok = await s.msg(CONN_A, "conv.archive", { archived: false }, { conv });
    expect(reply(s, CONN_A, ok)?.kind).toBe("ack");
    expect(store.getConversation(s.db, conv).archivedAt).toBeUndefined();
    expect(listed(s, CONN_B).toSorted()).toEqual([conv, other].toSorted());
    // Once taken back it cannot be taken back again.
    const twice = await s.msg(CONN_A, "conv.archive", { archived: false }, { conv });
    expect(reason(reply(s, CONN_A, twice))).toBe("not_allowed");
    allValid(s);
  });

  test("after a minute, or on another connection, it can only be taken back in the terminal", async () => {
    const { s, conv } = await archivable();
    await s.msg(CONN_A, "conv.archive", { archived: true }, { conv });
    s.timers.advance(61_000);
    const id = await s.msg(CONN_A, "conv.archive", { archived: false }, { conv });
    expect(reason(reply(s, CONN_A, id))).toBe("not_allowed");
    expect(store.getConversation(s.db, conv).archivedAt).toBeNumber();
    // A reconnect is a new connection: it never archived this one.
    s.hub.registry.remove(CONN_A);
    await s.ready(CONN_A);
    const again = await s.msg(CONN_A, "conv.archive", { archived: false }, { conv });
    expect(reason(reply(s, CONN_A, again))).toBe("not_allowed");
  });

  test("an unknown conversation is not_found; an expired login is auth_expired; archiving twice keeps one time", async () => {
    const { s, conv } = await archivable();
    const nf = await s.msg(CONN_A, "conv.archive", { archived: true }, { conv: "nope" });
    expect(reason(reply(s, CONN_A, nf))).toBe("not_found");
    await s.msg(CONN_A, "conv.archive", { archived: true }, { conv });
    const at = store.getConversation(s.db, conv).archivedAt;
    s.timers.advance(5);
    const dup = await s.msg(CONN_B, "conv.archive", { archived: true }, { conv });
    expect(reply(s, CONN_B, dup)?.kind).toBe("ack");
    expect(store.getConversation(s.db, conv).archivedAt).toBe(at);
  });
});

describe("ui_show screens: the page draws the screen with its data filled in", () => {
  async function shown(s: Setup) {
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "幫我做一份股票儀表板" });
    await until(() => ended(s, CONN_A));
    await s.d.running;
    const conv = store.findTurnByRequest(s.db, "r-1")!.convId;
    await s.ready(CONN_B);
    const open = await s.msg(CONN_B, "conv.open", {}, { conv });
    const items = (reply(s, CONN_B, open)!.p as { items: WireItem[] }).items;
    const call = items.findLast((i) => i.kind === "tool_call" && i.name === "ui_show");
    if (call?.kind !== "tool_call") throw new Error("no ui_show call in the snapshot");
    return { conv, items, call };
  }

  async function filledIn(s: Setup, conv: string, callId: string) {
    const asked = await s.msg(CONN_B, "tool.input", { callId }, { conv });
    const head = reply(s, CONN_B, asked);
    if (head?.kind !== "tool.input.result" || head.p.input.kind !== "parts")
      throw new Error(`no parts: ${JSON.stringify(head)}`);
    const parts = s.hub.to(CONN_B, "text.part").filter((m) => m.re === asked);
    expect(parts.length).toBe(head.p.input.parts);
    return parts.map((m) => (m.kind === "text.part" ? m.p.text : "")).join("");
  }

  test("24 stocks read from a script run: the short call goes cut, and tool.input sends the screen with every close filled in", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    const size = { stocks: 24, points: 260, news: 3 };
    const playbook = join(
      import.meta.dir,
      "../../../tars-skills/tars-mode/playbooks/stock-dashboard.md",
    );
    const data = stockResult(size, playbookBql(await Bun.file(playbook).text()));
    const screen = stockScreen({ price: "tu-p", quotes: "tu-p", ledger: "tu-p" }, data.picks);
    addScript(s.h, "holdings", "read-only");
    s.h.runTars = async () => ({
      exit: 0,
      stdout: JSON.stringify({ ...data.price, ...data.quotes, ...data.ledger }),
      stderr: "",
      truncated: false,
      ms: 1,
    });
    s.h.fake.reply(
      toolUse("tu-p", "tars", { argv: ["script", "run", "holdings", "--", "query"] }),
      toolUse("tu1", "ui_show", screen),
      text("畫好了"),
    );
    const { conv, items, call } = await shown(s);
    expect(utf8Bytes(call.input)).toBeLessThan(TOOL_TEXT_BYTES);
    expect(call.truncated).toBe(true);
    expect(items.find((i) => i.kind === "tool_result" && i.callId === call.callId)).toMatchObject({
      status: "done",
      text: `已在網頁顯示畫面，共 ${screen.components.length} 個元件。`,
    });
    const read = readDrawnView(JSON.parse(await filledIn(s, conv, call.callId)));
    if (!read.ok) throw new Error(read.problem);
    const stocks = read.view.dataModel.stocks as {
      p: { id: string; closes: number[] };
      last?: number;
    }[];
    expect(stocks.map((st) => [st.p.id, st.p.closes, st.last])).toEqual(
      data.price.stocks.map((st) => [st.id, st.closes, st.closes.at(-1)]),
    );
    expect(s.hub.to(CONN_A, "text.part")).toEqual([]);

    const missing = async (callId: string) => {
      const id = await s.msg(CONN_B, "tool.input", { callId }, { conv });
      return reply(s, CONN_B, id)?.p;
    };
    const run = items.find((i) => i.kind === "tool_call" && i.name === "tars");
    for (const other of [run?.kind === "tool_call" ? run.callId : "", "no-such-call"])
      expect(await missing(other)).toEqual({ callId: other, input: { kind: "missing" } });
    const elsewhere = await s.msg(CONN_B, "tool.input", { callId: call.callId }, { conv: "nope" });
    expect(reply(s, CONN_B, elsewhere)).toMatchObject({ kind: "nack", p: { reason: "not_found" } });

    const stranger = "44444444-4444-4444-8444-444444444444";
    await s.d.onFrame({ t: "open", conn: stranger, jwt: "forged" });
    const sneaky = await s.msg(stranger, "tool.input", { callId: call.callId }, { conv });
    expect(s.hub.to(stranger).filter((m) => m.re === sneaky && m.kind !== "nack")).toEqual([]);
    expect(s.hub.to(stranger, "text.part")).toEqual([]);
    allValid(s);
  });

  test("a chart and a table read from a file: sums come from the whole result", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    const data = institutionalResult();
    writeFileSync(join(s.h.paths.skills, "flows.json"), JSON.stringify(data));
    s.h.fake.reply(
      toolUse("tu0", "file_read", { path: "flows.json" }),
      toolUse("tu1", "ui_show", institutionalScreen("tu0")),
      text("畫好了"),
    );
    const { conv, call } = await shown(s);
    const read = readDrawnView(JSON.parse(await filledIn(s, conv, call.callId)));
    if (!read.ok) throw new Error(read.problem);
    const sum = (names: readonly string[]) =>
      data.rows.reduce((t, r) => t + (names.includes(String(r[1])) ? Number(r[5]) : 0), 0);
    expect(read.view.dataModel.sum).toEqual({
      foreign: sum(INVESTOR_GROUPS.foreign),
      trust: sum(INVESTOR_GROUPS.trust),
      dealer: sum(INVESTOR_GROUPS.dealer),
    });
    const days = read.view.dataModel.days as { date: string }[];
    expect(days.map((d) => d.date)).toEqual([...new Set(data.rows.map((r) => String(r[0])))]);
    allValid(s);
  });

  test("a URL counts only once a data tool's result holds it; a number the model wrote is refused", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    const url = "https://news.example.com/a";
    const links = (from: unknown) => ({
      components: [{ id: "root", component: "Links", items: { "@path": "/news" } }],
      dataModel: { news: from },
    });
    writeFileSync(join(s.h.paths.skills, "news.txt"), `${url}\n`);
    s.h.fake.reply(
      toolUse("tu0", "ui_show", links([{ title: "新聞", url }])),
      toolUse("tu1", "file_read", { path: "news.txt" }),
      toolUse("tu2", "ui_show", links([{ title: "新聞", url }])),
      toolUse("tu3", "ui_show", links([{ title: "新聞", url, views: "1,234" }])),
      text("好"),
    );
    const { conv } = await shown(s);
    const results = store
      .readItems(s.db, conv)
      .flatMap((i) => (i.kind === "tool_result" ? [i.body] : []));
    expect(results.map((r) => r.status)).toEqual(["failed", "done", "done", "failed"]);
    expect(results[0]?.text).toContain("dataModel.news.0.url：這個網址沒有完整出現");
    expect(results[3]?.text).toContain("「1,234」是數字");
    allValid(s);
  });
});

describe("ui.submit: a form shown by ui_show, sent from a page", () => {
  const values = {
    date: "2026-11-23",
    amount: "190",
    target: "Expenses:Food:Dinner",
    source: "Assets:Cash:Wallet",
    narration: "晚餐",
    payee: "",
  };
  const TEMPLATE = [
    "〔表單送出〕記帳",
    "日期：2026-11-23",
    "金額：190",
    "借方帳戶：Expenses:Food:Dinner",
    "貸方帳戶：Assets:Cash:Wallet",
    "摘要：晚餐",
    "付款對象：（空）",
  ].join("\n");
  /** Every approval row, to show a form never reads or writes one. */
  const approvalRows = (s: Setup) => s.db.query("SELECT * FROM approvals ORDER BY id").all();

  /** A conversation whose model showed the sample form: its id and the call's. */
  async function shown(input: unknown = sample) {
    const s = await setup();
    await s.ready(CONN_A);
    s.h.fake.reply(toolUse("tu1", "ui_show", input), text("請填表"));
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "記帳" });
    await until(() => ended(s, CONN_A));
    await s.d.running;
    const conv = store.findTurnByRequest(s.db, "r-1")!.convId;
    const call = store.readItems(s.db, conv).find((i) => i.kind === "tool_call");
    if (call?.kind !== "tool_call") throw new Error("no ui_show call");
    return { s, conv, callId: call.body.callId };
  }
  const submit = (s: Setup, conv: string, p: Record<string, unknown>) =>
    s.msg(CONN_A, "ui.submit", p, { conv });

  test("taken: the template as the owner's message, marked with the call, and a turn on it", async () => {
    const { s, conv, callId } = await shown();
    const result = store.readItems(s.db, conv).find((i) => i.kind === "tool_result");
    expect(result?.kind === "tool_result" && result.body.status).toBe("done");
    const before = approvalRows(s);
    s.h.fake.reply(text("先預覽"));
    const id = await submit(s, conv, { requestId: "r-2", callId, context: values });
    expect(reply(s, CONN_A, id)?.kind).toBe("ack");
    await until(() => s.d.current === undefined);
    await s.d.running;
    const user = store
      .readItems(s.db, conv)
      .findLast((i) => i.kind === "user" && i.turnId === store.findTurnByRequest(s.db, "r-2")?.id);
    expect(user?.body).toEqual({ text: TEMPLATE, uiCall: callId });
    const wired = s.hub
      .to(CONN_A, "item")
      .map((m) => (m.p as { item: { kind: string; uiCall?: string; text?: string } }).item)
      .findLast((i) => i.kind === "user");
    expect(wired).toMatchObject({ text: TEMPLATE, uiCall: callId });
    expect(JSON.stringify(s.h.fake.messages().at(-1))).toContain(
      JSON.stringify(TEMPLATE).slice(1, -1),
    );
    expect(approvalRows(s)).toEqual(before);
    allValid(s);
  });

  test("the same requestId again is acked with its turn and not run again; other values are refused", async () => {
    const { s, conv, callId } = await shown();
    s.h.fake.reply(text("先預覽"));
    await submit(s, conv, { requestId: "r-2", callId, context: values });
    await until(() => s.d.current === undefined);
    await s.d.running;
    const asked = s.h.fake.messages().length;
    const turnId = store.findTurnByRequest(s.db, "r-2")?.id;
    const again = await submit(s, conv, { requestId: "r-2", callId, context: values });
    expect(reply(s, CONN_A, again)).toMatchObject({ kind: "ack", p: { turn: turnId } });
    const other = await submit(s, conv, {
      requestId: "r-2",
      callId,
      context: { ...values, amount: "200" },
    });
    expect(reason(reply(s, CONN_A, other))).toBe("bad_message");
    expect(s.h.fake.messages()).toHaveLength(asked);
  });

  test("a form is taken once: another send of it is already_decided", async () => {
    const { s, conv, callId } = await shown();
    s.h.fake.reply(text("先預覽"));
    await submit(s, conv, { requestId: "r-2", callId, context: values });
    await until(() => s.d.current === undefined);
    await s.d.running;
    const id = await submit(s, conv, { requestId: "r-3", callId, context: values });
    expect(reason(reply(s, CONN_A, id))).toBe("already_decided");
    expect(store.findTurnByRequest(s.db, "r-3")).toBeUndefined();
  });

  test("two pages send the same form at once: one turn, the other busy, then already_decided", async () => {
    const { s, conv, callId } = await shown();
    await s.ready(CONN_B);
    s.h.fake.reply(text("先預覽"));
    // uiSubmit runs from its checks to setting current with no await in between, so the second
    // finds the first's turn running (busy) and never reaches the engine; once that turn wrote
    // its message, a resend finds it (already_decided). The engine's own check covers the rest.
    const [a, b] = await Promise.all([
      submit(s, conv, { requestId: "r-a", callId, context: values }),
      s.msg(CONN_B, "ui.submit", { requestId: "r-b", callId, context: values }, { conv }),
    ]);
    const answers = [
      reply(s, CONN_A, a)?.kind,
      reason(reply(s, CONN_B, b)) ?? reply(s, CONN_B, b)?.kind,
    ];
    expect(answers).toEqual(["ack", "busy"]);
    await until(() => s.d.current === undefined);
    await s.d.running;
    const again = await s.msg(
      CONN_B,
      "ui.submit",
      { requestId: "r-b", callId, context: values },
      { conv },
    );
    expect(reason(reply(s, CONN_B, again))).toBe("already_decided");
    const sent = store
      .readItems(s.db, conv)
      .filter((i) => i.kind === "user" && i.body.uiCall === callId);
    expect(sent).toHaveLength(1);
  });

  test("the engine checks it again where it writes the message: a second take fails, nothing written", async () => {
    const { s, conv, callId } = await shown();
    s.h.fake.reply(text("先預覽"));
    await submit(s, conv, { requestId: "r-2", callId, context: values });
    await until(() => s.d.current === undefined);
    await s.d.running;
    const items = store.readItems(s.db, conv).length;
    const run = s.h.engine.runTurn(
      {
        convId: conv,
        provider: "anthropic",
        model: "model-a",
        effort: "medium",
        text: TEMPLATE,
        uiCall: callId,
      },
      s.h.frontend,
      new AbortController().signal,
    );
    expect(run).rejects.toThrow("already sent");
    await run.catch(() => undefined);
    expect(store.readItems(s.db, conv)).toHaveLength(items);
  });

  test("not_found: no such conversation, no such call, or a ui_show that failed", async () => {
    const { s, conv, callId } = await shown();
    const nowhere = await s.msg(
      CONN_A,
      "ui.submit",
      { requestId: "r-2", callId, context: values },
      { conv: "22222222-2222-4222-8222-222222222222" },
    );
    expect(reason(reply(s, CONN_A, nowhere))).toBe("not_found");
    const other = await submit(s, conv, { requestId: "r-3", callId: "call-0", context: values });
    expect(reason(reply(s, CONN_A, other))).toBe("not_found");
    const twoButtons = {
      ...sample,
      components: [...sample.components, { ...sample.components.at(-2), id: "b2" }],
    };
    const failed = await shown(twoButtons);
    const result = store.readItems(failed.s.db, failed.conv).find((i) => i.kind === "tool_result");
    expect(result?.kind === "tool_result" && result.body.status).toBe("failed");
    const id = await submit(failed.s, failed.conv, {
      requestId: "r-4",
      callId: failed.callId,
      context: values,
    });
    expect(reason(reply(failed.s, CONN_A, id))).toBe("not_found");
  });

  test("bad_message: an account the stored form does not offer, the same account twice, a bad amount", async () => {
    const { s, conv, callId } = await shown();
    for (const change of [
      { target: ["Expenses:Unlisted"] },
      { source: "Expenses:Food:Dinner", target: "Expenses:Food:Dinner" },
      { amount: "0" },
    ]) {
      const id = await submit(s, conv, {
        requestId: "r-9",
        callId,
        context: { ...values, ...change },
      });
      expect(reason(reply(s, CONN_A, id))).toBe("bad_message");
    }
    expect(store.findTurnByRequest(s.db, "r-9")).toBeUndefined();
    expect(s.d.current).toBeUndefined();
  });

  test("an archived conversation's form is refused: conv_archived", async () => {
    const { s, conv, callId } = await shown();
    await s.msg(CONN_A, "conv.archive", { archived: true }, { conv });
    const id = await submit(s, conv, { requestId: "r-2", callId, context: values });
    expect(reason(reply(s, CONN_A, id))).toBe("conv_archived");
  });

  test("busy while another turn runs; an expired login is dropped", async () => {
    const { s, conv, callId } = await shown();
    installSample(
      s.h.paths.scripts,
      "push",
      sampleScript({
        name: "push",
        tarsLines: [
          'name = "push"',
          'summary = "推播"',
          'domains = ["api.example.com"]',
          'effects = "external-write"',
          'args = "--city <名稱>"',
          'outputs = "一行"',
          'exit = { 0 = "成功" }',
        ],
      }),
      VERSION,
    );
    s.h.fake.reply(
      tarsCall("tu2", ["script", "run", "push", "--", "--city", "Taipei"]),
      text("好"),
    );
    await s.msg(CONN_A, "turn.submit", { requestId: "r-2", text: "推播" });
    await until(() => s.hub.to(CONN_A, "approval.request").length === 1);
    const id = await submit(s, conv, { requestId: "r-3", callId, context: values });
    expect(reason(reply(s, CONN_A, id))).toBe("busy");
    await s.msg(CONN_A, "turn.abort", {}, { conv: s.d.current!.frontend.convId });
    await until(() => s.d.current === undefined);
    await s.d.running;
    await s.open(CONN_B, "short");
    await s.msg(CONN_B, "hello", {});
    s.timers.advance(1000);
    // Gone from the registry: dropped, and no turn.
    await s.msg(CONN_B, "ui.submit", { requestId: "r-4", callId, context: values }, { conv });
    expect(s.frames.at(-1)).toEqual({ t: "drop", conn: CONN_B, code: DROP.auth });
    expect(store.findTurnByRequest(s.db, "r-4")).toBeUndefined();
  });
});

describe("approval.mode: the page's Auto/Manual switch (M5 story 3)", () => {
  const mode = (s: Setup, conn: string) =>
    (s.hub.to(conn, "status").at(-1) as { p: WireStatus } | undefined)?.p.approvalMode;

  test("Manual until switched; a switch is acked, recorded, and every device's status says it", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    expect(mode(s, CONN_A)).toBe("manual");
    const id = await s.msg(CONN_A, "approval.mode", { mode: "auto" });
    expect(reply(s, CONN_A, id)?.kind).toBe("ack");
    expect(mode(s, CONN_A)).toBe("auto");
    expect(mode(s, CONN_B)).toBe("auto");
    expect(approvals.mode(s.db)).toBe("auto");
    expect(s.db.query("SELECT mode, via FROM approval_modes").all()).toEqual([
      { mode: "auto", via: "remote" },
    ]);
    expect(s.log.lines.filter((e) => e.event === "approval_mode")).toMatchObject([
      { fields: { mode: "auto" } },
    ]);
    allValid(s);
  });

  test("the mode is agent.db's, not the process's: what an earlier tars serve left is what status says", async () => {
    const s = await setup();
    approvals.setMode(s.db, "auto", 1);
    await s.ready(CONN_A);
    expect(mode(s, CONN_A)).toBe("auto");
  });

  test("the page cannot give Auto a list of subcommands: only config.toml does", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    const config = readFileSync(s.h.paths.configFile, "utf8");
    const list = { "fava-ledger": ["query"] };
    for (const [kind, p] of [
      ["approval.mode", { mode: "auto", auto_subcommands: list }],
      ["approval.mode", { mode: "auto", autoSubcommands: list }],
      ["status.get", { auto_subcommands: list }],
    ] as const) {
      const id = await s.msg(CONN_A, kind, p);
      expect(reason(reply(s, CONN_A, id))).toBe("bad_message");
    }
    expect(approvals.mode(s.db)).toBe("manual");
    expect(readFileSync(s.h.paths.configFile, "utf8")).toBe(config);
  });

  test("an expired login switches nothing", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    spyOn(s.hub.registry, "valid").mockReturnValueOnce(false);
    const id = await s.msg(CONN_A, "approval.mode", { mode: "auto" });
    expect(reason(reply(s, CONN_A, id))).toBe("auth_expired");
    expect(approvals.mode(s.db)).toBe("manual");
  });
});

describe("/beancount-ledger from the web page: the fava-ledger version, no shell, no credentials", () => {
  const TOKEN = "fake-agent-token-0123";
  const REPO_SKILLS = join(import.meta.dir, "../../../tars-skills");
  /** Where skill_load must read, under the local end's skills directory. */
  const variant = (s: Setup) => join(s.h.paths.skills, "tars-mode/reference/ledger-chat.md");

  /** The skills tars install leaves, a fava-ledger script, and a credential in the env. */
  async function ledgerSetup() {
    const s = await setup({
      extraEnv: { BEANCOUNT_AGENT_TOKEN: TOKEN, BEANCOUNT_FAVA_URL: TOKEN },
    });
    cpSync(REPO_SKILLS, s.h.paths.skills, { recursive: true });
    installSample(
      s.h.paths.scripts,
      "fava-ledger",
      sampleScript({
        name: "fava-ledger",
        tarsLines: [
          'name = "fava-ledger"',
          'summary = "讀寫帳本"',
          'domains = ["fava.example.com"]',
          'effects = "external-write"',
          'args = "add … | query --bql <BQL> | spending --date YYYY-MM-DD"',
          'outputs = "一行 JSON"',
          'exit = { 0 = "成功" }',
        ],
      }),
      VERSION,
    );
    await s.ready(CONN_A);
    return s;
  }

  /** What the page sends for `/beancount-ledger <content>`, as its slash menu words it. */
  const submit = (s: Setup, requestId: string, content: string) =>
    s.msg(CONN_A, "turn.submit", {
      requestId,
      text: skillInvocationText("beancount-ledger", content),
    });

  const toolResults = (s: Setup, requestId: string) =>
    store
      .readItems(s.db, store.findTurnByRequest(s.db, requestId)!.convId)
      .flatMap((i) => (i.kind === "tool_result" ? [i.body] : []));

  function noShellNorCredential(s: Setup) {
    for (const r of s.h.fake.messages()) {
      const tools = (r.body.tools as { name: string }[]).map((t) => t.name).toSorted();
      expect(tools).toEqual([
        "ask_owner",
        "file_read",
        "mcp_call",
        "mcp_describe",
        "mcp_list",
        "skill_load",
        "tars",
        "ui_show",
      ]);
      expect(JSON.stringify(r.body)).not.toContain(TOKEN);
    }
  }

  test("the menu offers it as a skill, and memory stays local-only", async () => {
    const s = await ledgerSetup();
    const st = await s.msg(CONN_A, "status.get", {});
    const skills = (reply(s, CONN_A, st)!.p as WireStatus).skills!;
    const local = Object.fromEntries(skills.map((k) => [k.name, k.localOnly]));
    expect(local["beancount-ledger"]).toBe(false);
    expect(local.memory).toBe(true);
    const ledger = skills.find((k) => k.name === "beancount-ledger")!;
    expect(ledger.description).toContain("fava-ledger");
  });

  const DUP =
    "SELECT date, flag, narration, account, position, links WHERE date = 2026-11-26 AND number = 190";
  const ADD = [
    "add",
    "--source",
    "Assets:Cash:Wallet",
    "--target",
    "Expenses:Food:Dinner",
    "--amount",
    "190",
    "--narration",
    "晚餐",
    "--date",
    "2026-11-26",
    "--key",
    "20261126-dinner-190-k3f9",
  ];
  const fava = (id: string, ...args: string[]) =>
    tarsCall(id, ["script", "run", "fava-ledger", "--", ...args]);

  /**
   * Approves every card the turns bring, in order, until the local end is idle again: the cards'
   * argv, so a test can count them and see each run.
   */
  async function approveUntilIdle(s: Setup, from = 0): Promise<string[][]> {
    const seen: string[][] = [];
    for (;;) {
      const cards = s.hub.to(CONN_A, "approval.request");
      if (cards.length > from + seen.length) {
        const a = (cards[from + seen.length]!.p as { approval: WireApproval }).approval;
        if (a.action !== "run_script") throw new Error("not a script card");
        expect(a.script).toBe("fava-ledger");
        // The card's argv carries --expect-version and --timeout before "--": the script's own follow.
        seen.push(a.argv.slice(a.argv.indexOf("--") + 1));
        await s.msg(CONN_A, "approval.decide", {
          approvalId: a.approvalId,
          decision: "approved",
          hash: a.hash,
        });
        continue;
      }
      if (s.d.current === undefined && ended(s, CONN_A)) break;
      await Bun.sleep(5);
    }
    await s.d.running;
    return seen;
  }

  test("記帳, every field given: two cards, the duplicate query and add, with no --dry-run", async () => {
    const s = await ledgerSetup();
    s.h.fake.reply(
      toolUse("tu1", "skill_load", { name: "beancount-ledger" }),
      fava("tu2", "query", "--bql", DUP),
      fava("tu3", ...ADD),
      text("已寫入，待核准"),
    );
    await submit(s, "r-1", "11/26 晚餐 190（錢包）");
    const cards = await approveUntilIdle(s);
    expect(cards.map((argv) => argv[0])).toEqual(["query", "add"]);
    expect(cards[1]).toEqual(ADD);
    expect(cards.flat()).not.toContain("--dry-run");
    const [load] = toolResults(s, "r-1");
    expect(load?.text.startsWith(`${variant(s)} `)).toBe(true);
    expect(toolResults(s, "r-1").map((r) => r.status)).toEqual(["done", "done", "done"]);
    noShellNorCredential(s);
    allValid(s);
  });

  test("記帳, fields missing: the account list, the form, then the duplicate query and add: three cards", async () => {
    const s = await ledgerSetup();
    s.h.fake.reply(
      toolUse("tu1", "skill_load", { name: "beancount-ledger" }),
      fava("tu2", "query", "--bql", "SELECT DISTINCT account"),
      toolUse("tu3", "ui_show", sample),
      text("請填表"),
    );
    await submit(s, "r-1", "晚餐");
    const first = await approveUntilIdle(s);
    expect(first.map((argv) => argv[0])).toEqual(["query"]);
    const conv = store.findTurnByRequest(s.db, "r-1")!.convId;
    const call = store
      .readItems(s.db, conv)
      .find((i) => i.kind === "tool_call" && i.body.name === "ui_show");
    if (call?.kind !== "tool_call") throw new Error("no ui_show call");
    s.h.fake.reply(fava("tu4", "query", "--bql", DUP), fava("tu5", ...ADD), text("已寫入，待核准"));
    const values = {
      date: "2026-11-26",
      amount: "190",
      target: "Expenses:Food:Dinner",
      source: "Assets:Cash:Wallet",
      narration: "晚餐",
      payee: "",
    };
    const id = await s.msg(
      CONN_A,
      "ui.submit",
      { requestId: "r-2", callId: call.body.callId, context: values },
      { conv },
    );
    expect(reply(s, CONN_A, id)?.kind).toBe("ack");
    const rest = await approveUntilIdle(s, first.length);
    expect(rest.map((argv) => argv[0])).toEqual(["query", "add"]);
    expect(first.length + rest.length).toBe(3);
    expect([...first, ...rest].flat()).not.toContain("--dry-run");
    expect(s.db.query("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 3 });
    noShellNorCredential(s);
    allValid(s);
  });

  test("查帳: the fava-ledger run waits on an approval card; memory cannot be loaded", async () => {
    const s = await ledgerSetup();
    s.h.fake.reply(
      toolUse("tu0", "skill_load", { name: "memory" }),
      toolUse("tu1", "skill_load", { name: "beancount-ledger" }),
      tarsCall("tu2", ["script", "run", "fava-ledger", "--", "spending", "--date", "2026-11-26"]),
      text("今天的花費"),
    );
    await submit(s, "r-1", "今天花了多少");
    await until(() => s.hub.to(CONN_A, "approval.request").length === 1);
    const req = s.hub.to(CONN_A, "approval.request")[0]!.p as {
      approval: { approvalId: string; hash: string; script: string };
    };
    expect(req.approval.script).toBe("fava-ledger");
    await s.msg(CONN_A, "approval.decide", {
      approvalId: req.approval.approvalId,
      decision: "denied",
      hash: req.approval.hash,
    });
    await until(() => ended(s, CONN_A));
    await s.d.running;
    const [memory, load] = toolResults(s, "r-1");
    expect(memory?.status).toBe("failed");
    expect(memory?.text).toContain("tars claude");
    expect(load?.text.startsWith(`${variant(s)} `)).toBe(true);
    noShellNorCredential(s);
    allValid(s);
  });
});

describe("T28(d) what the projection gives the page, the wiki and its evidence", () => {
  test("T28(d) a reconnect's snapshot is the events' items; wiki sync and its evidence read the M2 turn", async () => {
    const s = await setup();
    installSample(
      s.h.paths.scripts,
      "push",
      sampleScript({
        name: "push",
        tarsLines: [
          'name = "push"',
          'summary = "推播"',
          'domains = ["api.example.com"]',
          'effects = "external-write"',
          'args = "--city <名稱>"',
          'outputs = "一行"',
          'exit = { 0 = "成功" }',
        ],
      }),
      VERSION,
    );
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    s.h.fake.reply(
      tarsCall("tu1", ["script", "run", "push", "--", "--city", "Taipei"]),
      text("送出了"),
    );
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "推播到台北" });
    await until(() => s.hub.to(CONN_B, "approval.request").length === 1);
    const { approval } = s.hub.to(CONN_B, "approval.request")[0]!.p as { approval: Pending };
    await s.msg(CONN_B, "approval.decide", {
      approvalId: approval.approvalId,
      decision: "approved",
      hash: approval.hash,
    });
    await until(() => ended(s, CONN_A));
    await s.d.running;
    const turn = store.findTurnByRequest(s.db, "r-1")!;

    // The page that ran it got each row once, as it was written; a page that reconnects reads them.
    const events = s.hub
      .to(CONN_A, "item")
      .filter((m) => m.conv === turn.convId)
      .map((m) => (m.p as { item: { seq: number; kind: string } }).item);
    expect(events.map((i) => i.seq)).toEqual(
      [...new Set(events.map((i) => i.seq))].toSorted((a, b) => a - b),
    );
    const C = "33333333-3333-4333-8333-333333333333";
    await s.ready(C);
    const open = await s.msg(C, "conv.open", {}, { conv: turn.convId });
    const snapshot = (reply(s, C, open)!.p as { items: { seq: number; kind: string }[] }).items;
    expect(snapshot).toEqual(events);
    expect(snapshot.map((i) => i.kind)).toEqual([
      "user",
      "assistant",
      "tool_call",
      "usage",
      "tool_result",
      "assistant",
      "usage",
    ]);

    // The knowledge base's evidence: the owner's words, the reply, the tool and how it ended.
    expect(readTurnParts(s.db, turn)).toEqual({
      owner: "推播到台北",
      assistant: ["送出了"],
      tools: [
        {
          name: "tars",
          argv: ["script", "run", "push", "--", "--city", "Taipei"],
          status: "done",
        },
      ],
    });
    s.h.fake.reply(text(JSON.stringify({ candidates: [] })));
    const deps = testDeps({
      env: s.h.env,
      secrets: s.h.secrets,
      adapterFor,
      now: () => s.h.clock.now(),
    });
    expect(await run(["wiki", "sync"], deps)).toBe(0);
    const wiki = await openWikiDb(s.h.paths);
    try {
      expect(
        wiki.query("SELECT turn_id AS turn, speaker FROM raw_docs ORDER BY seq").all(),
      ).toEqual([
        { turn: turn.id, speaker: "owner" },
        { turn: turn.id, speaker: "assistant" },
      ]);
    } finally {
      wiki.close();
    }
    const src = await s.msg(CONN_A, "wiki.source", { ref: sourceRef(turn.convId, turn.id) });
    expect(reply(s, CONN_A, src)?.p).toMatchObject({
      found: true,
      owner: "推播到台北",
      assistant: "送出了",
    });
    allValid(s);
  });
});

describe("T105 conv.access：全面放行與此對話皆允許的訊息", () => {
  const PUSH = sampleScript({
    name: "push",
    tarsLines: [
      'name = "push"',
      'summary = "推播"',
      'domains = ["api.example.com"]',
      'effects = "external-write"',
      'args = "--city <名稱>"',
      'outputs = "一行"',
      'exit = { 0 = "成功" }',
    ],
  });
  async function two() {
    const s = await setup();
    installSample(s.h.paths.scripts, "push", PUSH, VERSION);
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    return s;
  }
  /** A conversation started from CONN_A; its first turn says 好. */
  async function first(s: Setup, p: Record<string, unknown> = {}, requestId = "r-1") {
    s.h.fake.reply(text("好"));
    await s.msg(CONN_A, "turn.submit", { requestId, text: "嗨", ...p });
    await until(() =>
      s.hub
        .to(CONN_A, "turn")
        .some(
          (m) =>
            (m.p as { requestId?: string; state: string }).requestId === requestId &&
            (m.p as { state: string }).state !== "started",
        ),
    );
    await s.d.running;
    return store.findTurnByRequest(s.db, requestId)?.convId as string;
  }
  const access = (s: Setup, conn: string, conv: string) =>
    s.hub
      .to(conn, "conv.access")
      .filter((m) => (m.p as { conv: string }).conv === conv)
      .map((m) => m.p);
  const rule = (s: Setup, convId: string, n = 0) =>
    s.h.engine.grants.addRule(
      convId,
      ruleFor(
        {
          action: "run_script",
          script: "push",
          version: VERSION,
          summary: "推播",
          effects: "external-write",
          domains: [],
          secret: null,
          argv: ["script", "run", "push", "--", `city-${n}`],
        },
        `source-${n}`,
      ),
    );

  test("T105(a) A 打開全面放行 → ack，A、B 都收到 conv.access", async () => {
    const s = await two();
    const conv = await first(s);
    const id = await s.msg(CONN_A, "conv.access.set", { full: true }, { conv });
    expect(reply(s, CONN_A, id)?.kind).toBe("ack");
    for (const c of [CONN_A, CONN_B])
      expect(access(s, c, conv).at(-1)).toEqual({ conv, full: true, allows: [] });
    allValid(s);
  });

  test("T105(b)(c) 不存在的對話 not_found，封存的 not_allowed", async () => {
    const s = await two();
    const conv = await first(s);
    const none = await s.msg(
      CONN_A,
      "conv.access.set",
      { full: true },
      { conv: "01a1fd71-be41-71e7-809a-4bb1e56800ff" },
    );
    expect(reason(reply(s, CONN_A, none))).toBe("not_found");
    await s.msg(CONN_A, "conv.archive", { archived: true }, { conv });
    const archived = await s.msg(CONN_A, "conv.access.set", { full: true }, { conv });
    expect(reason(reply(s, CONN_A, archived))).toBe("not_allowed");
    expect(s.h.engine.access(conv).full).toBe(false);
  });

  test("T105(d) 已有對話的 turn.submit 帶 fullAccess → bad_message", async () => {
    const s = await two();
    const conv = await first(s);
    const id = await s.msg(
      CONN_A,
      "turn.submit",
      { requestId: "r-2", text: "再", fullAccess: true },
      { conv },
    );
    expect(reason(reply(s, CONN_A, id))).toBe("bad_message");
    expect(s.h.engine.access(conv).full).toBe(false);
  });

  test("T105(e) 新對話帶 fullAccess → 第一個回合的 external-write 呼叫不出卡，並收到 conv.access", async () => {
    const s = await two();
    s.h.fake.reply(
      tarsCall("tu1", ["script", "run", "push", "--", "--city", "Taipei"]),
      text("好"),
    );
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "推播", fullAccess: true });
    await until(() => ended(s, CONN_A));
    await s.d.running;
    const conv = store.findTurnByRequest(s.db, "r-1")?.convId as string;
    expect(s.hub.to(CONN_A, "approval.request")).toEqual([]);
    expect(s.db.query("SELECT decided_via, auto_basis FROM approvals").all()).toEqual([
      { decided_via: "auto", auto_basis: "full_access" },
    ]);
    for (const c of [CONN_A, CONN_B])
      expect(access(s, c, conv)).toContainEqual({ conv, full: true, allows: [] });
    allValid(s);
  });

  test("T105(f) 分叉加 fullAccess → 新對話是 full，來源對話不是", async () => {
    const s = await two();
    const parent = await first(s);
    const made = await first(
      s,
      {
        fork: { conv: parent },
        model: { provider: "anthropic", id: MODEL_ENTRY.id },
        fullAccess: true,
      },
      "r-2",
    );
    expect(made).not.toBe(parent);
    expect(s.h.engine.access(made).full).toBe(true);
    expect(s.h.engine.access(parent).full).toBe(false);
  });

  test("T105(g) 封存後再取消封存 → full 是 false，規則是空的", async () => {
    const s = await two();
    const conv = await first(s);
    expect(s.h.engine.setFullAccess(conv, true)).toBe("ok");
    rule(s, conv);
    expect(s.h.engine.access(conv).allows).toHaveLength(1);
    await s.msg(CONN_A, "conv.archive", { archived: true }, { conv });
    const back = await s.msg(CONN_A, "conv.archive", { archived: false }, { conv });
    expect(reply(s, CONN_A, back)?.kind).toBe("ack");
    expect(s.h.engine.access(conv)).toMatchObject({ full: false, allows: [] });
  });

  test("T105(h) conv.open 在 snapshot 之後送 conv.access", async () => {
    const s = await two();
    const conv = await first(s);
    s.h.engine.setFullAccess(conv, true);
    await s.msg(CONN_B, "conv.open", {}, { conv });
    const kinds = s.hub.to(CONN_B).map((m) => m.kind);
    const snap = kinds.lastIndexOf("conv.snapshot");
    expect(snap).toBeGreaterThan(-1);
    expect(kinds.indexOf("conv.access", snap)).toBeGreaterThan(snap);
    expect(access(s, CONN_B, conv).at(-1)).toMatchObject({ full: true });
    allValid(s);
  });

  test("T105(i) conv.allow.revoke：ack，A、B 都收到少了那條規則的 conv.access", async () => {
    const s = await two();
    const conv = await first(s);
    rule(s, conv, 0);
    rule(s, conv, 1);
    const allows = s.h.engine.access(conv).allows;
    const gone = allows[0];
    const id = await s.msg(CONN_A, "conv.allow.revoke", { ruleId: gone?.id }, { conv });
    expect(reply(s, CONN_A, id)?.kind).toBe("ack");
    for (const c of [CONN_A, CONN_B])
      expect(access(s, c, conv).at(-1)).toEqual({ conv, full: false, allows: allows.slice(1) });
    const again = await s.msg(CONN_A, "conv.allow.revoke", { ruleId: gone?.id }, { conv });
    expect(reason(reply(s, CONN_A, again))).toBe("not_found");
    const all = await s.msg(CONN_A, "conv.allow.revoke", { ruleId: "all" }, { conv });
    expect(reply(s, CONN_A, all)?.kind).toBe("ack");
    expect(access(s, CONN_B, conv).at(-1)).toEqual({ conv, full: false, allows: [] });
    allValid(s);
  });
});

describe("T113 serve 的提問", () => {
  const CARD = {
    title: "確認行程偏好",
    questions: [{ question: "室內還是戶外？", options: [{ label: "室內" }, { label: "戶外" }] }],
  };
  async function asked() {
    const s = await setup();
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    s.h.fake.reply(toolUse("q1", "ask_owner", CARD), text("好"));
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "問我" });
    await until(() => s.hub.to(CONN_B, "question.request").length === 1);
    const q = (s.hub.to(CONN_B, "question.request")[0]!.p as { question: { questionId: string } })
      .question;
    return { s, q };
  }

  test("T113(a)(b) question.request broadcast；B 回答後 A 收到 other_device、B 收到 this", async () => {
    const { s, q } = await asked();
    // Copied: Bun's toMatchObject writes its matchers into the object it reads.
    const sent = structuredClone(s.hub.to(CONN_A, "question.request")[0]?.p) as {
      question: { questionId: string; title: string; callId: unknown };
    };
    expect([sent.question.questionId, sent.question.title, typeof sent.question.callId]).toEqual([
      q.questionId,
      "確認行程偏好",
      "string",
    ]);
    const id = await s.msg(CONN_B, "question.answer", {
      questionId: q.questionId,
      answers: [{ kind: "choice", choices: [1] }],
    });
    expect(reply(s, CONN_B, id)?.kind).toBe("ack");
    await until(() => ended(s, CONN_A));
    await s.d.running;
    expect(s.hub.to(CONN_A, "question.resolved").map((m) => structuredClone(m.p))).toEqual([
      {
        questionId: q.questionId,
        state: "answered",
        source: "other_device",
        at: expect.any(Number),
      },
    ]);
    expect(s.hub.to(CONN_B, "question.resolved").map((m) => structuredClone(m.p))).toMatchObject([
      { state: "answered", source: "this" },
    ]);
    const again = await s.msg(CONN_A, "question.answer", {
      questionId: q.questionId,
      answers: [{ kind: "choice", choices: [0] }],
    });
    expect(reply(s, CONN_A, again)?.p).toEqual({
      reason: "already_decided",
      state: "answered",
      source: "other_device",
    });
    allValid(s);
  });

  test("T113(c) hello.pending 有提問 id 時補送；pending 的提問隨 hello 重送", async () => {
    const { s, q } = await asked();
    const C = "33333333-3333-4333-8333-333333333333";
    await s.open(C);
    await s.msg(C, "hello", {});
    expect(s.hub.to(C, "question.request")).toHaveLength(1);
    await s.msg(CONN_B, "question.answer", {
      questionId: q.questionId,
      answers: [{ kind: "skip" }],
    });
    await until(() => ended(s, CONN_A));
    await s.d.running;
    const D = "44444444-4444-4444-8444-444444444444";
    await s.open(D);
    await s.msg(D, "hello", { pending: [q.questionId] });
    expect(s.hub.to(D, "question.request")).toEqual([]);
    expect(s.hub.to(D, "question.resolved").map((m) => structuredClone(m.p))).toEqual([
      {
        questionId: q.questionId,
        state: "answered",
        source: "other_device",
        at: expect.any(Number),
      },
    ]);
    allValid(s);
  });

  test("T113(d) 給錯的索引 → bad_message，卡仍在等", async () => {
    const { s, q } = await asked();
    const id = await s.msg(CONN_B, "question.answer", {
      questionId: q.questionId,
      answers: [{ kind: "choice", choices: [3] }],
    });
    expect(reason(reply(s, CONN_B, id))).toBe("bad_message");
    expect(s.hub.to(CONN_A, "question.resolved")).toEqual([]);
    await s.msg(CONN_B, "turn.abort", {}, { conv: s.d.current?.frontend.convId });
    await s.d.running;
  });

  test("T113(d) 推播文字是 需要回答：<title>", async () => {
    const runs: string[][] = [];
    const timers = manualTimers();
    const { Notifier } = await import("../../../src/features/serve/notify.ts");
    const n = new Notifier({
      config: { script: "push", args: ["{title}", "{body}"], on_connect: false },
      run: async (argv) => {
        runs.push([...argv]);
        return 0;
      },
      now: timers.now,
      timers,
      log: recordedLog(),
      turnRunning: () => false,
      turnMayRunTool: () => false,
    });
    await n.question({ body: { title: "確認行程偏好", questions: [] } } as never);
    expect(runs).toEqual([
      ["script", "run", "push", "--", "TARS 等待回答", "需要回答：確認行程偏好"],
    ]);
  });

  test("T113(e) 溢位：40 張核准加 25 張提問，hello.pending 64 個、pending.check 補第 65 個，每個 id 恰好一則", async () => {
    const s = await setup();
    const { convId, turnId } = seedTurn(s.db, {});
    const ids: string[] = [];
    for (let i = 0; i < 65; i++) {
      const call = `1:c${i}`;
      s.db.run(
        `INSERT INTO tool_calls (id, turn_id, conv_id, step, provider_call_id, name, input, state)
         VALUES (?, ?, ?, 1, ?, 'tars', '{}', 'received')`,
        [call, turnId, convId, call],
      );
      if (i < 40)
        ids.push(
          approvals.createOnce(s.db, {
            toolCallId: call,
            convId,
            fields: {
              action: "run_script",
              script: "push",
              version: VERSION,
              summary: "推播",
              effects: "external-write",
              domains: [],
              secret: null,
              argv: ["script", "run", "push", "--", `${i}`],
            },
            now: s.timers.now(),
            timeoutS: 600,
          }).id,
        );
      else
        ids.push(
          questions.createOnce(s.db, {
            toolCallId: call,
            convId,
            body: {
              title: "問",
              questions: [{ question: "q", options: [{ label: "a" }, { label: "b" }] }],
            },
            now: s.timers.now(),
            timeoutS: 600,
          }).id,
        );
    }
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    expect(s.hub.to(CONN_A, "approval.request")).toHaveLength(40);
    expect(s.hub.to(CONN_A, "question.request")).toHaveLength(25);
    await s.d.onFrame({ t: "close", conn: CONN_A });
    for (const [i, id] of ids.entries()) {
      const out =
        i < 40
          ? await s.h.engine.decide({
              approvalId: id,
              decision: "denied",
              hash: approvals.get(s.db, id)?.hash ?? "",
              via: "remote",
              conn: CONN_B,
            })
          : await s.h.engine.answer({ questionId: id, answers: [{ kind: "skip" }], conn: CONN_B });
      expect(out.kind).toBe("ok");
    }
    const A2 = "55555555-5555-4555-8555-555555555555";
    await s.open(A2);
    await s.msg(A2, "hello", { pending: ids.slice(0, 64) });
    const check = await s.msg(A2, "pending.check", { ids: ids.slice(64) });
    expect(reply(s, A2, check)?.kind).toBe("ack");
    const got = [
      ...s.hub.to(A2, "approval.resolved").map((m) => (m.p as { approvalId: string }).approvalId),
      ...s.hub.to(A2, "question.resolved").map((m) => (m.p as { questionId: string }).questionId),
    ];
    expect(got.toSorted()).toEqual(ids.toSorted());
    expect(s.hub.to(A2, "approval.request")).toEqual([]);
    expect(s.hub.to(A2, "question.request")).toEqual([]);
    allValid(s);
  });

  test("T113(f) pending.check 裡的 pending id 與不存在的 id → 都不送訊息，照樣 ack", async () => {
    const { s, q } = await asked();
    const before = s.hub.to(CONN_A).length;
    const id = await s.msg(CONN_A, "pending.check", {
      ids: [q.questionId, "01a1fd71-be41-71e7-809a-4bb1e56800ff"],
    });
    expect(
      s.hub
        .to(CONN_A)
        .slice(before)
        .map((m) => [m.kind, m.re]),
    ).toEqual([["ack", id]]);
    await s.msg(CONN_A, "turn.abort", {}, { conv: s.d.current?.frontend.convId });
    await s.d.running;
  });
});

describe("T114 serve 的時間", () => {
  test("T114(a)–(d) item 與 snapshot 的 at、turn 的 at、snapshot 的 turns、status 的 timeZone", async () => {
    const s = await setup();
    await s.ready(CONN_A);
    s.h.fake.reply(text("好"));
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "嗨" });
    await until(() => ended(s, CONN_A));
    await s.d.running;
    const conv = store.findTurnByRequest(s.db, "r-1")?.convId as string;
    const rows = s.db
      .query("SELECT seq, created_at AS at FROM items WHERE conv_id = ? ORDER BY seq")
      .all(conv) as { seq: number; at: number }[];
    const atOf = new Map(rows.map((r) => [r.seq, r.at]));
    const live = s.hub
      .to(CONN_A, "item")
      .map((m) => (m.p as { item: { seq: number; at?: number } }).item);
    expect(live.length).toBeGreaterThan(0);
    for (const i of live) expect([i.seq, i.at]).toEqual([i.seq, atOf.get(i.seq)]);
    const turn = s.db
      .query("SELECT id, started_at AS s, ended_at AS e, state FROM turns")
      .get() as {
      id: string;
      s: number;
      e: number;
      state: string;
    };
    const turns = s.hub.to(CONN_A, "turn").map((m) => m.p as { state: string; at?: number });
    expect(turns.map((t) => [t.state, t.at])).toEqual([
      ["started", turn.s],
      ["completed", turn.e],
    ]);
    const id = await s.msg(CONN_A, "conv.open", {}, { conv });
    const snap = reply(s, CONN_A, id)?.p as {
      items: { seq: number; at?: number }[];
      turns: unknown[];
    };
    for (const i of snap.items) expect([i.seq, i.at]).toEqual([i.seq, atOf.get(i.seq)]);
    expect(snap.turns).toEqual([
      { turn: turn.id, startedAt: turn.s, endedAt: turn.e, state: turn.state },
    ]);
    const st = await s.msg(CONN_A, "status.get", {});
    expect((reply(s, CONN_A, st) as { p: WireStatus }).p.timeZone).toBe(s.h.engine.timeZone);
    expect(s.h.engine.timeZone).toBe("Asia/Taipei");
    allValid(s);
  });
});

describe("voice", () => {
  const KEY = "AIzaFakeKey0123456789abcdefghij";
  const CHUNK = Buffer.alloc((VOICE_SAMPLE_RATE * 2) / 10, 1).toString("base64");
  const RESERVE = 10 * VOICE_USD_PER_MINUTE;
  const ON = CONFIG_TEMPLATE.replace(
    "[providers.gemini]\nenabled = false",
    "[providers.gemini]\nenabled = true",
  );
  const fakes: FakeLive[] = [];
  afterEach(() => {
    for (const f of fakes.splice(0)) f.stop();
  });

  async function voiceSetup(opts: { key?: boolean; config?: string } = {}) {
    const s = await setup({
      config: opts.config ?? ON,
      ...(opts.key === false ? {} : { extraSecrets: { "llm:gemini": KEY } }),
    });
    const fake = startFakeLive();
    fakes.push(fake);
    s.env[E2E_GEMINI_LIVE_VAR] = fake.url;
    await s.ready(CONN_A);
    return { s, fake };
  }
  const voiceOf = async (s: Setup) => {
    const m = reply(s, CONN_A, await s.msg(CONN_A, "status.get", {}));
    return (m?.p as WireStatus | undefined)?.voice;
  };
  type Voiced = Extract<ServerMessage, { kind: "voice.ready" | "voice.text" | "voice.end" }>;
  const answers = (s: Setup, conn: string, re: string) =>
    s.hub
      .to(conn)
      .filter((m): m is Voiced => m.kind.startsWith("voice.") && m.re === re)
      .map((m) => ({ kind: m.kind, p: m.p }));
  const ended = (s: Setup, conn: string, re: string) =>
    s.hub
      .to(conn)
      .find(
        (m): m is Extract<ServerMessage, { kind: "voice.end" }> =>
          m.kind === "voice.end" && m.re === re,
      )?.p;
  async function started(s: Setup, fake: FakeLive, conn = CONN_A, extra = {}) {
    const id = await s.msg(conn, "voice.start", { mode: "SMART" }, extra);
    await until(() => s.hub.to(conn, "voice.ready").some((m) => m.re === id));
    const gemini = fake.conns.at(-1);
    if (gemini === undefined) throw new Error("no connection");
    return { id, gemini };
  }

  test("status says voice is ready with Gemini on and its key; else why not", async () => {
    expect(await voiceOf((await voiceSetup()).s)).toEqual({ ready: true });
    expect(await voiceOf((await voiceSetup({ key: false })).s)).toEqual({
      ready: false,
      reason: "no_key",
    });
    expect(await voiceOf((await voiceSetup({ config: CONFIG_TEMPLATE })).s)).toEqual({
      ready: false,
      reason: "not_configured",
    });
  });

  test("start, audio, text, stop: only to the page that started it, booked to its conversation; every page's spend moves", async () => {
    const { s, fake } = await voiceSetup();
    await s.ready(CONN_B);
    const { id, gemini } = await started(s, fake, CONN_A, { conv: "conv-x" });
    for (let i = 0; i < 3; i++) await s.msg(CONN_A, "voice.audio", { session: id, data: CHUNK });
    await until(() => gemini.audio().length === 3);
    gemini.send(live.interim("打开"));
    gemini.send(live.final("打开文件"));
    await until(() => s.hub.to(CONN_A, "voice.text").length === 2);
    await s.msg(CONN_A, "voice.stop", { session: id });
    await until(() => ended(s, CONN_A, id) !== undefined);
    const usd = (0.3 / 60) * VOICE_USD_PER_MINUTE;
    expect(answers(s, CONN_A, id)).toEqual([
      { kind: "voice.ready", p: {} },
      { kind: "voice.text", p: { text: "開啟" } },
      { kind: "voice.text", p: { text: "開啟檔案" } },
      { kind: "voice.end", p: { state: "done", text: "開啟檔案", costUsd: usd } },
    ]);
    expect(gemini.ended()).toBe(true);
    expect(s.hub.to(CONN_B).filter((m) => m.kind.startsWith("voice."))).toEqual([]);
    expect(
      s.db.query("SELECT conv_id, turn_id, cost_usd FROM usage WHERE provider = 'gemini'").all(),
    ).toEqual([{ conv_id: "conv-x", turn_id: null, cost_usd: usd }]);
    await until(() =>
      s.hub
        .to(CONN_B, "status")
        .some((m) =>
          (m.p as WireStatus).providers.some((p) => p.name === "gemini" && p.spentUsd === usd),
        ),
    );
    expect(s.reconciled).toEqual([]);
    allValid(s);
  });

  test("audio skips the connection's queue: a page whose requests pile up is not dropped as a flood", async () => {
    const { s, fake } = await voiceSetup();
    const { id, gemini } = await started(s, fake);
    const sent = Array.from({ length: 100 }, () =>
      s.d.onFrame({
        t: "msg",
        conn: CONN_A,
        m: {
          v: PROTOCOL_VERSION,
          id: `a-${++ids}`,
          kind: "voice.audio",
          p: { session: id, data: CHUNK },
        },
      }),
    );
    await Promise.all(sent);
    await until(() => gemini.audio().length === 100);
    expect(s.frames.filter((f) => f.t === "drop")).toEqual([]);
    expect(s.hub.to(CONN_A).filter((m) => m.re?.startsWith("a-") === true)).toEqual([]);
  });

  test("audio for another session, or before it is live, goes nowhere; bad audio is bad_message", async () => {
    const { s, fake } = await voiceSetup();
    const { id, gemini } = await started(s, fake);
    await s.msg(CONN_A, "voice.audio", { session: "other", data: CHUNK });
    const bad = await s.msg(CONN_A, "voice.audio", { session: id, data: "not base64!" });
    expect(reason(reply(s, CONN_A, bad))).toBe("bad_message");
    await Bun.sleep(30);
    expect(gemini.audio()).toEqual([]);
  });

  test("no key: voice.end failed no_key, nothing sent", async () => {
    const { s, fake } = await voiceSetup({ key: false });
    const id = await s.msg(CONN_A, "voice.start", { mode: "SMART" });
    await until(() => ended(s, CONN_A, id) !== undefined);
    expect(answers(s, CONN_A, id)).toEqual([
      { kind: "voice.end", p: { state: "failed", reason: "no_key" } },
    ]);
    expect(fake.conns).toEqual([]);
  });

  test("a login run out gets auth_expired: nothing sent, nothing booked", async () => {
    const { s, fake } = await voiceSetup();
    spyOn(s.hub.registry, "valid").mockReturnValueOnce(false);
    const id = await s.msg(CONN_A, "voice.start", { mode: "SMART" });
    expect(reason(reply(s, CONN_A, id))).toBe("auth_expired");
    await Bun.sleep(50);
    expect(fake.conns).toEqual([]);
    expect(s.db.query("SELECT COUNT(*) AS n FROM usage").get()).toEqual({ n: 0 });
  });

  test("T130(f) one session per connection: the second is busy; another page's is its own", async () => {
    const { s, fake } = await voiceSetup();
    const first = await started(s, fake);
    const second = await s.msg(CONN_A, "voice.start", { mode: "SMART" });
    expect(reason(reply(s, CONN_A, second))).toBe("busy");
    await s.ready(CONN_B);
    const other = await started(s, fake, CONN_B);
    expect(other.gemini).not.toBe(first.gemini);
    const st = await s.msg(CONN_A, "status.get", {});
    expect(reply(s, CONN_A, st)?.kind).toBe("status");
    await s.msg(CONN_A, "voice.stop", { session: first.id });
    await until(() => ended(s, CONN_A, first.id) !== undefined);
    await started(s, fake);
  });

  test("the page goes away, or the link resets: Gemini's socket is closed and the session booked", async () => {
    const { s, fake } = await voiceSetup();
    const a = await started(s, fake);
    await s.msg(CONN_A, "voice.audio", { session: a.id, data: CHUNK });
    await until(() => a.gemini.audio().length === 1);
    await s.d.onFrame({ t: "close", conn: CONN_A });
    await until(() => a.gemini.closed !== undefined);
    expect(a.gemini.ended()).toBe(false);
    await until(
      () =>
        (s.db.query("SELECT state FROM usage").get() as { state: string } | null)?.state ===
        "estimated",
    );
    await s.ready(CONN_B);
    const b = await started(s, fake, CONN_B);
    s.d.reset();
    await until(() => b.gemini.closed !== undefined);
  });

  test("a page dropped as a flood (4005): Gemini's socket is closed and the session booked", async () => {
    const { s, fake } = await voiceSetup();
    const { id, gemini } = await started(s, fake);
    await s.msg(CONN_A, "voice.audio", { session: id, data: CHUNK });
    await until(() => gemini.audio().length === 1);
    await Promise.all(Array.from({ length: 33 }, () => s.msg(CONN_A, "status.get", {})));
    expect(s.frames).toContainEqual({ t: "drop", conn: CONN_A, code: DROP.flood });
    await until(() => gemini.closed !== undefined);
    await until(
      () =>
        (s.db.query("SELECT state FROM usage").get() as { state: string } | null)?.state ===
        "estimated",
    );
  });

  test("T130(j) two pages at once with room for one reservation: one row, one connection", async () => {
    const { s, fake } = await voiceSetup();
    const cfg = (await loadConfig(s.h.paths)).config.providers.gemini as ProviderConfig;
    const room = Math.min(cfg.quota_usd * cfg.stop_ratio, cfg.daily_cap_usd);
    const day = utcDay(s.h.clock.now());
    s.db.run(
      `INSERT INTO usage (turn_id, conv_id, step, attempt, provider, model, state, reserved_usd,
         max_tokens, cost_usd, cost_source, price, at, day, month)
       VALUES (NULL, '', 0, 1, 'gemini', 'v', 'final', 0, 0, ?, 'provider', '{}', ?, ?, ?)`,
      [room - RESERVE * 1.5, s.h.clock.now().getTime(), day, day.slice(0, 7)],
    );
    await s.ready(CONN_B);
    const [a, b] = await Promise.all([
      s.msg(CONN_A, "voice.start", { mode: "SMART" }),
      s.msg(CONN_B, "voice.start", { mode: "SMART" }),
    ]);
    const refused = () => ended(s, CONN_A, a) ?? ended(s, CONN_B, b);
    await until(() => refused() !== undefined && fake.conns.length === 1);
    expect(["daily_cap", "budget_stopped"]).toContain(refused()?.reason ?? "");
    expect(s.db.query("SELECT COUNT(*) AS n FROM usage WHERE state = 'reserved'").get()).toEqual({
      n: 1,
    });
  });

  test("a mode the protocol does not know is bad_message", async () => {
    const { s, fake } = await voiceSetup();
    const bad = await s.msg(CONN_A, "voice.start", { mode: "LOUD" });
    expect(reason(reply(s, CONN_A, bad))).toBe("bad_message");
    expect(fake.conns).toEqual([]);
  });
});

describe("byok.*", () => {
  const KEY = "sk-MARKER-openai-key-9876";
  const OWN = "https://llm.example.com/v1";
  let api: FakeKeyApi;
  beforeEach(() => {
    api = startKeyApi();
  });
  afterEach(() => api.stop());

  async function ready() {
    const s = await setup();
    Object.assign(s.env, api.env);
    await s.ready(CONN_A);
    const answer = async (kind: string, p: unknown = {}, conn = CONN_A) => {
      const id = await s.msg(conn, kind, p);
      await until(() => reply(s, conn, id) !== undefined);
      return reply(s, conn, id) as ServerMessage;
    };
    const get = async () => (await answer("byok.get")).p as ByokResult;
    const revision = async (id: string) =>
      (await get()).providers.find((p) => p.id === id)?.revision ?? "";
    const seal = async (conn = CONN_A) => (await answer("byok.seal", {}, conn)).p as ByokSealResult;
    const outcome = async (kind: string, p: unknown, conn = CONN_A) =>
      ((await answer(kind, p, conn)).p as { outcome?: ByokOutcome }).outcome;
    return { s, answer, get, revision, seal, outcome };
  }

  test("a key set from the page: checked, stored, shown by its last four, and in no frame, log or file", async () => {
    const t = await ready();
    const set = {
      ...(await sealed(await t.seal(), { provider: "openai", key: KEY })),
      provider: "openai",
      revision: await t.revision("openai"),
    };
    expect(await t.outcome("byok.key.set", set)).toEqual({ kind: "ok" });
    expect(await t.s.h.secrets.get("llm:openai")).toBe(KEY);
    expect((await t.get()).providers.find((p) => p.id === "openai")).toMatchObject({
      enabled: true,
      key: { state: "set", last4: "9876" },
      baseUrl: null,
    });
    expect(await t.outcome("byok.key.set", set)).toMatchObject({ code: "seal_invalid" });
    const { paths } = t.s.h;
    const everything = [
      JSON.stringify(t.s.hub.sent),
      JSON.stringify(t.s.frames),
      JSON.stringify(t.s.log.lines),
      Buffer.from(t.s.db.serialize()).toString("latin1"),
      ...[paths.modelsFile, paths.configFile, join(paths.config, "providers.json")].map((f) =>
        readFileSync(f, "utf8"),
      ),
    ];
    for (const text of everything) expect(text).not.toContain("MARKER");
    allValid(t.s);
  });

  test("a refused key: the outcome says so without the provider's words, and the old key stays", async () => {
    const t = await ready();
    await t.s.h.secrets.set("llm:openai", "old-key");
    api.answer = () => new Response(`bad ${KEY}`, { status: 401 });
    const set = await sealed(await t.seal(), { provider: "openai", key: KEY });
    const revision = await t.revision("openai");
    expect(await t.outcome("byok.key.set", { ...set, provider: "openai", revision })).toEqual({
      kind: "failed",
      code: "key_rejected",
      status: 401,
    });
    expect(await t.s.h.secrets.get("llm:openai")).toBe("old-key");
    expect(JSON.stringify(t.s.hub.sent)).not.toContain("MARKER");
  });

  test("a one-time key is the connection's own, and for the provider and endpoint sealed with it", async () => {
    const t = await ready();
    await t.s.ready(CONN_B);
    const revision = await t.revision("openai");
    const p = { provider: "openai", revision };
    const other = await sealed(await t.seal(CONN_B), { provider: "openai", key: KEY });
    expect(await t.outcome("byok.key.set", { ...p, ...other })).toMatchObject({
      code: "seal_invalid",
    });
    const gemini = await sealed(await t.seal(), { provider: "gemini", key: KEY });
    expect(await t.outcome("byok.key.set", { ...p, ...gemini })).toMatchObject({
      code: "seal_invalid",
    });
    const key = await sealed(await t.seal(), { provider: "openai", key: KEY, baseUrl: OWN });
    const elsewhere = { ...p, baseUrl: "https://evil.example.com/v1", key };
    expect(await t.outcome("byok.provider.save", elsewhere)).toMatchObject({
      code: "seal_invalid",
    });
    expect(api.requests).toEqual([]);
    expect(await t.s.h.secrets.get("llm:openai")).toBeNull();
  });

  test("a login that ends while the key is checked: nothing written, nothing said to it", async () => {
    const t = await ready();
    await t.s.open(CONN_B, "short");
    await t.s.msg(CONN_B, "hello", {});
    const set = await sealed(await t.seal(CONN_B), { provider: "openai", key: KEY });
    const revision = await t.revision("openai");
    api.answer = (r) => {
      t.s.timers.advance(2_000);
      return goodKey(r);
    };
    await t.s.msg(CONN_B, "byok.key.set", { ...set, provider: "openai", revision });
    await until(() => api.requests.length === 1);
    // The next request's answer comes after the first has ended.
    api.answer = goodKey;
    const again = await sealed(await t.seal(), { provider: "gemini", key: KEY });
    const p = { ...again, provider: "gemini", revision: await t.revision("gemini") };
    expect(await t.outcome("byok.key.set", p)).toEqual({ kind: "ok" });
    expect(await t.s.h.secrets.get("llm:openai")).toBeNull();
    expect(t.s.hub.to(CONN_B, "byok.done")).toEqual([]);
  });

  test("the endpoint moves: the old key is cleared, a stale page is a conflict, a private host refused", async () => {
    const t = await ready();
    await t.s.h.secrets.set("llm:openai", KEY);
    const revision = await t.revision("openai");
    const save = (baseUrl: string) =>
      t.outcome("byok.provider.save", { provider: "openai", revision, baseUrl });
    expect(await save("https://10.0.0.1/v1")).toMatchObject({ code: "invalid_url" });
    expect(await save(OWN)).toEqual({ kind: "ok", keyCleared: true });
    expect(await save(OWN)).toMatchObject({ code: "conflict" });
    expect(await t.outcome("byok.key.delete", { provider: "openai", revision })).toMatchObject({
      code: "conflict",
    });
  });

  test("models and aliases: saved together, broadcast; an alias holds its model on", async () => {
    const t = await ready();
    const model = { provider: "anthropic", id: MODEL_ENTRY.id };
    const alias = { name: "fast", provider: "anthropic", model: MODEL_ENTRY.id };
    const { revision } = await t.get();
    const save = { revision, models: [{ ...model, label: "Mine" }], aliases: [alias] };
    const before = t.s.hub.to(CONN_A, "status").length;
    expect(await t.outcome("byok.models.save", save)).toEqual({ kind: "ok" });
    await until(() => t.s.hub.to(CONN_A, "status").length > before);
    const now = await t.get();
    expect(now.aliases).toEqual([alias as ByokResult["aliases"][number]]);
    expect(now.models[0]).toMatchObject({ label: "Mine", status: "active" });
    expect(await t.outcome("byok.models.save", save)).toMatchObject({ code: "conflict" });
    const off = { revision: now.revision, models: [{ ...model, active: false }] };
    expect(await t.outcome("byok.models.save", off)).toEqual({
      kind: "failed",
      code: "alias_in_use",
      subject: "fast",
    });
  });

  test("refresh takes in the provider's list; without a key it says so", async () => {
    const t = await ready();
    expect(await t.outcome("byok.models.refresh", { provider: "openai" })).toEqual({
      kind: "failed",
      code: "no_key",
    });
    await t.s.h.secrets.set("llm:openai", KEY);
    api.answer = () => Response.json({ data: [{ id: "gpt-x", object: "model" }] });
    expect(await t.outcome("byok.models.refresh", { provider: "openai" })).toEqual({
      kind: "ok",
      refreshed: { added: 1, updated: 0, retired: 0 },
    });
    expect((await t.get()).models.at(-1)).toMatchObject({ id: "gpt-x", status: "candidate" });
    api.answer = () => new Response("", { status: 401 });
    expect(await t.outcome("byok.models.refresh", { provider: "openai" })).toMatchObject({
      code: "key_rejected",
    });
  });

  test("a second request while one runs is busy; the first still ends", async () => {
    const t = await ready();
    await t.s.h.secrets.set("llm:openai", KEY);
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    api.answer = async (r) => {
      await held;
      return goodKey(r);
    };
    const first = await t.s.msg(CONN_A, "byok.models.refresh", { provider: "openai" });
    expect(reason(await t.answer("byok.get"))).toBe("busy");
    release();
    await until(() => reply(t.s, CONN_A, first) !== undefined);
    expect(reply(t.s, CONN_A, first)?.kind).toBe("byok.done");
  });

  test("a settings file that does not read: local_error, and why only in the log", async () => {
    const t = await ready();
    writeFileSync(t.s.h.paths.modelsFile, "{");
    expect(await t.outcome("byok.get", {})).toEqual({ kind: "failed", code: "local_error" });
    expect((await t.answer("byok.get")).kind).toBe("byok.done");
  });
});
