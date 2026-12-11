import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import {
  MESSAGE_BYTES,
  parseServer,
  PROTOCOL_VERSION,
  SCRIPT_ACTION,
  type FrameToRelay,
  type ScriptDecideOutcome,
  type ServerMessage,
  utf8Bytes,
} from "@tars/protocol";
import * as fs from "../../../src/core/fs.ts";
import {
  approveShown,
  openReview,
  type GateContext,
} from "../../../src/features/script/approve.ts";
import { loadScript, scriptsLayout } from "../../../src/features/script/library.ts";
import {
  attachReview,
  readSubmission,
  withdrawSubmission,
} from "../../../src/features/script/pending.ts";
import { Dispatch, DROP } from "../../../src/features/serve/dispatch.ts";
import {
  LOCAL_FAILURE,
  REVIEW_TTL_MS,
  ScriptGate,
  type OpenedReview,
} from "../../../src/features/serve/scripts.ts";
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
  /** The review as the page puts it together: a ready one from every part that came, in order. */
  const review = async (conn: string, name = "probe"): Promise<OpenedReview> => {
    const id = await msg(conn, "script.review", { name });
    const m = answer(conn, id);
    if (m?.kind !== "script.review.result") throw new Error(`no review: ${JSON.stringify(m)}`);
    const r = m.p.review;
    if (r.kind !== "ready") return r;
    const parts = hub.to(conn, "text.part").filter((x) => x.re === id);
    const texts = parts.map((x) => (x.kind === "text.part" ? x.p : undefined));
    if (texts.length !== r.parts || texts.some((t, i) => t?.index !== i))
      throw new Error(`parts ${JSON.stringify(texts.map((t) => t?.index))} of ${r.parts}`);
    const { parts: _, ...head } = r;
    return { ...head, text: texts.map((t) => t?.text).join("") };
  };
  /** script.decide runs beside the queue: this waits for its answer. */
  const decide = async (conn: string, p: object): Promise<ScriptDecideOutcome | ServerMessage> => {
    const id = await msg(conn, "script.decide", { action: crypto.randomUUID(), ...p });
    await until(() => answer(conn, id) !== undefined);
    const m = answer(conn, id) as ServerMessage;
    return m.kind === "script.decide.result" ? m.p.outcome : m;
  };
  const state = async (conn: string, action: string, name = "probe") => {
    const id = await msg(conn, "script.state", { name, action });
    const m = answer(conn, id);
    return m?.kind === "script.state.result" ? m.p.state : m;
  };
  const approveWith = (conn: string, digest: string, typed = "probe", action?: string) =>
    decide(conn, {
      decision: "approve",
      name: "probe",
      digest,
      typed,
      ...(action === undefined ? {} : { action }),
    });
  /** Approving the submission as it is now, the way the page does, under `action`. */
  const approveAs = async (conn: string, action: string) => {
    const shown = await review(conn);
    if (shown.kind !== "ready") throw new Error(`not ready: ${JSON.stringify(shown)}`);
    return approveWith(conn, shown.digest, "probe", action);
  };
  /** tars serve started again on the same data: a new gate that settles what the last one left. */
  const restarted = async () => {
    const gate3 = new ScriptGate({ scriptsDir, gate: () => gate, now: timers.now, log });
    await gate3.recover();
    return gate3;
  };
  const decisionFile = (action: string) => join(scriptsDir, "decisions", `${action}.json`);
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
    approveAs,
    restarted,
    decisionFile,
    library,
    allValid,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;
const realWrite = fs.writeFileAtomic;
const realSymlink = fs.ensureSymlink;

/** Whose decision the approval.json of `version` names now. */
const approvalAction = (scriptsDir: string, version: string) =>
  JSON.parse(
    readFileSync(join(scriptsDir, "library/probe/versions", version, "approval.json"), "utf8"),
  ).gate3.via.action;

const isRecordOf = (s: Setup, action: string, kind: string, path: string, data: unknown) =>
  path === s.decisionFile(action) && String(data).includes(`"kind":"${kind}"`);

/** The write of `action`'s `kind` record fails, as on a full disk. */
const failWrite = (s: Setup, action: string, kind: string) =>
  spyOn(fs, "writeFileAtomic").mockImplementation(async (path, data, mode) => {
    if (isRecordOf(s, action, kind, path, data)) throw new Error("ENOSPC");
    return realWrite(path, data, mode);
  });

/** A step that never finishes, as when tars serve is killed there; reached once it was called. */
function held(spy: { mockRestore(): void }, state: { reached: boolean }) {
  return {
    get reached() {
      return state.reached;
    },
    restore: () => spy.mockRestore(),
  };
}

const holdWrite = (s: Setup, action: string, kind: string) => {
  const state = { reached: false };
  const spy = spyOn(fs, "writeFileAtomic").mockImplementation(async (path, data, mode) => {
    if (!isRecordOf(s, action, kind, path, data)) return realWrite(path, data, mode);
    state.reached = true;
    return new Promise<void>(() => undefined);
  });
  return held(spy, state);
};

const holdCurrent = (scriptsDir: string) => {
  const state = { reached: false };
  const spy = spyOn(fs, "ensureSymlink").mockImplementation(async (target, path) => {
    if (path !== join(scriptsDir, "library/probe/current")) return realSymlink(target, path);
    state.reached = true;
    return new Promise<void>(() => undefined);
  });
  return held(spy, state);
};

const ready = (r: OpenedReview) => {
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
    expect(record.gate3.via).toEqual({
      kind: "web",
      conn: CONN_A,
      action: expect.stringMatching(SCRIPT_ACTION),
      country: "TW",
      ua: "Firefox",
    });
    await until(() => s.hub.to(CONN_B, "status").length === 2);
    expect(s.hub.to(CONN_B, "status")[1]?.p).toMatchObject({ scriptsAwaiting: 0 });
    expect(s.log.lines.filter((l) => l.event === "script_gate3").map((l) => l.fields)).toEqual([
      { script: "probe", connId: expect.any(String), state: "open" },
      { script: "probe", connId: expect.any(String), state: "approved" },
    ]);
    s.allValid();
  });

  test("a review over one message goes in parts that each fit one; the page puts back the terminal's text and approves it", async () => {
    const s = await setup();
    const line = (i: number) =>
      `# {"dataset": "price", "名稱": "台積電", "收盤": 1234.5, "路徑": "C:\\\\data"} 第 ${i} 行`;
    const body = `${Array.from({ length: 6_000 }, (_, i) => line(i)).join("\n")}\nprint('big')`;
    const submission = await submitted(s.scriptsDir, plainScript("probe", body));
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    const shown = ready(await s.review(CONN_A));
    const terminal = await openReview("probe", s.gate);
    expect(terminal.kind === "review" && terminal.text).toBe(shown.text);
    expect(utf8Bytes(JSON.stringify(shown.text))).toBeGreaterThan(400_000);
    const parts = s.hub.to(CONN_A, "text.part");
    expect(parts.length).toBeGreaterThan(1);
    for (const m of parts) expect(utf8Bytes(JSON.stringify(m))).toBeLessThanOrEqual(MESSAGE_BYTES);
    expect(s.hub.to(CONN_B, "text.part")).toEqual([]);
    expect(await s.approveWith(CONN_A, shown.digest)).toMatchObject({
      kind: "approved",
      version: submission.version,
    });
    s.allValid();
  });

  test("a page that lost a decision's answer asks about that decision: approving while it runs, then the version it installed", async () => {
    const s = await setup();
    const submission = await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    const action = crypto.randomUUID();
    expect(await s.state(CONN_A, action)).toEqual({ kind: "unknown" });
    const shown = ready(await s.review(CONN_A));
    const id = await s.msg(CONN_A, "script.decide", {
      decision: "approve",
      name: "probe",
      action,
      digest: shown.digest,
      typed: "probe",
    });
    expect(await s.state(CONN_A, action)).toEqual({ kind: "approving" });
    await until(() => s.hub.to(CONN_A).some((m) => m.re === id));
    expect(await s.state(CONN_A, action)).toEqual({
      kind: "approved",
      version: submission.version,
      current: submission.version,
    });
    s.allValid();
  });

  test("approved, then another version approved, then the first submitted again: that first decision still reads as installed (#385)", async () => {
    const s = await setup();
    const first = await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    const a = crypto.randomUUID();
    expect(await s.approveAs(CONN_A, a)).toMatchObject({ kind: "approved" });
    const second = await submitted(s.scriptsDir, V2);
    const b = crypto.randomUUID();
    expect(await s.approveAs(CONN_A, b)).toMatchObject({ kind: "approved" });
    expect((await submitted(s.scriptsDir, V1)).version).toBe(first.version);
    // A new connection, as after a reconnect: the same owner asks about the decision it lost.
    await s.ready(CONN_B);
    expect(await s.state(CONN_B, a)).toEqual({
      kind: "approved",
      version: first.version,
      current: second.version,
    });
    expect(await s.state(CONN_B, b)).toEqual({
      kind: "approved",
      version: second.version,
      current: second.version,
    });
    s.allValid();
  });

  test("a decision that installed nothing reads as what it answered; an action asked about under another name is unknown", async () => {
    const s = await setup();
    await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    const no = crypto.randomUUID();
    ready(await s.review(CONN_A));
    await s.decide(CONN_A, { decision: "decline", name: "probe", action: no });
    expect(await s.state(CONN_A, no)).toEqual({
      kind: "not-approved",
      outcome: { kind: "declined", reason: "declined" },
    });
    const stale = crypto.randomUUID();
    await s.approveWith(CONN_A, "f".repeat(64), "probe", stale);
    expect(await s.state(CONN_A, stale)).toEqual({
      kind: "not-approved",
      outcome: { kind: "expired" },
    });
    expect(await s.state(CONN_A, no, "other")).toEqual({ kind: "unknown" });
    expect(s.library()).toBe(false);
    s.allValid();
  });

  test("the same action sent again decides nothing: it answers repeated and the first approval stands", async () => {
    const s = await setup();
    const submission = await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    const action = crypto.randomUUID();
    expect(await s.approveAs(CONN_A, action)).toMatchObject({ kind: "approved" });
    const approval = join(
      s.scriptsDir,
      "library/probe/versions",
      submission.version,
      "approval.json",
    );
    const before = readFileSync(approval, "utf8");
    const newer = await submitted(s.scriptsDir, V2);
    expect(await s.approveAs(CONN_A, action)).toEqual({ kind: "repeated" });
    expect(await s.decide(CONN_A, { decision: "decline", name: "probe", action })).toEqual({
      kind: "repeated",
    });
    expect(await readSubmission(s.scriptsDir, "probe")).toEqual(newer);
    expect(existsSync(join(s.scriptsDir, "library/probe/versions", newer.version))).toBe(false);
    expect(readFileSync(approval, "utf8")).toBe(before);
    expect(
      s.log.lines.filter((l) => l.event === "script_gate3" && l.fields.state === "approved"),
    ).toHaveLength(1);
    expect(await s.state(CONN_A, action)).toEqual({
      kind: "approved",
      version: submission.version,
      current: submission.version,
    });
    s.allValid();
  });

  test("after tars serve starts again, a decision it finished still reads as it ended", async () => {
    const s = await setup();
    const submission = await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    const action = crypto.randomUUID();
    await s.approveAs(CONN_A, action);
    const gate3 = await s.restarted();
    expect(await gate3.state("probe", action)).toEqual({
      kind: "approved",
      version: submission.version,
      current: submission.version,
    });
  });

  test("tars serve stopped during an approval: before its commit it is interrupted, after it the version is or becomes current", async () => {
    // Each point holds the write there forever, as a killed process would; a new gate on the same
    // data is the next tars serve.
    const points = [
      { at: "commit", write: "committed", approved: false },
      { at: "current", write: "", approved: true },
      { at: "outcome", write: "approved", approved: true },
    ] as const;
    for (const point of points) {
      const s = await setup();
      const first = await submitted(s.scriptsDir, V1);
      await s.ready(CONN_A);
      await s.approveAs(CONN_A, crypto.randomUUID());
      const second = await submitted(s.scriptsDir, V2);
      const action = crypto.randomUUID();
      const held =
        point.at === "current" ? holdCurrent(s.scriptsDir) : holdWrite(s, action, point.write);
      const shown = ready(await s.review(CONN_A));
      await s.msg(CONN_A, "script.decide", {
        decision: "approve",
        name: "probe",
        action,
        digest: shown.digest,
        typed: "probe",
      });
      await until(() => held.reached);
      held.restore();
      const gate3 = await s.restarted();
      const version = point.approved ? second.version : first.version;
      expect(await gate3.state("probe", action)).toEqual(
        point.approved
          ? { kind: "approved", version, current: version }
          : { kind: "not-approved", outcome: { kind: "interrupted" } },
      );
      expect((await loadScript(scriptsLayout(s.scriptsDir), "probe")).version).toBe(version);
      // The version installed before the commit carries this action in its approval.json; the
      // record, not that file, says what the decision did.
      expect(approvalAction(s.scriptsDir, second.version)).toBe(action);
    }
  });

  test("tars serve stopped after its commit: what is done to the library before it starts again decides whether the approval finishes (#400)", async () => {
    // Each case runs while tars serve is down, after the commit and before `current` moved.
    const cases = [
      { done: "the submission was withdrawn", approved: true },
      { done: "the installed version lost its script.py", approved: false },
      {
        done: "the installed version became a link to a copy outside the library",
        approved: false,
      },
      { done: "another version was approved", approved: false },
    ] as const;
    for (const c of cases) {
      const s = await setup();
      const first = await submitted(s.scriptsDir, V1);
      await s.ready(CONN_A);
      await s.approveAs(CONN_A, crypto.randomUUID());
      const second = await submitted(s.scriptsDir, V2);
      const action = crypto.randomUUID();
      const held = holdCurrent(s.scriptsDir);
      const shown = ready(await s.review(CONN_A));
      await s.msg(CONN_A, "script.decide", {
        decision: "approve",
        name: "probe",
        action,
        digest: shown.digest,
        typed: "probe",
      });
      await until(() => held.reached);
      held.restore();
      let current = c.approved ? second.version : first.version;
      if (c.done === "the submission was withdrawn")
        await withdrawSubmission(s.scriptsDir, "probe");
      if (c.done === "the installed version lost its script.py")
        rmSync(join(s.scriptsDir, "library/probe/versions", second.version, "script.py"));
      if (c.done === "the installed version became a link to a copy outside the library") {
        const installed = join(s.scriptsDir, "library/probe/versions", second.version);
        const copy = join(s.h.paths.data, "copy");
        cpSync(installed, copy, { recursive: true });
        rmSync(installed, { recursive: true });
        symlinkSync(copy, installed);
      }
      if (c.done === "another version was approved") {
        const third = await submitted(s.scriptsDir, plainScript("probe", "print('v3')"));
        const opened = await openReview("probe", s.gate);
        if (opened.kind !== "review") throw new Error(opened.kind);
        const via = { kind: "terminal" } as const;
        await approveShown("probe", { digest: opened.digest, typed: "probe", via }, s.gate, () =>
          Promise.resolve(),
        );
        current = third.version;
      }
      const gate3 = await s.restarted();
      expect(await gate3.state("probe", action)).toEqual(
        c.approved
          ? { kind: "approved", version: second.version, current }
          : { kind: "not-approved", outcome: { kind: "interrupted" } },
      );
      expect((await loadScript(scriptsLayout(s.scriptsDir), "probe")).version).toBe(current);
    }
  });

  test("an approval whose last write failed still reads as approved after later approvals rewrote its version's approval.json and tars serve started again (#392)", async () => {
    const s = await setup();
    const first = await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    const a = crypto.randomUUID();
    const failing = failWrite(s, a, "approved");
    expect(await s.approveAs(CONN_A, a)).toMatchObject({ kind: "approved" });
    failing.mockRestore();
    expect(JSON.parse(readFileSync(s.decisionFile(a), "utf8"))).toEqual({
      kind: "committed",
      name: "probe",
      version: first.version,
      replaced: null,
    });
    await submitted(s.scriptsDir, V2);
    expect(await s.approveAs(CONN_A, crypto.randomUUID())).toMatchObject({ kind: "approved" });
    await submitted(s.scriptsDir, V1);
    const again = crypto.randomUUID();
    expect(await s.approveAs(CONN_A, again)).toMatchObject({ kind: "approved", reused: true });
    expect(approvalAction(s.scriptsDir, first.version)).toBe(again);
    const gate3 = await s.restarted();
    expect(await gate3.state("probe", a)).toEqual({
      kind: "approved",
      version: first.version,
      current: first.version,
    });
  });

  test("an approval whose last write failed is recorded before a later approval moves current, and reads as approved after tars serve starts again (#408)", async () => {
    const s = await setup();
    const first = await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    const a = crypto.randomUUID();
    const failing = failWrite(s, a, "approved");
    expect(await s.approveAs(CONN_A, a)).toMatchObject({ kind: "approved" });
    failing.mockRestore();
    const second = await submitted(s.scriptsDir, V2);
    expect(await s.approveAs(CONN_A, crypto.randomUUID())).toMatchObject({ kind: "approved" });
    const gate3 = await s.restarted();
    expect(await gate3.state("probe", a)).toEqual({
      kind: "approved",
      version: first.version,
      current: second.version,
    });
  });

  test("while that record still cannot be written, a later approval fails as a whole and current stays (#408)", async () => {
    const s = await setup();
    const first = await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    const a = crypto.randomUUID();
    const failing = failWrite(s, a, "approved");
    await s.approveAs(CONN_A, a);
    const second = await submitted(s.scriptsDir, V2);
    expect(await s.approveAs(CONN_A, crypto.randomUUID())).toEqual({
      kind: "refused",
      message: LOCAL_FAILURE,
    });
    failing.mockRestore();
    expect((await loadScript(scriptsLayout(s.scriptsDir), "probe")).version).toBe(first.version);
    expect(await readSubmission(s.scriptsDir, "probe")).toEqual(second);
    expect(await s.approveAs(CONN_A, crypto.randomUUID())).toMatchObject({
      kind: "approved",
      version: second.version,
    });
    expect(await (await s.restarted()).state("probe", a)).toEqual({
      kind: "approved",
      version: first.version,
      current: second.version,
    });
  });

  test("an approval whose last write failed reads as approved after the terminal moved current, as long as the same tars serve answers", async () => {
    const s = await setup();
    const first = await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    const a = crypto.randomUUID();
    const failing = failWrite(s, a, "approved");
    await s.approveAs(CONN_A, a);
    failing.mockRestore();
    const second = await submitted(s.scriptsDir, V2);
    const opened = await openReview("probe", s.gate);
    if (opened.kind !== "review") throw new Error(opened.kind);
    const via = { kind: "terminal" } as const;
    await approveShown("probe", { digest: opened.digest, typed: "probe", via }, s.gate, () =>
      Promise.resolve(),
    );
    expect(await s.state(CONN_A, a)).toEqual({
      kind: "approved",
      version: first.version,
      current: second.version,
    });
  });

  test("a state query settling a committed record while a later approval writes it approved leaves it approved (#415)", async () => {
    // The query holds at its first read of the record, then at the read it settles from.
    for (const at of [1, 2]) {
      const s = await setup();
      const first = await submitted(s.scriptsDir, V1);
      await s.ready(CONN_A);
      await s.ready(CONN_B);
      const a = crypto.randomUUID();
      const failing = failWrite(s, a, "approved");
      await s.approveAs(CONN_A, a);
      failing.mockRestore();
      const second = await submitted(s.scriptsDir, V2);
      const realRead = fsp.readFile;
      let reads = 0;
      let release: () => void = () => undefined;
      const barrier = new Promise<void>((r) => {
        release = r;
      });
      const reading = spyOn(fsp, "readFile").mockImplementation((async (...args: unknown[]) => {
        const text = await (realRead as (...a: unknown[]) => Promise<unknown>)(...args);
        if (args[0] === s.decisionFile(a) && ++reads === at) await barrier;
        return text;
      }) as typeof fsp.readFile);
      try {
        const state = s.state(CONN_B, a);
        await until(() => reads === at);
        const later = s.approveAs(CONN_A, crypto.randomUUID());
        // Without the queue, the later approval finishes while the query holds.
        await Promise.race([later, Bun.sleep(1000)]);
        release();
        expect(await later).toMatchObject({ kind: "approved", version: second.version });
        expect(await state).toMatchObject({ kind: "approved", version: first.version });
        expect(await (await s.restarted()).state("probe", a)).toEqual({
          kind: "approved",
          version: first.version,
          current: second.version,
        });
      } finally {
        release();
        reading.mockRestore();
      }
    }
  });

  test("an approval whose commit cannot be written fails as a whole: nothing goes live and the page is told", async () => {
    const s = await setup();
    const first = await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    await s.approveAs(CONN_A, crypto.randomUUID());
    const second = await submitted(s.scriptsDir, V2);
    const b = crypto.randomUUID();
    const failing = failWrite(s, b, "committed");
    expect(await s.approveAs(CONN_A, b)).toEqual({ kind: "refused", message: LOCAL_FAILURE });
    failing.mockRestore();
    expect((await loadScript(scriptsLayout(s.scriptsDir), "probe")).version).toBe(first.version);
    expect(await readSubmission(s.scriptsDir, "probe")).toEqual(second);
    const failed = {
      kind: "not-approved",
      outcome: { kind: "refused", message: LOCAL_FAILURE },
    } as const;
    expect(await s.state(CONN_A, b)).toEqual(failed);
    expect(await (await s.restarted()).state("probe", b)).toEqual(failed);
  });

  test("a second approval while one runs is busy, even before the first wrote anything (#393)", async () => {
    const s = await setup();
    const submission = await submitted(s.scriptsDir, V1);
    await s.ready(CONN_A);
    await s.ready(CONN_B);
    const a = ready(await s.review(CONN_A));
    const b = ready(await s.review(CONN_B));
    const approve = (conn: string, action: string, digest: string) =>
      s.msg(conn, "script.decide", {
        decision: "approve",
        name: "probe",
        action,
        digest,
        typed: "probe",
      });
    const actionA = crypto.randomUUID();
    const actionB = crypto.randomUUID();
    const firstId = await approve(CONN_A, actionA, a.digest);
    const secondId = await approve(CONN_B, actionB, b.digest);
    expect(s.hub.to(CONN_B).find((m) => m.re === secondId)).toMatchObject({
      kind: "nack",
      p: { reason: "busy" },
    });
    await until(() => s.hub.to(CONN_A).some((m) => m.re === firstId));
    expect(s.hub.to(CONN_A).find((m) => m.re === firstId)?.p).toMatchObject({
      outcome: { kind: "approved", version: submission.version },
    });
    expect(approvalAction(s.scriptsDir, submission.version)).toBe(actionA);
    expect(await s.state(CONN_B, actionB)).toEqual({ kind: "unknown" });
    expect(readdirSync(join(s.scriptsDir, "decisions"))).toEqual([`${actionA}.json`]);
  });

  test("the gate itself answers a second approval busy, whoever calls it (#393)", async () => {
    const s = await setup();
    const submission = await submitted(s.scriptsDir, V1);
    const gate3 = await s.restarted();
    const a = ready(await gate3.review(CONN_A, "probe"));
    const b = ready(await gate3.review(CONN_B, "probe"));
    const approve = (conn: string, digest: string) =>
      gate3.decide(
        { conn, exp: Number.POSITIVE_INFINITY, hello: true },
        {
          decision: "approve",
          name: "probe",
          action: crypto.randomUUID(),
          digest,
          typed: "probe",
        },
      );
    const first = approve(CONN_A, a.digest);
    expect(approve(CONN_B, b.digest)).toBe("busy");
    expect(await first).toMatchObject({ kind: "approved", version: submission.version });
    const after = approve(CONN_B, b.digest);
    expect(after).not.toBe("busy");
    // Decided, not busy: the submission it showed went into the library with the first.
    expect(await after).toMatchObject({ kind: "refused" });
  });

  test("decision records are readable by the owner only, whatever the umask", async () => {
    for (const mask of [0, 0o022]) {
      const before = process.umask(mask);
      try {
        const s = await setup();
        await submitted(s.scriptsDir, V1);
        await s.ready(CONN_A);
        // A directory an earlier build made with the default mode is narrowed too.
        mkdirSync(join(s.scriptsDir, "decisions"), { mode: 0o755 });
        const yes = crypto.randomUUID();
        await s.approveAs(CONN_A, yes);
        await submitted(s.scriptsDir, V2);
        const no = crypto.randomUUID();
        await s.decide(CONN_A, { decision: "decline", name: "probe", action: no });
        expect(statSync(join(s.scriptsDir, "decisions")).mode & 0o777).toBe(0o700);
        for (const action of [yes, no])
          expect(statSync(s.decisionFile(action)).mode & 0o777).toBe(0o600);
      } finally {
        process.umask(before);
      }
    }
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
      action: crypto.randomUUID(),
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
