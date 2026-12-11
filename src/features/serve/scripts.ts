import { chmod, mkdir, readdir, readFile } from "node:fs/promises";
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
import { installedVersion, libraryBase, makeCurrent, scriptsLayout } from "../script/library.ts";
import { isRecord } from "../script/metadata.ts";
import { listSubmissions } from "../script/pending.ts";
import type { Registration } from "./access.ts";

/** How long a review the page showed can be approved; reading a diff and a report takes a while. */
export const REVIEW_TTL_MS = 30 * 60_000;

/** What the page is told, and what the decision's record keeps, when the local end threw. */
export const LOCAL_FAILURE = "the local end failed; see agent.log";

type Decide = Extract<ClientMessage, { kind: "script.decide" }>["p"];
/** A review as this gate opened it: a ready one with all its text, which dispatch sends in parts. */
export type OpenedReview =
  | Exclude<ScriptReview, { kind: "ready" }>
  | {
      readonly kind: "ready";
      readonly version: string;
      readonly digest: string;
      readonly text: string;
    };
type Decided = Exclude<ScriptDecideOutcome, { kind: "repeated" }>;

/**
 * decisions/<action>.json, the only record of what one decision a page sent did; nothing a later
 * decision writes stands in for it. running is created before the decision does anything, so a
 * decision the local end received is never unknown. An approval replaces it with committed just
 * before `current` moves (installVersion's commit): that write is where the version goes live with
 * its approval or not at all, so a running record left behind never put anything live, and a
 * committed one did or settle finishes it. approved is written only once `current` is the version.
 * Readable by the owner only: it names scripts and versions.
 */
type Decision =
  | { readonly kind: "running"; readonly name: string }
  | {
      readonly kind: "committed";
      readonly name: string;
      readonly version: string;
      readonly replaced: string | null;
    }
  | { readonly kind: "approved"; readonly name: string; readonly version: string }
  | { readonly kind: "not-approved"; readonly name: string; readonly outcome: ScriptNotApproved };
type Unsettled = Extract<Decision, { kind: "running" | "committed" }>;
type Settled = Exclude<Decision, Unsettled>;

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
  /**
   * Approvals this process saw put `current` on their version whose approved record failed to
   * write. Each is written before another approval may move `current`; once that moved, nothing on
   * disk would show the version had gone live.
   */
  private readonly unwritten = new Map<string, Settled>();
  /**
   * Settling a record and an approval (from flushing `unwritten` to moving `current`) run one at a
   * time. A settle judges a record by what it reads and by `current`; read before the other wrote
   * or moved them, it would overwrite a result.
   */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly d: {
      readonly scriptsDir: string;
      /** Read per request: the toolchain asks the system Python, which may have changed. */
      gate(): GateContext;
      now(): number;
      readonly log: Log;
    },
  ) {}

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
    const record =
      found.kind === "running" || found.kind === "committed" ? await this.settle(action) : found;
    if (record === undefined) return { kind: "unknown" };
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
   * any: a committed approval whose `current` never moved is finished before a later approval
   * could move it.
   */
  async recover(): Promise<void> {
    for (const file of await readdir(this.decisions).catch(() => [])) {
      const id = file.replace(/\.json$/, "");
      if (SCRIPT_ACTION.test(id)) await this.settle(id);
    }
  }

  private exclusive<T>(step: () => Promise<T>): Promise<T> {
    const done = this.queue.then(step);
    this.queue = done.catch(() => undefined);
    return done;
  }

  private settle(action: string): Promise<Settled | undefined> {
    return this.exclusive(() => this.finish(action));
  }

  /**
   * A record no process is deciding, read again inside `exclusive`: one already settled keeps its
   * result. One in `unwritten` went live under this process. running never reached its commit:
   * interrupted. committed is approved only once `current` is its version. When tars serve stopped
   * before `current` moved (current is still what it replaced), `current` moves now to the version
   * installVersion already put in the library, whether or not the submission still waits. A version
   * that is not whole there, or a `current` something else moved, leaves no proof it went live:
   * interrupted.
   */
  private async finish(action: string): Promise<Settled | undefined> {
    const found = await this.read(action);
    if (found === undefined || found.kind === "approved" || found.kind === "not-approved")
      return found;
    const { name } = found;
    const record: Settled =
      this.unwritten.get(action) ??
      (found.kind === "committed" && (await this.live(found))
        ? { kind: "approved", name, version: found.version }
        : { kind: "not-approved", name, outcome: { kind: "interrupted" } });
    await this.write(action, record);
    this.unwritten.delete(action);
    return record;
  }

  private async live(found: Extract<Decision, { kind: "committed" }>): Promise<boolean> {
    const layout = scriptsLayout(this.d.scriptsDir);
    const base = await libraryBase(layout, found.name);
    const current = base.kind === "current" ? base.script.version : null;
    if (current === found.version) return true;
    if (current !== found.replaced) return false;
    const version = await installedVersion(layout, found.name, found.version);
    if (version === undefined) return false;
    await makeCurrent(layout, found.name, version);
    return true;
  }

  async review(conn: string, name: string): Promise<OpenedReview> {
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
   * The caller checked the connection's login is still valid. busy, answered before anything
   * awaits: another approval runs, from its first step to its last. The same action again decides
   * nothing: it answers repeated, and script.state tells the first one's end. A decision whose
   * record cannot be written throws, and the page is told it failed.
   */
  decide(reg: Registration, p: Decide): "busy" | Promise<ScriptDecideOutcome> {
    if (p.decision !== "approve") return this.run(reg, p);
    if (this.approving !== undefined) return "busy";
    this.approving = p.name;
    return this.run(reg, p).finally(() => {
      this.approving = undefined;
    });
  }

  private async run(reg: Registration, p: Decide): Promise<ScriptDecideOutcome> {
    const { conn } = reg;
    if (this.running.has(p.action)) return { kind: "repeated" };
    const shown = this.shown.get(conn);
    this.shown.delete(conn);
    this.running.add(p.action);
    try {
      await mkdir(this.decisions, { recursive: true });
      await chmod(this.decisions, 0o700);
      const fresh = await createExclusive(
        this.file(p.action),
        json({ kind: "running", name: p.name } satisfies Decision),
        0o600,
      );
      if (!fresh) return { kind: "repeated" };
      let outcome: Decided;
      try {
        outcome = await this.outcome(reg, p, shown);
      } catch (err) {
        // A committed record must not outlive an approval that failed before `current` moved.
        await this.write(p.action, {
          kind: "not-approved",
          name: p.name,
          outcome: { kind: "refused", message: LOCAL_FAILURE },
        });
        throw err;
      }
      this.d.log.log("script_gate3", {
        script: p.name,
        connId: shortId(conn),
        state: outcome.kind === "already-approved" ? "approved" : outcome.kind,
      });
      const record: Settled =
        outcome.kind === "approved" || outcome.kind === "already-approved"
          ? { kind: "approved", name: p.name, version: outcome.version }
          : { kind: "not-approved", name: p.name, outcome };
      if (outcome.kind === "approved")
        await this.write(p.action, record).catch(() => {
          this.unwritten.set(p.action, record);
          this.d.log.log("warning", { kind: "script.decide", script: p.name });
        });
      else await this.write(p.action, record);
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

  private write(action: string, record: Exclude<Decision, { kind: "running" }>): Promise<void> {
    return writeFileAtomic(this.file(action), json(record), 0o600);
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
    const version =
      typeof v.version === "string" && VERSION.test(v.version) ? v.version : undefined;
    if (v.kind === "approved" && version !== undefined) return { kind: "approved", name, version };
    if (
      v.kind === "committed" &&
      version !== undefined &&
      (v.replaced === null || (typeof v.replaced === "string" && VERSION.test(v.replaced)))
    )
      return { kind: "committed", name, version, replaced: v.replaced };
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
    try {
      const out = await this.exclusive(async () => {
        for (const action of this.unwritten.keys()) await this.finish(action);
        return approveShown(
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
          (version, replaced) =>
            this.write(p.action, { kind: "committed", name: p.name, version, replaced }),
        );
      });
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
