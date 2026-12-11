import {
  parseServer,
  parseVersionNack,
  PENDING_IDS,
  PROTOCOL_VERSION,
  type ClientKind,
  type NackReason,
  type UiContext,
} from "@tars/protocol";
import type { Connection, Event } from "./state.ts";

const BACKOFF_S = [1, 2, 4, 8, 15];
const PING_EVERY_MS = 30_000;
const PONG_WITHIN_MS = 10_000;
const RESEND_MS = 10_000;
const KEYS_RETRY_MS = 30_000;
/** Failed reconnects between same-origin requests, once asking: see closed(). */
const PROBE_EVERY = 4;

/** The part of a browser WebSocket the page uses. */
export interface WebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code: number }) => void) | null;
}

export interface SocketDeps {
  readonly url: string;
  open(url: string): WebSocketLike;
  /** The same-origin request that tells an expired login from a dead network. */
  fetch(
    url: string,
    init: RequestInit,
  ): Promise<{ readonly type: string; readonly status: number }>;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  newId(): string;
  /** A monotonic clock, for counting on from status.now. */
  now(): number;
}

/**
 * turn.submit's options: a new conversation's model, the reply it forks (Pi entry), its full
 * access, and the effort level from this turn on.
 */
export interface Start {
  readonly model?: { readonly provider: string; readonly id: string };
  readonly fork?: { readonly conv: string; readonly entry?: number };
  readonly effort?: string;
  readonly fullAccess?: true;
}

interface Submit {
  readonly requestId: string;
  /** A turn.submit, or a form's ui.submit, which the local end takes as one. */
  readonly kind: "turn.submit" | "ui.submit";
  /** p without requestId. */
  readonly p: Readonly<Record<string, unknown>>;
  readonly conv: string | undefined;
  /** Every turn.submit sent for it: an ack to an earlier one counts as well. */
  readonly ids: Set<string>;
  acked?: boolean;
  timer?: unknown;
}

/**
 * The page's one connection: hello, reconnecting, the heartbeat, turn.submit's resend and the
 * close codes. Everything it learns goes out as reducer events.
 */
export class Socket {
  listener: (e: Event) => void = () => undefined;
  /**
   * The cards and questions the page shows waiting, in the order they came: each hello asks the
   * local end how they ended (contract 7).
   */
  pending: () => readonly string[] = () => [];
  private ws: WebSocketLike | undefined;
  private open = false;
  private attempt = 0;
  private stopped = true;
  private retry: unknown;
  private ping: unknown;
  private pong: unknown;
  private helloId: string | undefined;
  /** The waiting ids past hello.pending's room, asked by pending.check one batch at a time. */
  private rest: string[] = [];
  private checkId: string | undefined;
  /**
   * A connection that had opened closed without a 4xxx: failed connects since then ask why.
   * Undefined when not asking.
   */
  private failedSince: number | undefined;
  private submit_: Submit | undefined;

  constructor(private readonly d: SocketDeps) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  /** 重新連線 on the offline banner: a reconnect now, not after the backoff's wait. */
  reconnect(): void {
    if (this.stopped || this.open) return;
    this.d.clearTimeout(this.retry);
    const ws = this.ws;
    this.ws = undefined;
    ws?.close(1000);
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.d.clearTimeout(this.retry);
    this.clearBeat();
    this.d.clearTimeout(this.submit_?.timer);
    const ws = this.ws;
    this.ws = undefined;
    ws?.close(1000);
  }

  private state(
    connection: Connection,
    more: { attempt?: number; need?: "client" | "local" } = {},
  ): void {
    this.listener({ type: "connection", connection, ...more });
  }

  /** Sends when the local end said hello; returns the message id, or undefined when not sent. */
  send(kind: ClientKind, p: unknown = {}, conv?: string): string | undefined {
    if (!this.open && kind !== "hello") return undefined;
    const id = this.d.newId();
    try {
      this.ws?.send(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          id,
          kind,
          ...(conv === undefined ? {} : { conv }),
          p,
        }),
      );
    } catch {
      return undefined;
    }
    return id;
  }

  /**
   * One message at a time, resent with the same requestId until the turn is known (an ack that
   * names it, or a turn message for this requestId) or refused. A plain ack is only the local
   * end's memory: tars serve stopping before the turn exists would lose it, and the resend is
   * what reaches the next one.
   */
  submit(text: string, conv?: string, start?: Start): string {
    return this.request("turn.submit", { text, ...start }, conv);
  }

  /**
   * A form's values, sent as turn.submit is: the local end starts a turn from it, so it is
   * resent and settled the same way, and only one of the two can be on its way at a time.
   */
  submitForm(conv: string, callId: string, context: UiContext): string {
    return this.request("ui.submit", { callId, context }, conv, callId);
  }

  private request(
    kind: Submit["kind"],
    p: Submit["p"],
    conv: string | undefined,
    form?: string,
  ): string {
    this.d.clearTimeout(this.submit_?.timer);
    const requestId = this.d.newId();
    this.submit_ = { requestId, kind, p, conv, ids: new Set() };
    this.listener({ type: "submitted", requestId, ...(form === undefined ? {} : { form }) });
    this.transmit();
    return requestId;
  }

  private transmit(): void {
    const s = this.submit_;
    if (s === undefined) return;
    this.d.clearTimeout(s.timer);
    const id = this.send(s.kind, { requestId: s.requestId, ...s.p }, s.conv);
    if (id !== undefined) s.ids.add(id);
    // Not sent while offline: hello sends it again.
    s.timer = this.d.setTimeout(() => this.transmit(), RESEND_MS);
  }

  private answered(
    re: string | undefined,
    ok: boolean,
    reason?: NackReason,
    turn?: string,
    conv?: string,
  ): void {
    const s = this.submit_;
    if (s === undefined || re === undefined || !s.ids.has(re)) return;
    // Only the relay says offline, for the one send it could not pass on: an earlier one may
    // have reached the local end, so the request stays and is resent. Every other nack is the
    // local end refusing the request itself.
    if (!ok && reason === "offline") return;
    if (ok && turn === undefined) {
      if (s.acked !== true) this.listener({ type: "submit_result", requestId: s.requestId, ok });
      s.acked = true;
      return;
    }
    this.settle(ok, reason, turn === undefined ? undefined : { turn, conv });
  }

  private settle(
    ok: boolean,
    reason?: NackReason,
    known?: { turn: string; conv: string | undefined },
  ): void {
    const s = this.submit_;
    if (s === undefined) return;
    this.d.clearTimeout(s.timer);
    this.submit_ = undefined;
    this.listener({
      type: "submit_result",
      requestId: s.requestId,
      ok,
      ...(reason === undefined ? {} : { reason }),
      ...(known === undefined ? {} : { turn: known.turn }),
      ...(known?.conv === undefined ? {} : { conv: known.conv }),
    });
  }

  private connect(): void {
    if (this.stopped) return;
    this.state("connecting", { attempt: this.attempt });
    const ws = this.d.open(this.d.url);
    this.ws = ws;
    let opened = false;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      opened = true;
      // The first ones to come: the oldest are the likeliest to have ended while away (M5-D6).
      const all = this.pending();
      const pending = all.slice(0, PENDING_IDS);
      this.rest = all.slice(PENDING_IDS);
      this.checkId = undefined;
      this.helloId = this.send("hello", pending.length === 0 ? {} : { pending });
      this.beat(ws);
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws || typeof e.data !== "string") return;
      if (e.data === "pong") {
        this.d.clearTimeout(this.pong);
        this.pong = undefined;
        return;
      }
      const parsed = parseServer(e.data);
      if (!parsed.ok) {
        // A local end of another version refuses hello in its own version.
        const refused = parsed.reason === "version" ? parseVersionNack(e.data) : undefined;
        if (refused !== undefined && refused.re === this.helloId)
          this.state("version", { need: refused.need });
        return;
      }
      const m = parsed.value;
      if (m.kind === "hello" && m.re !== undefined && m.re === this.helloId) {
        this.open = true;
        this.attempt = 0;
        this.failedSince = undefined;
        this.listener({ type: "message", m, at: this.d.now() });
        this.state("open");
        this.transmit();
        return;
      }
      // hello refused as another version: nothing else is answered on this connection, and a
      // reconnect gets the same answer until one side is updated.
      if (
        m.kind === "nack" &&
        m.re !== undefined &&
        m.re === this.helloId &&
        m.p.reason === "version"
      )
        return this.state("version", { need: m.p.need ?? "client" });
      // A local end older than pending.check refuses it: only sent once status says access.
      if (m.kind === "status" && m.p.access === true && this.checkId === undefined) this.check();
      if (m.re !== undefined && m.re === this.checkId) {
        if (m.kind === "ack") this.check();
        else if (m.kind === "nack") this.rest = [];
      }
      if (m.kind === "ack") this.answered(m.re, true, undefined, m.p.turn, m.conv);
      if (m.kind === "turn" && m.p.requestId === this.submit_?.requestId) this.settle(true);
      if (m.kind === "nack") this.answered(m.re, false, m.p.reason);
      this.listener({ type: "message", m, at: this.d.now() });
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.closed(e.code, opened);
    };
  }

  /** The next batch of the rest, after the last one's ack. */
  private check(): void {
    const ids = this.rest.splice(0, PENDING_IDS);
    this.checkId = ids.length === 0 ? undefined : this.send("pending.check", { ids });
  }

  private beat(ws: WebSocketLike): void {
    this.ping = this.d.setTimeout(() => {
      if (this.ws !== ws) return;
      try {
        ws.send("ping");
      } catch {
        return;
      }
      // A phone back from the background finds out here that the connection is dead.
      this.pong = this.d.setTimeout(() => {
        if (this.ws !== ws) return;
        this.ws = undefined;
        ws.close();
        this.closed(1006, true);
      }, PONG_WITHIN_MS);
      this.beat(ws);
    }, PING_EVERY_MS);
  }

  private clearBeat(): void {
    this.d.clearTimeout(this.ping);
    this.d.clearTimeout(this.pong);
    this.ping = this.pong = undefined;
  }

  private later(ms: number): void {
    this.d.clearTimeout(this.retry);
    this.retry = this.d.setTimeout(() => this.connect(), ms);
  }

  private closed(code: number, opened: boolean): void {
    this.open = false;
    this.clearBeat();
    if (this.stopped) return;
    if (code === 4003) return this.state("auth_expired");
    if (code === 4004) {
      this.state("keys_unavailable");
      return this.later(KEYS_RETRY_MS);
    }
    if (code === 4000) return this.later(0);
    const is4xxx = code >= 4000 && code <= 4999;
    if (opened && !is4xxx) this.failedSince = 0;
    else if (!opened && this.failedSince !== undefined) {
      const n = this.failedSince++;
      // Asked once, a request that failed with the network says nothing about the login, which
      // may run out while the network is still down. Every PROBE_EVERY failures (once a minute
      // at the 15 s backoff) catches that without a request on each reconnect.
      if (n % PROBE_EVERY === 0) {
        void this.probe();
        return;
      }
    }
    this.backoff();
  }

  private backoff(): void {
    const s = BACKOFF_S[this.attempt] ?? (BACKOFF_S.at(-1) as number);
    this.attempt++;
    this.state("offline", { attempt: this.attempt });
    this.later(s * 1000);
  }

  /**
   * The upgrade's status is not visible to a WebSocket: Access turning the page away and a dead
   * network both look like a failed connection. A same-origin request tells them apart.
   */
  private async probe(): Promise<void> {
    let expired = false;
    try {
      const res = await this.d.fetch("/", { redirect: "manual", cache: "no-store" });
      expired = res.type === "opaqueredirect" || res.status === 401 || res.status === 403;
    } catch {
      // The network: keep trying.
    }
    if (this.stopped) return;
    if (expired) return this.state("auth_expired");
    this.backoff();
  }
}

export function browserSocket(): Socket {
  const url = new URL("/ws", location.href);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  return new Socket({
    url: url.href,
    open: (u) => new WebSocket(u) as unknown as WebSocketLike,
    fetch: (u, init) => fetch(u, init),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    newId: () => crypto.randomUUID(),
    now: () => performance.now(),
  });
}
