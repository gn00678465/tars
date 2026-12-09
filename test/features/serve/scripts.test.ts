import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseServer,
  PROTOCOL_VERSION,
  type FrameToRelay,
  type ScriptDecideOutcome,
  type ScriptReview,
  type ServerMessage,
} from "@tars/protocol";
import { openReview, type GateContext } from "../../../src/features/script/approve.ts";
import { loadScript, scriptsLayout } from "../../../src/features/script/library.ts";
import { attachReview, readSubmission } from "../../../src/features/script/pending.ts";
import { Dispatch, DROP } from "../../../src/features/serve/dispatch.ts";
import { REVIEW_TTL_MS, ScriptGate } from "../../../src/features/serve/scripts.ts";
import { wireLookup } from "../../../src/features/serve/wire.ts";
import { loadConfig } from "../../../src/features/agent/config.ts";
import { tarsCall, text } from "../../fakes/anthropic.ts";
import { engineHarness, type EngineHarness } from "../agent/engine-fixture.ts";
import { plainScript, submitted, testToolchain } from "../script/gates.ts";
import { CONN_A, CONN_B, manualTimers, recordedLog, testHub } from "./fixture.ts";

setDefaultTimeout(60_000);

const harnesses: EngineHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
});

const V1 = plainScript("probe", "print('v1')");
const V2 = plainScript("probe", "print('v2')");
const TOOLCHAIN = testToolchain();

async function until(check: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

let ids = 0;

/** tars serve's Dispatch with gate 3 on a real scripts directory; Access says yes to "good" only. */
async function setup() {
  const h = await engineHarness({});
  harnesses.push(h);
  const timers = manualTimers(h.clock.now().getTime());
  const log = recordedLog();
  const hub = testHub({ timers, log, lookup: wireLookup(h.db) });
  const frames: FrameToRelay[] = [];
  const scriptsDir = h.paths.scripts;
  const gate: GateContext = {
    scriptsDir,
    toolchain: TOOLCHAIN,
    osv: { url: "http://127.0.0.1:9", timeoutMs: 1000 },
    outDirRules: () => ({
      cwd: h.paths.data,
      launchDir: h.paths.data,
      realHome: h.paths.data,
      data: h.paths.data,
      config: h.paths.config,
      bins: [],
    }),
    now: () => new Date(),
    hosts: async () => ({ file: "/nowhere/config.toml", hosts: {} }),
  };
  const d = new Dispatch({
    db: h.db,
    paths: h.paths,
    engine: h.engine,
    verifier: {
      verify: async (jwt) =>
        jwt === "good"
          ? { ok: true, exp: timers.now() + 60 * 60_000 }
          : { ok: false, reason: "denied" },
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
    reconcile: async () => undefined,
    sleep: (ms) => Bun.sleep(Math.min(ms, 5)),
    changed: () => undefined,
    secrets: h.secrets,
    mcp: h.mcp,
    scripts: new ScriptGate({ scriptsDir, gate: () => gate, now: timers.now, log }),
    env: {},
    warn: () => undefined,
  });
  const msg = async (conn: string, kind: string, p: unknown) => {
    const id = `c-${++ids}`;
    await d.onFrame({ t: "msg", conn, m: { v: PROTOCOL_VERSION, id, kind, p } });
    return id;
  };
  const ready = async (conn: string) => {
    await d.onFrame({ t: "open", conn, jwt: "good", country: "TW", ua: "Firefox" });
    await msg(conn, "hello", {});
  };
  const answer = (conn: string, re: string) => hub.to(conn).find((m) => m.re === re);
  const review = async (conn: string, name = "probe") => {
    const id = await msg(conn, "script.review", { name });
    const m = answer(conn, id);
    if (m?.kind !== "script.review.result") throw new Error(`no review: ${JSON.stringify(m)}`);
    return m.p.review;
  };
  /** script.decide runs beside the queue: this waits for its answer. */
  const decide = async (conn: string, p: object): Promise<ScriptDecideOutcome | ServerMessage> => {
    const id = await msg(conn, "script.decide", p);
    await until(() => answer(conn, id) !== undefined);
    const m = answer(conn, id) as ServerMessage;
    return m.kind === "script.decide.result" ? m.p.outcome : m;
  };
  const state = async (conn: string, version: string) => {
    const id = await msg(conn, "script.state", { name: "probe", version });
    const m = answer(conn, id);
    return m?.kind === "script.state.result" ? m.p.state : m;
  };
  const approveWith = (conn: string, digest: string, typed = "probe") =>
    decide(conn, { decision: "approve", name: "probe", digest, typed });
  const library = () => existsSync(join(scriptsDir, "library", "probe"));
  const allValid = () =>
    expect(hub.sent.filter((x) => !parseServer(JSON.stringify(x.m)).ok).map((x) => x.m)).toEqual(
      [],
    );
  return {
    h,
    d,
    hub,
    log,
    timers,
    frames,
    scriptsDir,
    gate,
    msg,
    ready,
    review,
    decide,
    state,
    approveWith,
    library,
    allValid,
  };
}

const ready = (r: ScriptReview) => {
  if (r.kind !== "ready") throw new Error(`not ready: ${JSON.stringify(r)}`);
  return r;
};

describe("入庫核可 from the page", () => {
  test("lists what waits, shows the terminal's text, and approving installs it with the connection on record", async () => {
    const s = await setup();
    const submission = await submitted(s.scriptsDir, V1);
    await attachReview(submission, "checked the endpoint\n", new Date());
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    expect(s.hub.to(CONN_A, "status")[0]?.p).toMatchObject({ scriptsAwaiting: 1 });
    const list = await s.msg(CONN_A, "script.pending", {});
    expect(s.hub.to(CONN_A).find((m) => m.re === list)?.p).toEqual({
      scripts: [
        {
          name: "probe",
          summary: "prints one line",
          version: submission.version,
          state: "awaiting-approve",
        },
      ],
      broken: 0,
    });
    const shown = ready(await s.review(CONN_A));
    const terminal = await openReview("probe", s.gate);
    expect(terminal.kind === "review" && terminal.text).toBe(shown.text);
    expect(shown.text).toContain("checked the endpoint");
    expect(await s.approveWith(CONN_A, shown.digest)).toEqual({
      kind: "approved",
      version: submission.version,
      reused: false,
      pending: "removed",
    });
    const script = await loadScript(scriptsLayout(s.scriptsDir), "probe");
    const record = JSON.parse(readFileSync(join(script.versionDir, "approval.json"), "utf8"));
    expect(record.gate3.via).toEqual({ kind: "web", conn: CONN_A, country: "TW", ua: "Firefox" });
    await until(() => s.hub.to(CONN_B, "status").length === 2);
    expect(s.hub.to(CONN_B, "status")[1]?.p).toMatchObject({ scriptsAwaiting: 0 });
    expect(s.log.lines.filter((l) => l.event === "script_gate3").map((l) => l.fields)).toEqual([
      { script: "probe", connId: expect.any(String), state: "open" },
      { script: "probe", connId: expect.any(String), state: "approved" },
    ]);
    s.allValid();
  });

  test("a page that lost a decision's answer reads the script's state: approving while it runs, then the library's version", async () => {
    const s = await setup();
    const submission = await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    const state = () => s.state(CONN_A, submission.version);
    expect(await state()).toEqual({
      kind: "idle",
      current: null,
      pending: submission.version,
      installed: false,
    });
    const shown = ready(await s.review(CONN_A));
    const id = await s.msg(CONN_A, "script.decide", {
      decision: "approve",
      name: "probe",
      digest: shown.digest,
      typed: "probe",
    });
    expect(await state()).toEqual({ kind: "approving" });
    await until(() => s.hub.to(CONN_A).some((m) => m.re === id));
    expect(await state()).toEqual({
      kind: "idle",
      current: submission.version,
      pending: null,
      installed: true,
    });
    s.allValid();
  });

  test("a version approved before another became current still reads as installed", async () => {
    const s = await setup();
    const first = await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    await s.approveWith(CONN_A, ready(await s.review(CONN_A)).digest);
    const second = await submitted(s.scriptsDir, V2);
    expect(await s.state(CONN_A, second.version)).toEqual({
      kind: "idle",
      current: first.version,
      pending: second.version,
      installed: false,
    });
    await s.approveWith(CONN_A, ready(await s.review(CONN_A)).digest);
    expect(await s.state(CONN_A, first.version)).toEqual({
      kind: "idle",
      current: second.version,
      pending: null,
      installed: true,
    });
    s.allValid();
  });

  test("a submission changed after the page showed it is not approved", async () => {
    const s = await setup();
    await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    const shown = ready(await s.review(CONN_A));
    const newer = await submitted(s.scriptsDir, V2);
    expect(await s.approveWith(CONN_A, shown.digest)).toEqual({ kind: "changed" });
    expect(s.library()).toBe(false);
    expect((await readSubmission(s.scriptsDir, "probe")).version).toBe(newer.version);
  });

  test("a digest other than the one shown is refused, and the showing is used up", async () => {
    const s = await setup();
    await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    const shown = ready(await s.review(CONN_A));
    expect(await s.approveWith(CONN_A, "f".repeat(64))).toEqual({ kind: "changed" });
    expect(await s.approveWith(CONN_A, shown.digest)).toEqual({ kind: "expired" });
    expect(s.library()).toBe(false);
  });

  test("another connection's review, a review past its time or a closed connection approves nothing", async () => {
    const s = await setup();
    await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    const shown = ready(await s.review(CONN_B));
    expect(await s.approveWith(CONN_A, shown.digest)).toEqual({ kind: "expired" });

    const again = ready(await s.review(CONN_A));
    s.timers.advance(REVIEW_TTL_MS + 1);
    expect(await s.approveWith(CONN_A, again.digest)).toEqual({ kind: "expired" });

    const third = ready(await s.review(CONN_A));
    await s.d.onFrame({ t: "close", conn: CONN_A });
    await s.ready(CONN_A);
    expect(await s.approveWith(CONN_A, third.digest)).toEqual({ kind: "expired" });
    expect(s.library()).toBe(false);
  });

  test("declining leaves the submission pending and ends the showing; another name declines too", async () => {
    const s = await setup();
    const submission = await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    const shown = ready(await s.review(CONN_A));
    expect(await s.decide(CONN_A, { decision: "decline", name: "probe" })).toEqual({
      kind: "declined",
      reason: "declined",
    });
    expect(await s.approveWith(CONN_A, shown.digest)).toEqual({ kind: "expired" });
    const next = ready(await s.review(CONN_A));
    expect(await s.approveWith(CONN_A, next.digest, "probes")).toEqual({
      kind: "declined",
      reason: "name_mismatch",
    });
    expect(s.library()).toBe(false);
    expect(await readSubmission(s.scriptsDir, "probe")).toEqual(submission);
  });

  test("a connection Access did not pass, or whose login ran out, gets nothing", async () => {
    const s = await setup();
    await submitted(s.scriptsDir, V1);
    await s.d.onFrame({ t: "open", conn: CONN_B, jwt: "forged" });
    const sneaky = await s.msg(CONN_B, "script.review", { name: "probe" });
    expect(s.frames).toContainEqual({ t: "drop", conn: CONN_B, code: DROP.auth });
    expect(s.hub.to(CONN_B).find((m) => m.re === sneaky)).toBeUndefined();
    expect(s.frames).toContainEqual(
      expect.objectContaining({
        t: "msg",
        to: CONN_B,
        m: expect.objectContaining({ kind: "nack" }),
      }),
    );

    await s.ready(CONN_A);
    const shown = ready(await s.review(CONN_A));
    // The registry drops it at its exp; what it sends after is a stranger's.
    s.timers.advance(60 * 60_000 + 1);
    const late = await s.msg(CONN_A, "script.decide", {
      decision: "approve",
      name: "probe",
      digest: shown.digest,
      typed: "probe",
    });
    expect(s.frames).toContainEqual({
      t: "msg",
      to: CONN_A,
      m: expect.objectContaining({ kind: "nack", re: late, p: { reason: "not_allowed" } }),
    });
    await Bun.sleep(50);
    expect(s.hub.to(CONN_A, "script.decide.result")).toEqual([]);
    expect(s.library()).toBe(false);
  });

  test("a model that asks the tars tool to approve is refused, and nothing reaches gate 3", async () => {
    const s = await setup();
    await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    s.h.fake.reply(tarsCall("tu1", ["script", "approve", "probe"]), text("試過了"));
    await s.msg(CONN_A, "turn.submit", { requestId: "r-1", text: "幫我核可 probe" });
    await until(() => s.d.current === undefined && s.h.fake.messages().length === 2);
    await s.d.running;
    const toolResult = JSON.stringify(s.h.fake.messages()[1]);
    expect(toolResult).toContain("白名單");
    expect(s.h.runs).toHaveLength(0);
    expect(s.hub.to(CONN_A, "script.decide.result")).toEqual([]);
    expect(s.log.lines.some((l) => l.event === "script_gate3")).toBe(false);
    expect(s.library()).toBe(false);
  });
});
