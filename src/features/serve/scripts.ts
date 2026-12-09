import {
  SCRIPT_MESSAGE,
  SCRIPT_NAME,
  SCRIPT_PENDING,
  SCRIPT_REVIEW_BYTES,
  SCRIPT_SUMMARY,
  utf8Bytes,
  type ClientMessage,
  type ScriptDecideOutcome,
  type ScriptPendingResult,
  type ScriptReview,
  type ScriptState,
} from "@tars/protocol";
import { TarsError } from "../../core/exit.ts";
import type { Log } from "../agent/log.ts";
import { shortId } from "../agent/store.ts";
import { approveShown, openReview, type GateContext } from "../script/approve.ts";
import { hasApprovedVersion, libraryBase, scriptsLayout } from "../script/library.ts";
import { listSubmissions } from "../script/pending.ts";
import type { Registration } from "./access.ts";

/** How long a review the page showed can be approved; reading a diff and a report takes a while. */
export const REVIEW_TTL_MS = 30 * 60_000;

type Decide = Extract<ClientMessage, { kind: "script.decide" }>["p"];

/**
 * Gate 3 from the page. Each connection may hold one review it was shown: the name, the digest it
 * was sent and when. Only that connection can approve it, once, within REVIEW_TTL_MS and with the
 * same digest; the connection closing, a newer review or any decision forgets it. A model never
 * reaches this: only browser messages that passed the Access check come here.
 */
export class ScriptGate {
  private readonly shown = new Map<
    string,
    { readonly name: string; readonly digest: string; readonly at: number }
  >();
  /** The script being approved. One at a time on this machine: two would race on the library. */
  private approving: string | undefined;

  constructor(
    private readonly d: {
      readonly scriptsDir: string;
      /** Read per request: the toolchain asks the system Python, which may have changed. */
      gate(): GateContext;
      now(): number;
      readonly log: Log;
    },
  ) {}

  get busy(): boolean {
    return this.approving !== undefined;
  }

  forget(conn: string): void {
    this.shown.delete(conn);
  }

  clear(): void {
    this.shown.clear();
  }

  /** Submissions whose report is attached: the count status carries. */
  async awaiting(): Promise<number> {
    const { submissions } = await listSubmissions(this.d.scriptsDir);
    return submissions.filter((s) => s.state === "awaiting-approve").length;
  }

  async pending(): Promise<ScriptPendingResult> {
    const { submissions, broken } = await listSubmissions(this.d.scriptsDir);
    return {
      scripts: submissions
        .filter(({ submission }) => SCRIPT_NAME.test(submission.name))
        .slice(0, SCRIPT_PENDING)
        .map(({ submission, state }) => ({
          name: submission.name,
          summary: cut(submission.meta.summary, SCRIPT_SUMMARY),
          version: submission.version,
          state,
        })),
      broken: broken.length,
    };
  }

  /** Read only, for a page whose decision's answer was lost: it tells approved from not by these. */
  async state(name: string, version: string): Promise<ScriptState> {
    if (this.approving === name) return { kind: "approving" };
    const layout = scriptsLayout(this.d.scriptsDir);
    const base = await libraryBase(layout, name);
    const { submissions } = await listSubmissions(this.d.scriptsDir);
    const waiting = submissions.find((s) => s.submission.name === name);
    return {
      kind: "idle",
      current: base.kind === "current" ? base.script.version : null,
      pending: waiting === undefined ? null : waiting.submission.version,
      installed: await hasApprovedVersion(layout, name, version),
    };
  }

  async review(conn: string, name: string): Promise<ScriptReview> {
    this.shown.delete(conn);
    let opened;
    try {
      opened = await openReview(name, this.d.gate());
    } catch (err) {
      return refused(err);
    }
    if (opened.kind === "already-approved")
      return { kind: "already-approved", version: opened.version };
    const bytes = utf8Bytes(JSON.stringify(opened.text));
    if (bytes > SCRIPT_REVIEW_BYTES) return { kind: "too-large", bytes };
    this.shown.set(conn, { name, digest: opened.digest, at: this.d.now() });
    this.d.log.log("script_gate3", { script: name, connId: shortId(conn), state: "open" });
    return {
      kind: "ready",
      version: opened.dossier.submission.version,
      digest: opened.digest,
      text: opened.text,
    };
  }

  /** The caller checked the connection's login is still valid and that no approval runs. */
  async decide(reg: Registration, p: Decide): Promise<ScriptDecideOutcome> {
    const { conn } = reg;
    const shown = this.shown.get(conn);
    this.shown.delete(conn);
    const outcome = await this.outcome(reg, p, shown);
    this.d.log.log("script_gate3", {
      script: p.name,
      connId: shortId(conn),
      state: outcome.kind === "already-approved" ? "approved" : outcome.kind,
    });
    return outcome;
  }

  private async outcome(
    reg: Registration,
    p: Decide,
    shown: { readonly name: string; readonly digest: string; readonly at: number } | undefined,
  ): Promise<ScriptDecideOutcome> {
    if (p.decision === "decline") return { kind: "declined", reason: "declined" };
    if (shown === undefined || shown.name !== p.name || this.d.now() - shown.at > REVIEW_TTL_MS)
      return { kind: "expired" };
    if (shown.digest !== p.digest) return { kind: "changed" };
    this.approving = p.name;
    try {
      const out = await approveShown(
        p.name,
        {
          digest: p.digest,
          typed: p.typed,
          via: {
            kind: "web",
            conn: reg.conn,
            ...(reg.country === undefined ? {} : { country: reg.country }),
            ...(reg.ua === undefined ? {} : { ua: reg.ua }),
          },
        },
        this.d.gate(),
      );
      switch (out.kind) {
        case "approved":
          return {
            kind: "approved",
            version: out.version,
            reused: out.reused,
            pending: out.pending,
          };
        case "already-approved":
          return { kind: "already-approved", version: out.version, pending: out.pending };
        case "declined":
          return { kind: "declined", reason: "name_mismatch" };
        case "changed":
          return out;
      }
    } catch (err) {
      return refused(err);
    } finally {
      this.approving = undefined;
    }
  }
}

const cut = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

/** A TarsError's words are tars's own and go to the owner; anything else is a bug and is thrown. */
function refused(err: unknown): { readonly kind: "refused"; readonly message: string } {
  if (!(err instanceof TarsError)) throw err;
  return { kind: "refused", message: cut(err.message, SCRIPT_MESSAGE) };
}
