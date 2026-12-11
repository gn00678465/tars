import { randomBytes } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { TarsError } from "../../core/exit.ts";
import { sha256 } from "../../core/hash.ts";
import type { SecretStore } from "../../core/secrets.ts";
import {
  isTokenFailure,
  parseGoogleCredential,
  refreshAccessToken,
  tokenFailureText,
  type GoogleEndpoints,
} from "./google.ts";
import { checkApproval, type LibraryScript, type RunRecord } from "./library.ts";
import { registeredNames, resolveRegistered, urlVar, type HostRegistry } from "./hosts.ts";
import { hostText, type ScriptMeta } from "./metadata.ts";
import { ownEvidencePath, readEvidence, recordTrial, type Submission } from "./pending.ts";
import { redact, secretNeedles, urlNeedles } from "./redact.ts";
import {
  runSandboxed,
  type Network,
  type SandboxHost,
  type SandboxJob,
  type SandboxResult,
} from "./sandbox.ts";
import {
  isOldFormat,
  obtainCommand,
  oldFormatText,
  readSecretType,
  secretName,
  secretUrlHost,
} from "./secret.ts";
import { ensureVenv, type Toolchain, type Venv } from "./supply.ts";

export interface ExecuteOptions {
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly outDir?: string;
  readonly outReadOnly?: boolean;
  /** The run's TARS_IDEMPOTENCY_KEY; without one the run gets a fresh key of its own. */
  readonly key?: string;
}

export async function runApproved(
  script: LibraryScript,
  opts: ExecuteOptions,
  ctx: RunContext & { now: Date },
): Promise<SandboxResult> {
  const approval = await checkApproval(script.versionDir, script.source);
  if (typeof approval === "string")
    throw new TarsError(
      `${script.versionDir}: ${approval}; refusing to run. Submit the script for review again.`,
    );
  const outcome = await runWithSecret(script.versionDir, script.meta, opts, ctx);
  const record: RunRecord = {
    time: ctx.now.toISOString(),
    version: script.version,
    argsSha256: sha256(JSON.stringify(opts.args)),
    exit: outcome.exit,
    ms: outcome.ms,
  };
  // abandon may have moved the script to retired/ while it ran; the run itself still stands.
  await appendFile(join(script.dir, "runs.jsonl"), `${JSON.stringify(record)}\n`).catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    },
  );
  return outcome;
}

/** What a run gets from the keyring: the value for TARS_SECRET, what to mask, what to let through. */
export interface Handover {
  readonly value: string;
  readonly needles: readonly string[];
  /** Hosts from a "secret:url" value. */
  readonly hosts: readonly string[];
}

export interface HandoverContext {
  readonly secrets: SecretStore;
  readonly scriptsDir: string;
  readonly google: GoogleEndpoints;
}

export interface RunContext extends HandoverContext {
  readonly host: SandboxHost;
  readonly toolchain: Toolchain;
  /** Read only for a script that declares host:, so the others need no config.toml. */
  hosts(): Promise<HostRegistry>;
}

/**
 * Reads the secret `meta` declares and turns it into what the script may see. A static value is
 * handed over whole. A google-oauth credential stays here: tars trades it for an access token
 * and hands over only that. Every failure names a field, a status or an error code, never a value.
 */
export async function handOver(
  meta: ScriptMeta,
  timeoutMs: number,
  ctx: HandoverContext,
): Promise<Handover | undefined> {
  const kind = meta.secret;
  if (kind === undefined) return undefined;
  const type = await readSecretType(ctx.scriptsDir, kind);
  const obtain = obtainCommand(kind, type);
  const wantsUrl = meta.domains.some((d) => d.kind === "secret-url");
  // Checked again here because the type can change after gate 1 let the script in.
  if (type === "google-oauth" && wantsUrl)
    throw new TarsError(`${kind} is a google-oauth secret, which has no url for "secret:url"`);
  const stored = (await ctx.secrets.get(secretName(kind))) ?? undefined;
  if (stored === undefined)
    throw new TarsError(
      `no ${secretName(kind)} in the keyring. Ask the user to run, in their own terminal: ${obtain}`,
    );
  // Without its type file a google-oauth credential would pass as static: refresh token and all.
  if (type === undefined)
    throw new TarsError(
      `the type of ${secretName(kind)} is unknown. Ask the user to store it again, in their own terminal: tars secret set ${kind}, or tars secret login ${kind} for a Google account`,
    );
  if (type !== "google-oauth") {
    // A script moved to host: would send the whole JSON, address and all, as its key.
    if (!wantsUrl && isOldFormat(stored)) throw new TarsError(oldFormatText(kind));
    // The key was stored for the script's new version, which this one is not yet.
    if (wantsUrl && !isOldFormat(stored))
      throw new TarsError(
        `${meta.name} still declares "secret:url"; ${secretName(kind)} now holds just a key, so approve the version of ${meta.name} that uses "host:"`,
      );
    const host = wantsUrl ? secretUrlHost(stored) : undefined;
    if (host instanceof Error)
      throw new TarsError(`${secretName(kind)}: ${host.message}. Reset it: ${obtain}`);
    return {
      value: stored,
      needles: secretNeedles(stored),
      hosts: host === undefined ? [] : [host],
    };
  }
  const again = `Ask the user to run, in their own terminal: ${obtain}`;
  const credential = parseGoogleCredential(stored);
  if (credential instanceof Error)
    throw new TarsError(`${secretName(kind)}: ${credential.message}. ${again}`);
  const token = await refreshAccessToken(credential, ctx.google);
  if (isTokenFailure(token)) {
    const hint =
      token.kind !== "refused"
        ? ""
        : token.error === "invalid_grant"
          ? ` The sign-in expired or was revoked. ${again}`
          : token.error === "invalid_client" || token.error === "deleted_client"
            ? ` The OAuth client is wrong or was deleted (Google restores a deleted one for 30 days). After fixing it: ${obtain}`
            : "";
    throw new TarsError(`${secretName(kind)}: ${tokenFailureText(token)}.${hint}`);
  }
  if (timeoutMs > token.expiresIn * 1000)
    throw new TarsError(
      `the access token for ${kind} lasts ${token.expiresIn} s, less than the ${timeoutMs / 1000} s time limit; use a --timeout of ${token.expiresIn} or less`,
    );
  return {
    value: token.accessToken,
    // The stored values never reach the script, but a message that echoes them must not either.
    needles: [token.accessToken, credential.refreshToken, credential.clientSecret].flatMap(
      secretNeedles,
    ),
    hosts: [],
  };
}

/**
 * Runs <dir>/script.py with the secret `meta` declares and masks it in the output. Shared by
 * `run` and gate 3's live run, so both hand the secret over and redact it the same way.
 */
export async function runWithSecret(
  dir: string,
  meta: ScriptMeta,
  opts: ExecuteOptions,
  ctx: RunContext,
): Promise<SandboxResult> {
  const { net, given } = await prepareRun(meta, opts.timeoutMs, ctx);
  return execute(dir, meta, opts, ctx, net, given);
}

/** What a run gets: the network, the secret, the host: addresses, and what to mask. */
export async function prepareRun(
  meta: ScriptMeta,
  timeoutMs: number,
  ctx: HandoverContext & Pick<RunContext, "hosts">,
): Promise<{ net: Network; given: Given }> {
  // Before the keyring: an unregistered name is the user's to fix whatever the secret holds.
  const registered =
    registeredNames(meta).length === 0 ? undefined : resolveRegistered(meta, await ctx.hosts());
  const handover = await handOver(meta, timeoutMs, ctx);
  const urls = Object.entries(registered?.urls ?? {});
  return {
    net: network(meta, [...Object.values(registered?.hosts ?? {}), ...(handover?.hosts ?? [])]),
    given: {
      ...(handover === undefined ? {} : { secret: handover.value }),
      urls: Object.fromEntries(urls.map(([name, url]) => [urlVar(name), url])),
      needles: [...(handover?.needles ?? []), ...urls.flatMap(([, url]) => urlNeedles(url))],
    },
  };
}

export interface Given {
  readonly secret?: string;
  readonly urls: Readonly<Record<string, string>>;
  readonly needles: readonly string[];
}

/**
 * Takes a Submission, which cannot exist without the gate1.json comparison. The sandbox still
 * runs the file on disk; one swapped after the check runs without a secret, and its record
 * carries the hash of the bytes that were checked.
 */
export async function runTrial(
  submission: Submission,
  opts: ExecuteOptions & { readonly outPath?: string; readonly outEmpty?: boolean },
  ctx: { host: SandboxHost; toolchain: Toolchain; now: Date },
): Promise<SandboxResult> {
  const writerExit =
    opts.outReadOnly === true && opts.outPath === ownEvidencePath(submission.name)
      ? ((await readEvidence(submission)).trials.findLast((t) => !t.outReadOnly)?.exit ?? null)
      : undefined;
  const outcome = await execute(
    submission.dir,
    submission.meta,
    opts,
    ctx,
    trialNetwork(submission.meta),
    { urls: {}, needles: [] },
  );
  await recordTrial(
    submission,
    { ...opts, ...(writerExit === undefined ? {} : { writerExit }) },
    outcome,
    ctx.now,
  );
  return outcome;
}

async function execute(
  dir: string,
  meta: ScriptMeta,
  opts: ExecuteOptions,
  { host, toolchain }: { host: SandboxHost; toolchain: Toolchain },
  net: Network,
  given: Given,
): Promise<SandboxResult> {
  const venv = await ensureVenv(dir, toolchain);
  const result = await runSandboxed(sandboxJob(dir, venv, opts, net, given), host);
  if (given.needles.length === 0) return result;
  return {
    ...result,
    stdout: redact(result.stdout, given.needles),
    stderr: redact(result.stderr, given.needles),
  };
}

export function sandboxJob(
  dir: string,
  venv: Venv,
  opts: ExecuteOptions,
  net: Network,
  given: Given,
): SandboxJob {
  return {
    python: venv.python,
    script: join(dir, "script.py"),
    venv: venv.dir,
    cwd: dir,
    args: opts.args,
    network: net,
    ...(given.secret === undefined ? {} : { secret: given.secret }),
    urls: given.urls,
    ...(opts.outDir === undefined ? {} : { outDir: opts.outDir }),
    ...(opts.outReadOnly === true ? { outReadOnly: true } : {}),
    timeoutMs: opts.timeoutMs,
    key: opts.key ?? randomBytes(16).toString("hex"),
  };
}

/**
 * Gate 2 must not write to the outside world (r52). Withholding the secret is not enough for an
 * external-write script that needs none, so such a script gets no network at all. A host: name
 * is not resolved either: like a "secret:url" host, the address is the user's, not the author's.
 */
export function trialNetwork(meta: ScriptMeta): Network {
  return meta.effects === "external-write" ? { kind: "none" } : network(meta, []);
}

function network(meta: ScriptMeta, secretHosts: readonly string[]): Network {
  if (meta.domains.some((d) => d.kind === "any")) return { kind: "open" };
  const hosts = [
    ...meta.domains.flatMap((d) => (d.kind === "host" ? [hostText(d)] : [])),
    ...secretHosts,
  ];
  return hosts.length === 0 ? { kind: "none" } : { kind: "allow", hosts };
}
