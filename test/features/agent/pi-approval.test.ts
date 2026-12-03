// Approvals on Pi (contract 7): the gate, the signal outbox, the card's notifications, abort.
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as approvals from "../../../src/features/agent/approvals.ts";
import type { Frontend } from "../../../src/features/agent/frontend.ts";
import {
  ApprovalWake,
  createApprovalBus,
  NOTIFY_WAITS_MS,
} from "../../../src/features/agent/core/gate.ts";
import { createLog } from "../../../src/features/agent/log.ts";
import * as store from "../../../src/features/agent/store.ts";
import { classify } from "../../../src/features/agent/tars-tool.ts";
import type { FrontendEvent } from "../../../src/features/agent/frontend.ts";
import type { ApprovalRecord } from "../../../src/features/agent/types.ts";
import { tarsCall, text } from "../../fakes/anthropic.ts";
import {
  addScript,
  all,
  ended,
  piHarness,
  runArgv,
  toolResults,
  until,
  type PiHarness,
  type PiHarnessOptions,
} from "./pi-fixture.ts";

const harnesses: PiHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.stop();
});
async function harness(opts: PiHarnessOptions = {}): Promise<PiHarness> {
  const h = await piHarness(opts);
  harnesses.push(h);
  addScript(h, "push", "external-write");
  return h;
}

/** A turn whose model asks to run push; resolves once its card is shown. */
async function waitingCard(h: PiHarness, signal?: AbortSignal) {
  h.fake.reply(tarsCall("tu1", runArgv("push")), text("after"));
  const turn = h.turn("推播", {}, signal);
  void turn.catch(() => undefined);
  await until(() => h.frontend.shown.length === 1, "the card");
  const card = h.frontend.shown[0] as ApprovalRecord;
  return { turn, card };
}
const decide = (h: PiHarness, card: ApprovalRecord, decision: "approved" | "denied" = "approved") =>
  h.engine.decide({ approvalId: card.id, decision, hash: card.hash, via: "tty" });
const approvalRows = (h: PiHarness) =>
  all<{
    state: string;
    decided_via: string | null;
    created_at: number;
    expires_at: number;
    signal_result: string | null;
  }>(h.db, "SELECT state, decided_via, created_at, expires_at, signal_result FROM approvals");

describe("T3 abort while a card waits", () => {
  test("T3 the tool never runs, the card is cancelled, the next message works", async () => {
    const h = await harness();
    const controller = new AbortController();
    const { turn, card } = await waitingCard(h, controller.signal);
    const requests = h.fake.messages().length;
    controller.abort();
    const out = ended(await turn);
    expect(out.state).toBe("aborted");
    expect(h.runs).toHaveLength(0);
    expect(approvals.get(h.db, card.id)?.state).toBe("cancelled");
    expect(all(h.db, "SELECT state FROM tool_calls")).toEqual([{ state: "cancelled" }]);
    expect(h.frontend.events).toContainEqual(
      expect.objectContaining({
        type: "approval_resolved",
        approvalId: card.id,
        state: "cancelled",
      }),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(h.fake.messages()).toHaveLength(requests);

    // A second abort changes nothing.
    const before = all(
      h.db,
      "SELECT id, state FROM turns UNION ALL SELECT id, state FROM approvals",
    );
    await h.engine.abort(out.convId);
    expect(
      all(h.db, "SELECT id, state FROM turns UNION ALL SELECT id, state FROM approvals"),
    ).toEqual(before);

    h.fake.reply(text("ok"));
    expect(ended(await h.turn("next", { convId: out.convId })).state).toBe("completed");
    expect(h.runs).toHaveLength(0);
  });
});

describe("T3b abort while the model answers", () => {
  test("T3b the turn is aborted and no request follows", async () => {
    const h = await harness();
    h.fake.reply({ kind: "hang" });
    const controller = new AbortController();
    const turn = h.turn("hi", {}, controller.signal);
    await until(() => h.fake.messages().length === 1, "the request");
    controller.abort();
    const out = ended(await turn);
    expect(out.state).toBe("aborted");
    await new Promise((r) => setTimeout(r, 50));
    expect(h.fake.messages()).toHaveLength(1);
    expect(all(h.db, "SELECT state FROM turns")).toEqual([{ state: "aborted" }]);
  });
});

describe("T8 the signal outbox", () => {
  test("T8(a) a signal that throws is sent again; the tool runs once before the card expires", async () => {
    let calls = 0;
    const h = await harness({
      engine: {
        signal: async (send) => {
          calls++;
          if (calls === 1) throw new Error("signal down");
          return send();
        },
      },
    });
    const ranAt: number[] = [];
    h.runTars = async () => {
      ranAt.push(h.clock.now().getTime());
      return { exit: 0, stdout: "ok\n", stderr: "", truncated: false } as never;
    };
    const { turn, card } = await waitingCard(h);
    expect(await decide(h, card)).toEqual({ kind: "ok", state: "approved" });
    expect(approvalRows(h)[0]?.signal_result).toBeNull();
    expect(h.log().map((l) => l.event)).toContain("approval_signal_failed");
    await h.timers.advance(1000);
    const out = ended(await turn);
    expect(out.state).toBe("completed");
    expect(h.runs).toHaveLength(1);
    expect(ranAt[0] as number).toBeLessThan(card.expiresAt);
    expect(approvalRows(h)[0]?.signal_result).toBe("delivered");
  });

  test("T8(c) a closed task: logged, the approval stays as decided", async () => {
    const h = await harness({ engine: { signal: async () => "closed" } });
    const { turn, card } = await waitingCard(h);
    expect(await decide(h, card)).toEqual({ kind: "ok", state: "approved" });
    expect(approvals.get(h.db, card.id)?.state).toBe("approved");
    expect(approvalRows(h)[0]?.signal_result).toBe("closed");
    expect(h.log()).toContainEqual(
      expect.objectContaining({
        event: "approval_signal",
        approval: card.id,
        signalResult: "closed",
      }),
    );
    // The gate sleeps on; an abort ends the turn without the tool.
    await h.engine.abort(all<{ id: string }>(h.db, "SELECT id FROM conversations")[0]?.id ?? "");
    expect(ended(await turn).state).toBe("aborted");
    expect(h.runs).toHaveLength(0);
  });
});

describe("T9 the gate runs again on every wake", () => {
  // Pi will not park a task again on a key that already woke it (invalid_park), so tars signals
  // only a decided card: every wake after the first finds the decision and does not sleep.
  test("T9 repeated signals leave one call, one card, one show, one push and one run", async () => {
    const h = await harness();
    const { turn, card } = await waitingCard(h);
    const taskId = all<{ pi_task_id: number }>(h.db, "SELECT pi_task_id FROM tool_calls")[0]
      ?.pi_task_id;
    expect(await decide(h, card)).toEqual({ kind: "ok", state: "approved" });
    const results: string[] = [];
    for (let i = 0; i < 3; i++)
      results.push(await h.engine.harness().signal(taskId as never, ApprovalWake, card.id, {}, BG));
    const out = ended(await turn);
    expect(out.state).toBe("completed");
    expect(results.every((r) => r !== "delivered")).toBe(true);
    expect(all(h.db, "SELECT COUNT(*) AS n FROM tool_calls")).toEqual([{ n: 1 }]);
    expect(all(h.db, "SELECT COUNT(*) AS n FROM approvals")).toEqual([{ n: 1 }]);
    expect(h.frontend.shown).toHaveLength(1);
    expect(h.frontend.pushed).toHaveLength(1);
    expect(h.runs).toHaveLength(1);
    expect(toolResults(h.db, out.convId)[0]?.status).toBe("done");
  });

  test("T9 a second gate run on the same call writes no second row", async () => {
    const h = await harness();
    const { card } = await waitingCard(h);
    // The rows the gate wrote once; a second gate run on the same call (as after a registry
    // change) goes through ON CONFLICT and createOnce's lookup.
    const before = all(
      h.db,
      "SELECT id, state FROM tool_calls UNION ALL SELECT id, state FROM approvals",
    );
    store.receiveToolCall(h.db, {
      id: card.toolCallId,
      turnId: "x",
      convId: card.convId,
      step: 1,
      providerCallId: "tu1",
      name: "tars",
      input: {},
      piTaskId: 1,
      now: 0,
    });
    const again = approvals.createOnce(h.db, {
      toolCallId: card.toolCallId,
      convId: card.convId,
      fields: card.fields,
      now: 1,
      timeoutS: 600,
    });
    expect(again.id).toBe(card.id);
    expect(
      all(h.db, "SELECT id, state FROM tool_calls UNION ALL SELECT id, state FROM approvals"),
    ).toEqual(before);
    await h.engine.abort(card.convId);
  });
});

describe("T11 an approval nobody answers", () => {
  test("T11 the gate wakes at expires_at: expired by timeout, the tool never runs", async () => {
    const h = await harness();
    const { turn, card } = await waitingCard(h);
    const [row] = approvalRows(h);
    expect((row?.expires_at as number) - (row?.created_at as number)).toBe(600_000);
    await h.timers.advance(599_000);
    expect(approvals.get(h.db, card.id)?.state).toBe("pending");
    await h.timers.advance(1000);
    // Bounded: a gate that never wakes fails here, its turn aborted before stop() closes Pi.
    const woke = await Promise.race([turn, Bun.sleep(1000).then(() => undefined)]);
    if (woke === undefined) {
      await h.engine.abort(card.convId);
      await turn.catch(() => undefined);
    }
    expect(woke, "the gate did not wake at expires_at").toBeDefined();
    const out = ended(woke as Awaited<typeof turn>);
    expect(out.state).toBe("completed");
    expect(approvalRows(h)[0]).toMatchObject({ state: "expired", decided_via: "timeout" });
    expect(all(h.db, "SELECT state FROM tool_calls")).toEqual([{ state: "expired" }]);
    expect(h.runs).toHaveLength(0);
    expect(toolResults(h.db, out.convId)[0]).toMatchObject({
      status: "expired",
      text: "核准已過期，沒有執行",
    });
  });
});

// --- The card's notifications, on the bus alone.

interface Bench {
  readonly db: Database;
  readonly frontend: Frontend & { events: FrontendEvent[]; shows: number[]; pushes: number[] };
  show: () => Promise<void>;
  push: () => Promise<void>;
  readonly bus: ReturnType<typeof createApprovalBus>;
  readonly pending: () => number[];
  advance(ms: number): Promise<void>;
  now(): number;
  card(): ApprovalRecord;
  log(): { event: string; [k: string]: unknown }[];
}

async function bench(h: PiHarness): Promise<Bench> {
  let now = 0;
  const queue: { at: number; fire: () => void; live: boolean }[] = [];
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 1));
  };
  const events: FrontendEvent[] = [];
  const b: Bench = {
    db: h.db,
    frontend: {
      via: "remote",
      events,
      shows: [],
      pushes: [],
      emit: (e) => void events.push(e),
      showQuestion: async () => {},
      showApproval: async () => {
        b.frontend.shows.push(now);
        await b.show();
      },
      push: async () => {
        b.frontend.pushes.push(now);
        await b.push();
      },
    },
    show: async () => {},
    push: async () => {},
    bus: undefined as never,
    pending: () => queue.filter((t) => t.live).map((t) => t.at),
    async advance(ms) {
      const end = now + ms;
      await settle();
      for (;;) {
        const next = queue.filter((t) => t.live && t.at <= end).toSorted((x, y) => x.at - y.at)[0];
        if (next === undefined) break;
        next.live = false;
        now = next.at;
        next.fire();
        await settle();
      }
      now = end;
      await settle();
    },
    now: () => now,
    card: () => approvals.get(h.db, cardId) as ApprovalRecord,
    log: h.log,
  };
  const log = createLog(h.paths.agentLog, () => new Date(now));
  Object.assign(b, {
    bus: createApprovalBus({
      deps: {
        db: h.db,
        log,
        setTimer: (ms, fire) => {
          const t = { at: now + ms, fire, live: true };
          queue.push(t);
          return () => void (t.live = false);
        },
      },
      frontendOf: () => b.frontend,
    }),
  });
  // A card on a call of a running turn, as the gate leaves it.
  const convId = store.newId();
  const turnId = store.newId();
  store.createConversation(h.db, {
    id: convId,
    text: "x",
    provider: "anthropic",
    model: "model-a",
    effort: "low",
    now: 0,
  });
  store.beginTurn(h.db, { id: turnId, convId, kind: "chat", effort: null, now: 0 });
  store.receiveToolCall(h.db, {
    id: "1:tu1",
    turnId,
    convId,
    step: 1,
    providerCallId: "tu1",
    name: "tars",
    input: {},
    piTaskId: 1,
    now: 0,
  });
  const c = await classify(runArgv("push"), {
    paths: h.paths,
    hosts: { file: h.paths.configFile, hosts: {} },
    approveCommand: (n) => n,
  });
  if (c.kind !== "approve") throw new Error("push needs an approval");
  const cardId = approvals.createOnce(h.db, {
    toolCallId: "1:tu1",
    convId,
    fields: c.fields,
    now: 0,
    timeoutS: 600,
  }).id;
  await b.advance(0);
  return b;
}

async function benchHarness(): Promise<Bench> {
  const h = await harness({ start: false });
  return bench(h);
}
const decideCard = (b: Bench) =>
  approvals.decideOnce(
    b.db,
    { id: b.card().id, decision: "denied", hash: b.card().hash, via: "tty", now: b.now() },
    () => {},
  );

describe("T10a a notification that comes late", () => {
  test("T10a(1) a card decided before announce runs is neither shown nor pushed", async () => {
    const b = await benchHarness();
    decideCard(b);
    b.bus.announce(b.card().id);
    await b.advance(0);
    expect(b.frontend.shows).toEqual([]);
    expect(b.frontend.pushes).toEqual([]);
  });

  test("T10a(2) decided while the card is being shown: approval_resolved follows it", async () => {
    const b = await benchHarness();
    b.show = async () => void decideCard(b);
    b.bus.announce(b.card().id);
    await b.advance(0);
    expect(b.frontend.shows).toHaveLength(1);
    expect(b.frontend.events).toContainEqual(
      expect.objectContaining({
        type: "approval_resolved",
        approvalId: b.card().id,
        state: "denied",
      }),
    );
  });
});

describe("T10b a notification that fails", () => {
  test("T10b(a) one rejection: idle, sent again at 1000 ms, then no timer", async () => {
    const b = await benchHarness();
    let n = 0;
    b.show = async () => {
      if (n++ === 0) throw new Error("down");
    };
    b.bus.announce(b.card().id);
    await b.advance(0);
    expect(b.bus.state(b.card().id, "show")).toBe("idle");
    await b.advance(1000);
    expect(b.frontend.shows).toEqual([0, 1000]);
    expect(b.bus.state(b.card().id, "show")).toBe("done");
    expect(b.pending()).toEqual([]);
  });

  test("T10b(b) always rejected: four tries at 0, 1000, 6000, 36000 ms, then given up", async () => {
    const b = await benchHarness();
    b.show = async () => {
      throw new Error("down");
    };
    b.bus.announce(b.card().id);
    await b.advance(120_000);
    expect(b.frontend.shows).toEqual([0, NOTIFY_WAITS_MS[0] as number, 6000, 36000]);
    expect(b.bus.state(b.card().id, "show")).toBe("given_up");
    expect(b.log().filter((l) => l.event === "approval_notify_failed")).toHaveLength(1);
    expect(b.pending()).toEqual([]);
    expect(approvals.listPending(b.db).map((r) => r.id)).toContain(b.card().id);
  });

  test("T10b(c) one channel failing does not hold the other", async () => {
    const b = await benchHarness();
    b.push = async () => {
      throw new Error("down");
    };
    b.bus.announce(b.card().id);
    await b.advance(120_000);
    expect(b.frontend.shows).toEqual([0]);
    expect(b.frontend.pushes).toHaveLength(4);

    const c = await benchHarness();
    c.show = async () => {
      throw new Error("down");
    };
    c.bus.announce(c.card().id);
    await c.advance(120_000);
    expect(c.frontend.pushes).toEqual([0]);
    expect(c.frontend.shows).toHaveLength(4);
  });

  test("T10b(d) decided before the retry: nothing more is sent", async () => {
    const b = await benchHarness();
    b.show = async () => {
      throw new Error("down");
    };
    b.bus.announce(b.card().id);
    await b.advance(0);
    decideCard(b);
    await b.advance(1000);
    expect(b.frontend.shows).toEqual([0]);
    expect(b.bus.state(b.card().id, "show")).toBe("done");
  });
});
