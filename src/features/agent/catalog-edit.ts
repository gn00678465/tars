import type { Provider } from "../../core/secrets.ts";
import {
  findModel,
  isAliasName,
  type Catalog,
  type EditedField,
  type ModelAlias,
  type ModelEntry,
} from "./catalog.ts";
import type { Effort } from "./types.ts";

/** The levels each endpoint can be sent: Gemini answers xhigh with a 400, none but Anthropic has max. */
export const PROVIDER_EFFORTS: Readonly<Record<Provider, readonly Effort[]>> = {
  anthropic: ["low", "medium", "high", "xhigh", "max"],
  gemini: ["low", "medium", "high"],
  openai: ["low", "medium", "high", "xhigh"],
  openrouter: ["low", "medium", "high", "xhigh"],
};

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_OUTPUT = 16_000;

/** Every OpenAI reasoning model takes these; xhigh only some, and its list does not say which. */
const REASONING_ON: readonly Effort[] = ["low", "medium", "high"];

export interface ModelEdit {
  readonly provider: Provider;
  readonly id: string;
  readonly active?: boolean | undefined;
  readonly label?: string | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutput?: number | undefined;
  readonly reasoning?: boolean | undefined;
}

export interface CatalogEdit {
  readonly models?: readonly ModelEdit[] | undefined;
  readonly aliases?: readonly ModelAlias[] | undefined;
}

export type EditResult =
  | { readonly ok: true; readonly catalog: Catalog }
  | {
      readonly ok: false;
      readonly code: "not_found" | "model_retired" | "alias_in_use" | "alias_invalid";
      readonly subject: string;
    };

const refOf = (m: { readonly provider: Provider; readonly id: string }) => `${m.provider}/${m.id}`;

export function editCatalog(catalog: Catalog, edit: CatalogEdit): EditResult {
  let models = catalog.models;
  for (const e of edit.models ?? []) {
    const entry = findModel({ ...catalog, models }, e.provider, e.id);
    if (entry === undefined) return { ok: false, code: "not_found", subject: refOf(e) };
    if (e.active === true && entry.status === "retired")
      return { ok: false, code: "model_retired", subject: refOf(e) };
    models = models.map((m) => (m === entry ? editModel(entry, e) : m));
  }
  const next: Catalog = { ...catalog, models, aliases: edit.aliases ?? catalog.aliases };
  const names = new Set<string>();
  for (const a of next.aliases) {
    const target = findModel(next, a.provider, a.model);
    const before = catalog.aliases.find((b) => b.name === a.name);
    const moved = before?.provider !== a.provider || before.model !== a.model;
    if (!isAliasName(a.name) || names.has(a.name) || (moved && target?.status !== "active"))
      return { ok: false, code: "alias_invalid", subject: a.name };
    names.add(a.name);
    const turnedOff = (edit.models ?? []).some(
      (e) => e.active === false && e.provider === a.provider && e.id === a.model,
    );
    if (turnedOff) return { ok: false, code: "alias_in_use", subject: a.name };
  }
  return { ok: true, catalog: next };
}

function editModel(entry: ModelEntry, e: ModelEdit): ModelEntry {
  const reasons = (entry.effortLevels?.length ?? 0) > 0;
  const levels =
    e.reasoning === undefined || e.reasoning === reasons
      ? undefined
      : e.reasoning
        ? REASONING_ON
        : [];
  const changed = ownerFields(entry, {
    ...(e.label === undefined ? {} : { label: e.label }),
    ...(e.contextWindow === undefined ? {} : { contextWindow: e.contextWindow }),
    ...(e.maxOutput === undefined ? {} : { maxOutput: e.maxOutput }),
    ...(levels === undefined ? {} : { effortLevels: levels }),
  });
  if (e.active === undefined) return changed;
  if (e.active)
    return {
      ...changed,
      status: "active",
      contextWindow: changed.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      maxOutput: changed.maxOutput ?? DEFAULT_MAX_OUTPUT,
    };
  const { default: _, ...rest } = changed;
  return { ...rest, status: entry.status === "active" ? "disabled" : entry.status };
}

export function ownerFields(
  entry: ModelEntry,
  fields: Partial<Pick<ModelEntry, EditedField>>,
): ModelEntry {
  const keys = Object.keys(fields) as EditedField[];
  if (keys.length === 0) return entry;
  return { ...entry, ...fields, edited: [...new Set([...(entry.edited ?? []), ...keys])] };
}
