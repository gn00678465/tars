import {
  DELTA_BYTES,
  MESSAGE_BYTES,
  PROTOCOL_VERSION,
  type ClientMessage,
  type Phase,
  type FrameToRelay,
  type ServerMessage,
} from "@tars/protocol";
import { cutUtf8, utf8Bytes } from "../agent/bytes.ts";
import type { Engine } from "../agent/core/engine.ts";
import type { Frontend, FrontendEvent } from "../agent/frontend.ts";
import type { QuestionRecord } from "../agent/questions.ts";
import type { ApprovalRecord } from "../agent/types.ts";
import type { Registry, Timers } from "./access.ts";
import type { Notifier } from "./notify.ts";
import {
  toWire,
  wireApproval,
  wireBytes,
  wireData,
  wireQuestion,
  type WireLookup,
} from "./wire.ts";

const DELTA_EVERY_MS = 80;

/** What a frontend and dispatch share: who is connected, and how to reach them. */
export interface Hub {
  readonly registry: Registry;
  /** To one connection that is registered and within its login; to any other, nothing. */
  send(conn: string, m: ServerMessage): void;
  newId(): string;
  readonly timers: Timers;
  readonly notifier: Notifier;
  readonly lookup: WireLookup;
}

/**
 * Hub.send over the link. The login is checked on every send: the expiry timer may not have run
 * yet on a busy event loop. Bytes over the message limit would be refused by the relay and the
 * page, so they are not sent either.
 */
export const linkSend =
  (registry: Registry, sendFrame: (f: FrameToRelay) => void): Hub["send"] =>
  (conn, m) => {
    if (!registry.valid(conn) || wireBytes(m) > MESSAGE_BYTES) return;
    sendFrame({ t: "msg", to: conn, m });
  };

type Body<K extends ServerMessage["kind"]> = Extract<ServerMessage, { kind: K }>["p"];

export const message = <K extends ServerMessage["kind"]>(
  hub: Hub,
  kind: K,
  p: Body<K>,
  extra: { conv?: string; re?: string } = {},
) => ({ v: PROTOCOL_VERSION, id: hub.newId(), kind, ...extra, p }) as ServerMessage;

/** A text the answer `re` said comes in parts (part.ts): each part a message of its own. */
export const sendParts = (hub: Hub, conn: string, re: string, parts: readonly string[]) => {
  for (const [index, text] of parts.entries())
    hub.send(conn, message(hub, "text.part", { index, text }, { re }));
};

/** To every connection that said hello. */
export const broadcast = (hub: Hub, m: () => ServerMessage) => {
  for (const r of hub.registry.ready()) hub.send(r.conn, m());
};

type Decide = Extract<ClientMessage, { kind: "approval.decide" }>;

type Source = "this" | "other_device";

/**
 * Contract 7: a decision as one connection sees it, by the connection that made it. Ids change on
 * reconnect, so the same browser after a reconnect reads other_device: the local end cannot tell
 * the two apart. A card that ran out has no source.
 */
export function sourceOf(
  state: string,
  by: { via: string | null; conn?: string | null } | undefined,
  conn: string,
): Source | undefined {
  if (state !== "approved" && state !== "denied") return undefined;
  return by?.via === "remote" && by.conn === conn ? "this" : "other_device";
}

/** The protocol has no terminal or auto: tars chat cannot run beside tars serve (the lock). */
export const wireVia = (via: string | null): "remote" | "timeout" | "abort" | "restart" =>
  via === "timeout" || via === "abort" || via === "restart" ? via : "remote";

/**
 * A browser's decision, whatever turn is running or none: engine.decide's compare-and-set is the
 * only judge (contract 7), so the ack goes out only after it committed.
 */
export async function decideApproval(
  hub: Hub,
  engine: Pick<Engine, "decide">,
  conn: string,
  m: Decide,
): Promise<ServerMessage> {
  const re = { re: m.id };
  if (!hub.registry.valid(conn)) return message(hub, "nack", { reason: "auth_expired" }, re);
  // approved wakes the gate and starts the tool's child, and the script runner is not re-entrant.
  await hub.notifier.idle();
  const out = await engine.decide({
    approvalId: m.p.approvalId,
    decision: m.p.decision,
    hash: m.p.hash,
    via: "remote",
    conn,
    ...(m.p.scope === undefined ? {} : { scope: m.p.scope }),
  });
  switch (out.kind) {
    case "ok":
      return message(hub, "ack", {}, re);
    case "already_decided": {
      const source = sourceOf(out.state, out.by, conn);
      return message(
        hub,
        "nack",
        {
          reason: "already_decided",
          state: out.state,
          ...(source === undefined ? {} : { source }),
        },
        re,
      );
    }
    default:
      return message(hub, "nack", { reason: out.kind }, re);
  }
}

/**
 * The loop's frontend for one turn started from a browser. It only shows a card; the answer comes
 * back as approval.decide through decideApproval.
 */
export class RemoteFrontend implements Frontend {
  readonly via = "remote";
  convId: string | undefined;
  turnId: string | undefined;
  /** The text streamed since the last assistant item, for a snapshot. */
  running = "";
  /** What the turn is doing now, for the status line and a snapshot. */
  phase: Phase | undefined;
  /** A compaction of this conversation is under way, for a snapshot: it has no phase. */
  compacting = false;
  /** After turn_end: the page has cleared its status line, and nothing may bring it back. */
  private ended = false;
  /** A step's calls come all at once, then run one by one: those without a result yet. */
  private readonly openCalls = new Set<string>();
  private pendingDelta = "";
  private deltaTimer: unknown;
  constructor(
    private readonly hub: Hub,
    /** The connection that sent turn.submit; it follows the conversation once it exists. */
    private readonly origin: string,
    private readonly requestId: string,
    private readonly onTurnStart: (turnId: string) => void,
  ) {}

  private subscribed(): string[] {
    return this.hub.registry
      .ready()
      .filter((r) => r.subscribed !== undefined && r.subscribed === this.convId)
      .map((r) => r.conn);
  }

  private toSubscribed(m: () => ServerMessage): void {
    for (const conn of this.subscribed()) this.hub.send(conn, m());
  }

  private conv() {
    return this.convId === undefined ? {} : { conv: this.convId };
  }

  /** Sent when it changes: a turn's phases are few, deltas are many. */
  private setPhase(phase: Phase): void {
    const turn = this.turnId;
    if (turn === undefined || this.ended || this.phase === phase) return;
    this.phase = phase;
    this.toSubscribed(() => message(this.hub, "turn.phase", { turn, phase }, this.conv()));
  }

  emit(e: FrontendEvent): void {
    switch (e.type) {
      case "turn_start": {
        this.convId = e.convId;
        this.turnId = e.turnId;
        this.compacting = false;
        this.running = "";
        this.onTurnStart(e.turnId);
        const startedAt = this.hub.lookup.turnTimes?.(e.turnId)?.startedAt;
        broadcast(this.hub, () =>
          message(
            this.hub,
            "turn",
            {
              turn: e.turnId,
              requestId: this.requestId,
              state: "started",
              ...(startedAt === undefined ? {} : { at: startedAt }),
            },
            this.conv(),
          ),
        );
        const reg = this.hub.registry.get(this.origin);
        if (reg !== undefined) reg.subscribed = e.convId;
        // The loop sends no item for the message the owner typed; another device has not seen it.
        for (const item of e.items) this.item(item);
        // Until the model's first token: waiting on it reads as thinking.
        this.setPhase("thinking");
        return;
      }
      case "delta":
        this.setPhase("replying");
        this.running += e.text;
        this.pendingDelta += e.text;
        if (utf8Bytes(this.pendingDelta) >= DELTA_BYTES) this.flush();
        else this.deltaTimer ??= this.hub.timers.setTimeout(() => this.flush(), DELTA_EVERY_MS);
        return;
      case "thinking":
        this.setPhase("thinking");
        return;
      case "item":
        this.flush();
        if (e.item.kind === "assistant") this.running = "";
        this.item(e.item);
        if (e.item.kind === "compaction") this.compacting = false;
        else if (e.item.kind === "tool_call") {
          this.openCalls.add(e.item.body.callId);
          this.setPhase("running_script");
        } else if (e.item.kind === "tool_result") {
          this.openCalls.delete(e.item.body.callId);
          // The step's last result: the next request, waiting on the model again.
          if (this.openCalls.size === 0) this.setPhase("thinking");
        }
        return;
      case "notice":
        if (e.code === "compact_start") this.compacting = true;
        else if (e.code === "compact_failed" || e.code === "compact_skipped")
          this.compacting = false;
        this.toSubscribed(() =>
          message(
            this.hub,
            "notice",
            { code: e.code, ...(e.data === undefined ? {} : { data: wireData(e.data) }) },
            this.conv(),
          ),
        );
        return;
      case "approval_resolved": {
        if (e.state === "approved") this.setPhase("running_script");
        const by = { via: e.via, conn: this.hub.lookup.decidedConn(e.approvalId) ?? null };
        for (const r of this.hub.registry.ready()) {
          const source = sourceOf(e.state, by, r.conn);
          this.hub.send(
            r.conn,
            message(this.hub, "approval.resolved", {
              approvalId: e.approvalId,
              state: e.state,
              via: wireVia(e.via),
              at: e.at,
              ...(source === undefined ? {} : { source }),
            }),
          );
        }
        return;
      }
      case "question_resolved": {
        if (e.state === "answered") this.setPhase("thinking");
        const conn = this.hub.lookup.answeredConn?.(e.questionId);
        for (const r of this.hub.registry.ready()) {
          const source =
            e.state !== "answered" ? undefined : conn === r.conn ? "this" : "other_device";
          this.hub.send(
            r.conn,
            message(this.hub, "question.resolved", {
              questionId: e.questionId,
              state: e.state,
              at: e.at,
              ...(source === undefined ? {} : { source }),
            }),
          );
        }
        return;
      }
      case "turn_end":
        this.flush();
        this.running = "";
        // The end itself clears the page's status line; no phase follows it.
        this.phase = undefined;
        this.ended = true;
        this.compacting = false;
        const endedAt =
          this.turnId === undefined ? undefined : this.hub.lookup.turnTimes?.(this.turnId)?.endedAt;
        broadcast(this.hub, () =>
          message(
            this.hub,
            "turn",
            {
              ...(this.turnId === undefined ? {} : { turn: this.turnId }),
              ...(endedAt === undefined ? {} : { at: endedAt }),
              requestId: this.requestId,
              // A turn that ends is never running; that would be a failure.
              state: e.state === "running" ? "failed" : e.state,
              ...(e.reason === undefined ? {} : { reason: e.reason.slice(0, 64) }),
              ...(e.data === undefined ? {} : { data: wireData(e.data) }),
              costUsd: e.costUsd,
            },
            this.conv(),
          ),
        );
        return;
    }
  }

  private item(item: Parameters<typeof toWire>[0]): void {
    const conv = this.convId;
    const wire = conv === undefined ? undefined : toWire(item, this.hub.lookup, conv);
    if (wire !== undefined)
      this.toSubscribed(() => message(this.hub, "item", { item: wire }, this.conv()));
  }

  /** Sends what has piled up, in pieces of at most DELTA_BYTES. */
  flush(): void {
    this.hub.timers.clearTimeout(this.deltaTimer);
    this.deltaTimer = undefined;
    let rest = this.pendingDelta;
    this.pendingDelta = "";
    const turn = this.turnId;
    if (turn === undefined) return;
    while (rest !== "") {
      const piece = cutUtf8(rest, DELTA_BYTES);
      rest = rest.slice(piece.length);
      this.toSubscribed(() => message(this.hub, "delta", { turn, text: piece }, this.conv()));
    }
  }

  async showApproval(record: ApprovalRecord): Promise<void> {
    this.setPhase("waiting_approval");
    broadcast(this.hub, () =>
      message(this.hub, "approval.request", {
        approval: wireApproval(record, this.hub.lookup),
      }),
    );
    // A notification put off while a tool might run can go now: the card is pending.
    this.hub.notifier.poke();
  }

  push(record: ApprovalRecord): Promise<void> {
    return this.hub.notifier.approval(record);
  }

  pushQuestion(record: QuestionRecord): Promise<void> {
    return this.hub.notifier.question(record);
  }

  async showQuestion(record: QuestionRecord): Promise<void> {
    this.setPhase("waiting_approval");
    broadcast(this.hub, () =>
      message(this.hub, "question.request", { question: wireQuestion(record) }),
    );
    this.hub.notifier.poke();
  }

  dispose(): void {
    this.hub.timers.clearTimeout(this.deltaTimer);
  }
}
