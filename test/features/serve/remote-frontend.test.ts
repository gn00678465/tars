import { describe, expect, test } from "bun:test";
import {
  DELTA_BYTES,
  MESSAGE_BYTES,
  parseServer,
  PROTOCOL_VERSION,
  type FrameToRelay,
  type ServerMessage,
} from "@tars/protocol";
import { Registry } from "../../../src/features/serve/access.ts";
import type { Item } from "../../../src/features/agent/types.ts";
import type { DecideInput } from "../../../src/features/agent/core/engine.ts";
import type { DecideOutcome } from "../../../src/features/agent/approvals.ts";
import {
  broadcast,
  decideApproval,
  linkSend,
  RemoteFrontend,
  type Hub,
} from "../../../src/features/serve/remote-frontend.ts";
import {
  APPROVAL_ID,
  approvalRecord,
  CONN_A,
  CONN_B,
  manualTimers,
  ready,
  testHub,
} from "./fixture.ts";

const CONV = "01a1fd71-be41-71e7-809a-4bb1e56800cc";
const TURN = "01a1fd71-be41-71e7-809a-4bb1e56800dd";
const REQ = "req-1";

function setup() {
  const timers = manualTimers();
  const hub = testHub({ timers });
  ready(hub, CONN_A);
  ready(hub, CONN_B);
  const started: string[] = [];
  const fe = new RemoteFrontend(hub, CONN_A, REQ, (t) => void started.push(t));
  return { timers, hub, fe, started };
}

const start = (fe: RemoteFrontend) =>
  fe.emit({
    type: "turn_start",
    convId: CONV,
    turnId: TURN,
    items: [{ seq: 1, turnId: TURN, step: 0, kind: "user", body: { text: "你好" } } as never],
  });

/** Every message passes the protocol's own parser, as the page would read it. */
const valid = (m: ServerMessage) => parseServer(JSON.stringify(m)).ok;

describe("RemoteFrontend: a turn's stream", () => {
  test("turn_start: started to every ready connection; the origin follows the conversation and gets the user item", () => {
    const { hub, fe, started } = setup();
    start(fe);
    expect(started).toEqual([TURN]);
    for (const conn of [CONN_A, CONN_B])
      expect(hub.to(conn, "turn")[0]).toMatchObject({
        conv: CONV,
        p: { turn: TURN, requestId: REQ, state: "started" },
      });
    expect(hub.registry.get(CONN_A)!.subscribed).toBe(CONV);
    expect(hub.to(CONN_A, "item")[0]).toMatchObject({
      p: { item: { kind: "user", text: "你好" } },
    });
    expect(hub.to(CONN_B, "item")).toEqual([]);
    expect(hub.sent.every((s) => valid(s.m))).toBe(true);
  });

  test("deltas are merged for 80 ms, and flushed before an item", () => {
    const { hub, fe, timers } = setup();
    start(fe);
    fe.emit({ type: "delta", text: "一" });
    fe.emit({ type: "delta", text: "二" });
    expect(hub.to(CONN_A, "delta")).toEqual([]);
    timers.advance(80);
    expect(hub.to(CONN_A, "delta").map((m) => (m.p as { text: string }).text)).toEqual(["一二"]);
    fe.emit({ type: "delta", text: "三" });
    fe.emit({
      type: "item",
      item: {
        seq: 2,
        turnId: TURN,
        step: 1,
        kind: "assistant",
        body: { text: "一二三", state: "complete", native: null },
      } as Item,
    });
    const kinds = hub.to(CONN_A).map((m) => m.kind);
    expect(kinds.slice(-2)).toEqual(["delta", "item"]);
    expect(fe.running).toBe("");
    timers.advance(1000);
    expect(hub.to(CONN_A, "delta")).toHaveLength(2);
  });

  test("a burst over DELTA_BYTES goes at once, in pieces that each fit", () => {
    const { hub, fe } = setup();
    start(fe);
    fe.emit({ type: "delta", text: "中".repeat(DELTA_BYTES) });
    const pieces = hub.to(CONN_A, "delta").map((m) => (m.p as { text: string }).text);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.join("")).toBe("中".repeat(DELTA_BYTES));
    for (const p of pieces) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(DELTA_BYTES);
    expect(hub.sent.every((s) => valid(s.m))).toBe(true);
    expect(fe.running).toHaveLength(DELTA_BYTES);
  });

  test("items and notices go to subscribers only; a connection that opens the conversation starts getting them", () => {
    const { hub, fe } = setup();
    start(fe);
    fe.emit({
      type: "notice",
      code: "context_warn",
      data: { provider: "anthropic", long: "x".repeat(400) },
    });
    expect(hub.to(CONN_B, "notice")).toEqual([]);
    const n = hub.to(CONN_A, "notice")[0]!;
    expect(valid(n)).toBe(true);
    hub.registry.get(CONN_B)!.subscribed = CONV;
    fe.emit({
      type: "item",
      item: {
        seq: 3,
        turnId: TURN,
        step: 1,
        kind: "error",
        body: { code: "provider_error", message: "secret" },
      } as Item,
    });
    expect(hub.to(CONN_B, "item")[0]).toMatchObject({
      p: { item: { kind: "error", code: "provider_error" } },
    });
  });

  test("turn_end: flushed, then the end to everyone, with its state and figures", () => {
    const { hub, fe } = setup();
    start(fe);
    fe.emit({ type: "delta", text: "尾" });
    fe.emit({
      type: "turn_end",
      state: "failed",
      reason: "x".repeat(100),
      data: { provider: "anthropic", spentUsd: 95.2 },
      costUsd: 0.5,
    } as never);
    expect(
      hub
        .to(CONN_A)
        .map((m) => m.kind)
        .slice(-2),
    ).toEqual(["delta", "turn"]);
    const end = hub.to(CONN_B, "turn").at(-1)!;
    expect(end.p).toMatchObject({
      turn: TURN,
      requestId: REQ,
      state: "failed",
      costUsd: 0.5,
      data: { provider: "anthropic", spentUsd: 95.2 },
    });
    expect((end.p as { reason: string }).reason).toHaveLength(64);
    expect(valid(end)).toBe(true);
  });

  test("turn_end: interrupted goes out as it is", () => {
    const { hub, fe } = setup();
    start(fe);
    fe.emit({ type: "turn_end", state: "interrupted", costUsd: 0 } as never);
    expect(hub.to(CONN_B, "turn").at(-1)?.p).toMatchObject({ state: "interrupted" });
  });

  test("approval_resolved goes to every ready connection", () => {
    const { hub, fe } = setup();
    fe.emit({
      type: "approval_resolved",
      approvalId: APPROVAL_ID,
      state: "expired",
      via: "timeout",
      at: 5,
    });
    for (const conn of [CONN_A, CONN_B])
      expect(hub.to(conn, "approval.resolved")[0]!.p).toEqual({
        approvalId: APPROVAL_ID,
        state: "expired",
        via: "timeout",
        at: 5,
      });
  });
});

describe("RemoteFrontend: approvals", () => {
  const decide = (
    decision: "approved" | "denied",
    hash = "a".repeat(64),
    approvalId = APPROVAL_ID,
  ) => ({
    v: PROTOCOL_VERSION as typeof PROTOCOL_VERSION,
    id: `d-${decision}-${hash.slice(0, 2)}`,
    kind: "approval.decide" as const,
    p: { approvalId, decision, hash },
  });

  /** engine.decide's stand-in: records each call and answers `out`. */
  const engineWith = (out: () => DecideOutcome | Promise<DecideOutcome>) => {
    const calls: DecideInput[] = [];
    return {
      calls,
      decide: async (d: DecideInput) => {
        calls.push(d);
        return out();
      },
    };
  };

  test("showApproval: the request to everyone, drawn under its call; push is the notification", async () => {
    const { hub, fe } = setup();
    start(fe);
    await fe.showApproval(approvalRecord());
    for (const conn of [CONN_A, CONN_B]) expect(hub.to(conn, "approval.request")).toHaveLength(1);
    const [sent] = hub.to(CONN_A, "approval.request");
    expect((sent?.p as { approval?: { callId?: string } } | undefined)?.approval?.callId).toBe(
      "call-1",
    );
    expect(fe.phase).toBe("waiting_approval");
    const notified: string[] = [];
    hub.notifier.approval = async (r) => void notified.push(r.id);
    await fe.push(approvalRecord());
    expect(notified).toEqual([APPROVAL_ID]);
  });

  test("each outcome of engine.decide is the reply: ok acks, the rest nack with what decided", async () => {
    const { hub } = setup();
    const outcomes: DecideOutcome[] = [
      { kind: "ok", state: "approved" },
      { kind: "already_decided", state: "denied", at: 5, by: { via: "remote", conn: CONN_B } },
      { kind: "already_decided", state: "expired", at: 5 },
      { kind: "hash_mismatch" },
      { kind: "not_found" },
    ];
    const replies: ServerMessage[] = [];
    for (const out of outcomes) {
      const engine = engineWith(() => out);
      replies.push(await decideApproval(hub, engine, CONN_A, decide("approved")));
      expect(engine.calls).toEqual([
        {
          approvalId: APPROVAL_ID,
          decision: "approved",
          hash: "a".repeat(64),
          via: "remote",
          conn: CONN_A,
        },
      ]);
    }
    expect(replies.map((m) => [m.kind, m.re, m.p])).toEqual([
      ["ack", "d-approved-aa", {}],
      // CONN_B decided it: to CONN_A that is another device (contract 7).
      [
        "nack",
        "d-approved-aa",
        { reason: "already_decided", state: "denied", source: "other_device" },
      ],
      ["nack", "d-approved-aa", { reason: "already_decided", state: "expired" }],
      ["nack", "d-approved-aa", { reason: "hash_mismatch" }],
      ["nack", "d-approved-aa", { reason: "not_found" }],
    ]);
    expect(replies.every(valid)).toBe(true);
  });

  test("the ack waits for engine.decide: it goes out only once the decision is committed", async () => {
    const { hub } = setup();
    let commit!: () => void;
    const committed = new Promise<void>((r) => (commit = r));
    const engine = engineWith(async () => {
      await committed;
      return { kind: "ok", state: "approved" };
    });
    let reply: ServerMessage | undefined;
    const done = decideApproval(hub, engine, CONN_A, decide("approved")).then((m) => (reply = m));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(engine.calls).toHaveLength(1);
    expect(reply).toBeUndefined();
    commit();
    await done;
    expect(reply?.kind).toBe("ack");
  });

  test("an expired login is refused before anything else", async () => {
    const { hub, timers } = setup();
    hub.registry.add({ conn: CONN_B, exp: timers.now() + 10 });
    hub.registry.get(CONN_B)!.hello = true;
    timers.advance(10);
    const engine = engineWith(() => ({ kind: "ok", state: "approved" }));
    const reply = await decideApproval(hub, engine, CONN_B, decide("approved"));
    expect((reply.p as { reason: string }).reason).toBe("auth_expired");
    expect(engine.calls).toEqual([]);
  });

  test("a decision waits for a running notification before it reaches the engine", async () => {
    const { hub } = setup();
    let release!: () => void;
    const busy = new Promise<void>((r) => (release = r));
    (hub.notifier as unknown as { chain: Promise<void> }).chain = busy;
    const engine = engineWith(() => ({ kind: "ok", state: "approved" }));
    const done = decideApproval(hub, engine, CONN_A, decide("approved"));
    await Promise.resolve();
    await Promise.resolve();
    expect(engine.calls).toEqual([]);
    release();
    expect((await done).kind).toBe("ack");
    expect(engine.calls).toHaveLength(1);
  });

  test("approval_resolved of a page's decision says which connection, from the row's decided_conn", () => {
    const timers = manualTimers();
    const hub = testHub({
      timers,
      lookup: { ...testHub({ timers }).lookup, decidedConn: () => CONN_A },
    });
    ready(hub, CONN_A);
    ready(hub, CONN_B);
    const fe = new RemoteFrontend(hub, CONN_A, REQ, () => undefined);
    const resolved = (via: "remote" | "tty" | "restart") =>
      fe.emit({
        type: "approval_resolved",
        approvalId: APPROVAL_ID,
        state: via === "restart" ? "expired" : "approved",
        via,
        at: 1,
      });
    resolved("remote");
    expect(hub.to(CONN_A, "approval.resolved").at(-1)?.p).toMatchObject({ source: "this" });
    expect(hub.to(CONN_B, "approval.resolved").at(-1)?.p).toMatchObject({
      source: "other_device",
    });
    // The terminal's: another device to every page, under the protocol's remote.
    resolved("tty");
    expect(hub.to(CONN_A, "approval.resolved").at(-1)?.p).toMatchObject({
      via: "remote",
      source: "other_device",
    });
    resolved("restart");
    expect(hub.to(CONN_B, "approval.resolved").at(-1)?.p).toEqual({
      approvalId: APPROVAL_ID,
      state: "expired",
      via: "restart",
      at: 1,
    });
    expect(hub.sent.every((x) => valid(x.m))).toBe(true);
  });
});

describe("linkSend: what leaves for a browser", () => {
  const T = 1_800_000_000_000;
  const m = (id: string): ServerMessage => ({
    v: PROTOCOL_VERSION,
    id,
    kind: "ack",
    p: {},
  });

  test("past exp but before the timer drops it: nothing goes out, alone or in a broadcast", () => {
    let now = T;
    // A busy event loop: the expiry timer has not run yet.
    const never = { setTimeout: () => 0, clearTimeout: () => undefined };
    const registry = new Registry(
      never,
      () => now,
      () => undefined,
    );
    registry.add({ conn: CONN_A, exp: T + 1000 });
    const reg = registry.get(CONN_A);
    if (reg !== undefined) reg.hello = true;
    const frames: FrameToRelay[] = [];
    const send = linkSend(registry, (f) => void frames.push(f));
    const hub = { registry, send, newId: () => "x" } as unknown as Hub;
    send(CONN_A, m("before"));
    expect(frames).toEqual([{ t: "msg", to: CONN_A, m: m("before") }]);
    now = T + 1000;
    send(CONN_A, m("after"));
    broadcast(hub, () => m("all"));
    expect(frames).toHaveLength(1);
    expect(registry.ready()).toEqual([]);
  });

  test("a message over MESSAGE_BYTES is not sent", () => {
    const never = { setTimeout: () => 0, clearTimeout: () => undefined };
    const registry = new Registry(
      never,
      () => T,
      () => undefined,
    );
    registry.add({ conn: CONN_A, exp: T + 1000 });
    const frames: FrameToRelay[] = [];
    const big = { ...m("big"), p: { text: "x".repeat(MESSAGE_BYTES) } } as unknown as ServerMessage;
    linkSend(registry, (f) => void frames.push(f))(CONN_A, big);
    expect(frames).toEqual([]);
  });
});

describe("RemoteFrontend: the turn's phase", () => {
  const call = (callId: string, seq: number) =>
    ({
      seq,
      turnId: TURN,
      step: 1,
      kind: "tool_call",
      body: { callId, providerCallId: callId, name: "tars", input: { argv: ["cost"] } },
    }) as Item;
  const result = (callId: string, seq: number) =>
    ({
      seq,
      turnId: TURN,
      step: 1,
      kind: "tool_result",
      body: { callId, status: "done", text: "ok", truncated: false },
    }) as Item;

  test("thinking, replying, a step's scripts until the last result, approval; each once, none after the end", async () => {
    const { hub, fe } = setup();
    start(fe);
    fe.emit({ type: "thinking" });
    fe.emit({ type: "delta", text: "好" });
    fe.emit({ type: "delta", text: "的" });
    fe.emit({ type: "item", item: call("c1", 3) });
    fe.emit({ type: "item", item: call("c2", 4) });
    fe.emit({ type: "item", item: result("c1", 5) });
    await fe.showApproval(approvalRecord());
    fe.emit({
      type: "approval_resolved",
      approvalId: APPROVAL_ID,
      state: "approved",
      via: "remote",
      at: 1,
    });
    fe.emit({ type: "item", item: result("c2", 6) });
    fe.emit({ type: "turn_end", state: "completed", costUsd: 0 } as never);
    fe.emit({ type: "thinking" });
    const phases = hub.to(CONN_A, "turn.phase").map((m) => (m.p as { phase: string }).phase);
    expect(phases).toEqual([
      "thinking",
      "replying",
      "running_script",
      "waiting_approval",
      "running_script",
      "thinking",
    ]);
    expect(fe.phase).toBeUndefined();
    expect(hub.to(CONN_A, "turn.phase").every(valid)).toBe(true);
    // Only who has the conversation open.
    expect(hub.to(CONN_B, "turn.phase")).toEqual([]);
    fe.dispose();
  });
});

describe("RemoteFrontend: a compaction under way", () => {
  test("compact_start sets it, for the conversation's pages; the item, a failure or the turn clears it", () => {
    const { hub, fe } = setup();
    ready(hub, CONN_B, CONV);
    // An existing conversation: dispatch sets it before the turn starts.
    fe.convId = CONV;
    fe.emit({ type: "notice", code: "compact_start" });
    expect(fe.compacting).toBe(true);
    expect(hub.to(CONN_B, "notice").map((m) => (m.p as { code: string }).code)).toEqual([
      "compact_start",
    ]);
    fe.emit({ type: "notice", code: "compact_failed", data: { reason: "bad_request" } });
    expect(fe.compacting).toBe(false);
    fe.emit({ type: "notice", code: "compact_start" });
    start(fe);
    expect(fe.compacting).toBe(false);
  });
});
