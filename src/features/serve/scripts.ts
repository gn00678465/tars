import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  SCRIPT_ACTION,
  SCRIPT_MESSAGE,
  SCRIPT_NAME,
  SCRIPT_PENDING,
  SCRIPT_REVIEW_BYTES,
  SCRIPT_SUMMARY,
  scriptNotApproved,
  utf8Bytes,
  type ClientMessage,
  type ScriptDecideOutcome,
  type ScriptNotApproved,
  type ScriptPendingResult,
  type ScriptReview,
  type ScriptState,
} from "@tars/protocol";
import { TarsError } from "../../core/exit.ts";
import { createExclusive, writeFileAtomic } from "../../core/fs.ts";
import type { Log } from "../agent/log.ts";
import { shortId } from "../agent/store.ts";
import { approveShown, openReview, type GateContext } from "../script/approve.ts";
import { approvedBy, libraryBase, scriptsLayout } from "../script/library.ts";
import { isRecord } from "../script/metadata.ts";
import { listSubmissions } from "../script/pending.ts";
import type { Registration } from "./access.ts";

/** How long a review the page showed can be approved; reading a diff and a report takes a while. */
export const REVIEW_TTL_MS = 30 * 60_000;

type Decide = Extract<ClientMessage, { kind: "script.decide" }>["p"];
type Decided = Exclude<ScriptDecideOutcome, { kind: "repeated" }>;

/**
 * decisions/<action>.json: one decision a page sent. running is written before the decision does
 * anything, so a decision the local end received is never unknown; the outcome replaces it after.
 * An approval also names its action in approval.json, written before the version enters the
 * library, so one whose outcome was never written is still told (settle).
 */
type Decision =
  | { readonly kind: "running"; readonly name: string }
  | { readonly kind: "approved"; readonly name: string; readonly version: string }
  | { readonly kind: "not-approved"; readonly name: string; readonly outcome: ScriptNotApproved };
type Settled = Exclude<Decision, { kind: "running" }>;

const VERSION = /^[0-9a-f]{16}$/;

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
  /** The actions this process is deciding; a running record without one here was interrupted. */
  private readonly running = new Set<string>();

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

  /** For a page whose decision's answer was lost: what that one decision did. */
  async state(name: string, action: string): Promise<ScriptState> {
    if (this.running.has(action)) return { kind: "approving" };
    const found = await this.read(action);
    // An action another script's decision used is not one this page sent about `name`.
    if (found === undefined || found.name !== name) return { kind: "unknown" };
    const record = found.kind === "running" ? await this.settle(action, name) : found;
    if (record.kind === "not-approved") return { kind: "not-approved", outcome: record.outcome };
    const base = await libraryBase(scriptsLayout(this.d.scriptsDir), name);
    return {
      kind: "approved",
      version: record.version,
      current: base.kind === "current" ? base.script.version : null,
    };
  }

  /**
   * Settles the decisions an earlier tars serve received and did not finish, before this one takes
   * any: a later approval of the same version would rewrite the approval.json that tells them.
   */
  async recover(): Promise<void> {
    for (const file of await readdir(this.decisions).catch(() => [])) {
      const id = file.replace(/\.json$/, "");
      if (!SCRIPT_ACTION.test(id)) continue;
      const found = await this.read(id);
      if (found?.kind === "running") await this.settle(id, found.name);
    }
  }

  /**
   * A running record no process is deciding: tars serve stopped during it. It approved only when
   * its approval.json is in the library and the version became current; a version installed but
   * still submitted and not current stopped before `current` moved, and the next approval of
   * that submission finishes it.
   */
  private async settle(action: string, name: string): Promise<Settled> {
    const layout = scriptsLayout(this.d.scriptsDir);
    const version = await approvedBy(layout, name, action);
    const base = await libraryBase(layout, name);
    const { submissions } = await listSubmissions(this.d.scriptsDir);
    const waiting = submissions.find((s) => s.submission.name === name)?.submission.version;
    const current = base.kind === "current" ? base.script.version : undefined;
    const record: Settled =
      version !== undefined && (current === version || waiting !== version)
        ? { kind: "approved", name, version }
        : { kind: "not-approved", name, outcome: { kind: "interrupted" } };
    await this.write(action, record);
    return record;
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

  /**
   * The caller checked the connection's login is still valid and that no approval runs. The same
   * action again decides nothing: it answers repeated, and script.state tells the first one's end.
   */
  async decide(reg: Registration, p: Decide): Promise<ScriptDecideOutcome> {
    const { conn } = reg;
    if (this.running.has(p.action)) return { kind: "repeated" };
    const shown = this.shown.get(conn);
    this.shown.delete(conn);
    this.running.add(p.action);
    try {
      await mkdir(this.decisions, { recursive: true });
      const fresh = await createExclusive(
        this.file(p.action),
        json({ kind: "running", name: p.name } satisfies Decision),
      );
      if (!fresh) return { kind: "repeated" };
      const outcome = await this.outcome(reg, p, shown);
      this.d.log.log("script_gate3", {
        script: p.name,
        connId: shortId(conn),
        state: outcome.kind === "already-approved" ? "approved" : outcome.kind,
      });
      // What the decision did is already on disk; a failed write leaves running, and settle
      // finds an approval by its approval.json.
      await this.write(
        p.action,
        outcome.kind === "approved" || outcome.kind === "already-approved"
          ? { kind: "approved", name: p.name, version: outcome.version }
          : { kind: "not-approved", name: p.name, outcome },
      ).catch(() => this.d.log.log("warning", { kind: "script.decide", script: p.name }));
      return outcome;
    } finally {
      this.running.delete(p.action);
    }
  }

  private get decisions(): string {
    return join(this.d.scriptsDir, "decisions");
  }

  private file(action: string): string {
    return join(this.decisions, `${action}.json`);
  }

  private write(action: string, record: Settled): Promise<void> {
    return writeFileAtomic(this.file(action), json(record));
  }

  /** undefined: no record, so the local end never received the action. */
  private async read(action: string): Promise<Decision | undefined> {
    const text = await readFile(this.file(action), "utf8").catch(() => undefined);
    if (text === undefined) return undefined;
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      v = undefined;
    }
    if (!isRecord(v) || typeof v.name !== "string") return undefined;
    const { name } = v;
    if (v.kind === "approved" && typeof v.version === "string" && VERSION.test(v.version))
      return { kind: "approved", name, version: v.version };
    const outcome = scriptNotApproved.safeParse(v.outcome);
    if (v.kind === "not-approved" && outcome.success)
      return { kind: "not-approved", name, outcome: outcome.data };
    return { kind: "running", name };
  }

  private async outcome(
    reg: Registration,
    p: Decide,
    shown: { readonly name: string; readonly digest: string; readonly at: number } | undefined,
  ): Promise<Decided> {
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
            action: p.action,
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

const json = (value: unknown) => `${JSON.stringify(value)}\n`;

const cut = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

/** A TarsError's words are tars's own and go to the owner; anything else is a bug and is thrown. */
function refused(err: unknown): { readonly kind: "refused"; readonly message: string } {
  if (!(err instanceof TarsError)) throw err;
  return { kind: "refused", message: cut(err.message, SCRIPT_MESSAGE) };
}
