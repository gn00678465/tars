import {
  BYOK_LABEL_CHARS,
  BYOK_MODEL_ID_CHARS,
  BYOK_MODELS,
  type ByokFailure,
  type ByokOutcome,
  type ByokResult,
  type ClientMessage,
  type ServerMessage,
} from "@tars/protocol";
import type { Env, TarsPaths } from "../../core/paths.ts";
import type { Provider, SecretStore } from "../../core/secrets.ts";
import {
  byokState,
  catalogRevision,
  deleteKey,
  keyring,
  KeyringFailure,
  saveEndpoint,
  saveModels,
  setKey,
  type ByokDeps,
} from "../agent/byok.ts";
import type { Log } from "../agent/log.ts";
import { adapterFor, ProviderError } from "../agent/provider.ts";
import { refreshModels } from "../agent/refresh.ts";
import { catalogOrder } from "./prices.ts";
import { Seals } from "./seals.ts";

export type ByokRequest = Extract<ClientMessage, { kind: `byok.${string}` }>;
type Answer<K extends ServerMessage["kind"]> = {
  readonly kind: K;
  readonly p: Extract<ServerMessage, { kind: K }>["p"];
};
export type ByokAnswer =
  | Answer<"byok.result">
  | Answer<"byok.seal.result">
  | Answer<"byok.done">
  | "unauthorized";

export interface ByokDeskDeps {
  readonly paths: TarsPaths;
  readonly secrets: SecretStore;
  readonly env: Env;
  readonly log: Log;
  now(): number;
  newId(): string;
  warn(line: string): void;
  authorized(conn: string): boolean;
}

type Failed = { readonly ok: false; readonly code: ByokFailure | "unauthorized" } & Pick<
  Extract<ByokOutcome, { kind: "failed" }>,
  "status" | "subject"
>;
type Ok = { readonly ok: true } & Omit<Extract<ByokOutcome, { kind: "ok" }>, "kind">;

const sealInvalid: Failed = { ok: false, code: "seal_invalid" };

/**
 * byok.* for every page. No answer and no log line has a key: only its last four characters, from
 * byokState.
 */
export class ByokDesk {
  private readonly seals: Seals;

  constructor(private readonly d: ByokDeskDeps) {
    this.seals = new Seals(
      () => d.now(),
      () => d.newId(),
    );
  }

  forget(conn: string): void {
    this.seals.forget(conn);
  }

  clear(): void {
    this.seals.clear();
  }

  async answer(conn: string, m: ByokRequest): Promise<ByokAnswer> {
    if (m.kind === "byok.get") return { kind: "byok.result", p: await this.state() };
    if (m.kind === "byok.seal")
      return { kind: "byok.seal.result", p: await this.seals.issue(conn) };
    const r = await this.write(conn, m);
    if (!r.ok && r.code === "unauthorized") return "unauthorized";
    const provider = "provider" in m.p ? { provider: m.p.provider } : {};
    this.d.log.log("byok", { kind: m.kind, state: r.ok ? "ok" : "refused", ...provider });
    const { ok: _, ...rest } = r;
    return {
      kind: "byok.done",
      p: { outcome: { kind: r.ok ? "ok" : "failed", ...rest } as ByokOutcome },
    };
  }

  private async state(): Promise<ByokResult> {
    const { providers, catalog } = await byokState(this.d);
    return {
      providers: providers.map((p) => ({ ...p })),
      models: catalogOrder(catalog)
        .filter((m) => m.id.length <= BYOK_MODEL_ID_CHARS)
        .slice(0, BYOK_MODELS)
        .map((m) => ({
          provider: m.provider,
          id: m.id,
          label: m.label.slice(0, BYOK_LABEL_CHARS),
          status: m.status,
          isDefault: m.default === true,
          ...(m.contextWindow === undefined ? {} : { contextWindow: m.contextWindow }),
          ...(m.maxOutput === undefined ? {} : { maxOutput: m.maxOutput }),
          reasoning: (m.effortLevels?.length ?? 0) > 0,
        })),
      modelsTotal: catalog.models.length,
      aliases: catalog.aliases.map((a) => ({ ...a })),
      revision: catalogRevision(catalog),
    };
  }

  private async write(
    conn: string,
    m: Exclude<ByokRequest, { kind: "byok.get" | "byok.seal" }>,
  ): Promise<Ok | Failed> {
    const deps: ByokDeps = {
      paths: this.d.paths,
      secrets: this.d.secrets,
      env: this.d.env,
      warn: (line) => this.d.warn(line),
      authorized: () => this.d.authorized(conn),
    };
    switch (m.kind) {
      case "byok.key.set": {
        const opened = await this.seals.open(conn, m.p);
        if (opened?.provider !== m.p.provider) return sealInvalid;
        return setKey(deps, m.p.provider, opened.key, {
          revision: m.p.revision,
          baseUrl: opened.baseUrl,
        });
      }
      case "byok.key.delete": {
        const r = await deleteKey(deps, m.p.provider, m.p.revision);
        return r.ok ? { ok: true } : r;
      }
      case "byok.provider.save": {
        const { provider, revision, baseUrl, key } = m.p;
        const opened = key === undefined ? undefined : await this.seals.open(conn, key);
        if (key !== undefined && (opened?.provider !== provider || opened.baseUrl !== baseUrl))
          return sealInvalid;
        const r = await saveEndpoint(
          deps,
          provider,
          { baseUrl, ...(opened === undefined ? {} : { key: opened.key }) },
          revision,
        );
        if (!r.ok) return r;
        return r.keyCleared ? { ok: true, keyCleared: true } : { ok: true };
      }
      case "byok.models.save":
        return saveModels(deps, { models: m.p.models, aliases: m.p.aliases }, m.p.revision);
      case "byok.models.refresh":
        return this.refresh(conn, m.p.provider, m.p.add ?? []);
    }
  }

  private async refresh(
    conn: string,
    provider: Provider,
    add: readonly string[],
  ): Promise<Ok | Failed> {
    try {
      const r = await refreshModels(
        {
          paths: this.d.paths,
          secrets: {
            get: (name) => keyring(this.d.secrets.get(name)),
          },
          env: this.d.env,
          adapterFor,
          now: () => new Date(this.d.now()),
          warn: (line) => this.d.warn(line),
          authorized: () => this.d.authorized(conn),
        },
        provider,
        add,
      );
      if (r.kind === "unauthorized") return { ok: false, code: "unauthorized" };
      if (r.kind === "no_key") return { ok: false, code: "no_key" };
      if (r.kind === "unknown")
        return { ok: false, code: "not_found", subject: `${provider}/${r.ids[0]}` };
      const count = (kind: string) => r.changes.filter((c) => c.kind === kind).length;
      return {
        ok: true,
        refreshed: { added: count("added"), updated: count("updated"), retired: count("retired") },
      };
    } catch (err) {
      if (err instanceof KeyringFailure) return { ok: false, code: "keyring_unavailable" };
      if (!(err instanceof ProviderError)) throw err;
      return {
        ok: false,
        code: err.kind === "auth" ? "key_rejected" : "unreachable",
        ...(err.status === undefined ? {} : { status: err.status }),
      };
    }
  }
}
