import { z } from "zod";
import { id } from "./envelope.ts";
import {
  BYOK_ADD,
  BYOK_ALIASES,
  BYOK_JWE_CHARS,
  BYOK_KEY_CHARS,
  BYOK_LABEL_CHARS,
  BYOK_MODEL_EDITS,
  BYOK_MODEL_ID_CHARS,
  BYOK_MODELS,
  BYOK_URL_CHARS,
} from "./limits.ts";

/**
 * Model providers and their keys, set from the page. A key only ever travels inside a JWE made for
 * a one-time public key of the local end (byok.seal), so the relay sees ciphertext; no message
 * from the local end carries one, only its last four characters. A local end older than these
 * answers bad_message: the page offers them only when status has byok.
 */
export const BYOK_PROVIDERS = ["anthropic", "gemini", "openai", "openrouter"] as const;
export const byokProvider = z.enum(BYOK_PROVIDERS);

const modelId = z.string().min(1).max(BYOK_MODEL_ID_CHARS);
const tokens = z.number().int().positive();
const label = z.string().trim().min(1).max(BYOK_LABEL_CHARS);

export const BYOK_ALIAS = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** A name for one model; a conversation keeps the model it started on when the name moves. */
export const byokAlias = z.strictObject({
  name: z.string().regex(BYOK_ALIAS),
  provider: byokProvider,
  model: modelId,
});

const jwe = z.string().min(1).max(BYOK_JWE_CHARS);
/** What a write was decided on; the local end refuses it when that has changed since. */
const revision = z.string().min(1).max(64);

/** A new key, encrypted to the public key byok.seal.result gave under `seal`. */
export const byokSealedKey = z.strictObject({ seal: id, jwe });

/**
 * The JWE's plaintext (ECDH-ES, A256GCM). provider and baseUrl repeat what the page showed, inside
 * the encryption, so whoever carries the message cannot send the key to another endpoint.
 */
export const byokSealed = z.strictObject({
  seal: id,
  provider: byokProvider,
  /** null: the provider's own endpoint. */
  baseUrl: z.string().max(BYOK_URL_CHARS).nullable(),
  key: z.string().min(1).max(BYOK_KEY_CHARS),
});

export const byokKeySet = byokSealedKey.extend({ provider: byokProvider, revision });
export const byokKeyDelete = z.strictObject({ provider: byokProvider, revision });

/** add: openrouter only, whose list is too long to take whole: upstream ids to take into it. */
export const byokModelsRefresh = z
  .strictObject({ provider: byokProvider, add: z.array(modelId).min(1).max(BYOK_ADD).optional() })
  .refine((p) => p.add === undefined || p.provider === "openrouter", "add is for openrouter");

/** One model's changes; a field left out stays. */
export const byokModelEdit = z.strictObject({
  provider: byokProvider,
  id: modelId,
  active: z.boolean().optional(),
  label: label.optional(),
  contextWindow: tokens.optional(),
  maxOutput: tokens.optional(),
  reasoning: z.boolean().optional(),
});

/** aliases is the whole list after the change. Both parts are written together or not at all. */
export const byokModelsSave = z
  .strictObject({
    revision,
    models: z.array(byokModelEdit).min(1).max(BYOK_MODEL_EDITS).optional(),
    aliases: z.array(byokAlias).max(BYOK_ALIASES).optional(),
  })
  .refine((p) => p.models !== undefined || p.aliases !== undefined, "nothing to save");

/** baseUrl null: back to the provider's own endpoint. Another host without a key clears the old one. */
export const byokProviderSave = z.strictObject({
  provider: byokProvider,
  revision,
  baseUrl: z.string().min(1).max(BYOK_URL_CHARS).nullable(),
  key: byokSealedKey.optional(),
});

export const byokResult = z.strictObject({
  providers: z
    .array(
      z.strictObject({
        id: byokProvider,
        enabled: z.boolean(),
        /** last4 is absent for a key under 20 characters. unavailable: the keyring did not answer. */
        key: z.discriminatedUnion("state", [
          z.strictObject({ state: z.literal("set"), last4: z.string().length(4).optional() }),
          z.strictObject({ state: z.literal("none") }),
          z.strictObject({ state: z.literal("unavailable") }),
        ]),
        baseUrl: z.string().max(BYOK_URL_CHARS).nullable(),
        revision,
      }),
    )
    .max(BYOK_PROVIDERS.length),
  /** Active models first; modelsTotal says how many the list has when it was cut. */
  models: z
    .array(
      z.strictObject({
        provider: byokProvider,
        id: modelId,
        label: z.string().max(BYOK_LABEL_CHARS),
        status: z.enum(["candidate", "active", "disabled", "retired"]),
        isDefault: z.boolean(),
        contextWindow: tokens.optional(),
        maxOutput: tokens.optional(),
        reasoning: z.boolean(),
      }),
    )
    .max(BYOK_MODELS),
  modelsTotal: z.number().int().nonnegative(),
  aliases: z.array(byokAlias).max(BYOK_ALIASES),
  /** For byok.models.save; each provider has its own for the key and the endpoint. */
  revision,
});

/** The one-time public key: used once, by the connection that asked, before expiresAt. */
export const byokSealResult = z.strictObject({
  seal: id,
  jwk: z.strictObject({
    kty: z.literal("EC"),
    crv: z.literal("P-256"),
    x: z.string().max(64),
    y: z.string().max(64),
  }),
  /** By the local end's clock, epoch ms. */
  expiresAt: z.number(),
});

export const BYOK_FAILURES = [
  /** What the page showed changed meanwhile: ask byok.get again. */
  "conflict",
  /** The one-time key is used, expired or another connection's, or the JWE does not open. */
  "seal_invalid",
  "key_malformed",
  /** The provider answered that it does not take this key. */
  "key_rejected",
  /** No answer that tells whether the key works; it was not kept. */
  "unreachable",
  "keyring_unavailable",
  "no_key",
  "invalid_url",
  "not_found",
  "model_retired",
  "alias_in_use",
  "alias_invalid",
  "local_error",
] as const;

export const byokDone = z.strictObject({
  outcome: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("ok"),
      /** byok.provider.save: the endpoint moved to another host, so the old key was deleted. */
      keyCleared: z.literal(true).optional(),
      /** byok.models.refresh: how many models each change took. */
      refreshed: z
        .strictObject({
          added: z.number().int().nonnegative(),
          updated: z.number().int().nonnegative(),
          retired: z.number().int().nonnegative(),
        })
        .optional(),
    }),
    z.strictObject({
      kind: z.literal("failed"),
      code: z.enum(BYOK_FAILURES),
      /** The provider's HTTP status, when it answered. */
      status: z.number().int().optional(),
      /** The model or the alias it is about. */
      subject: z
        .string()
        .max(BYOK_MODEL_ID_CHARS + 32)
        .optional(),
    }),
  ]),
});

export type ByokAlias = z.infer<typeof byokAlias>;
export type ByokModelEdit = z.infer<typeof byokModelEdit>;
export type ByokSealed = z.infer<typeof byokSealed>;
export type ByokResult = z.infer<typeof byokResult>;
export type ByokSealResult = z.infer<typeof byokSealResult>;
export type ByokOutcome = z.infer<typeof byokDone>["outcome"];
export type ByokFailure = (typeof BYOK_FAILURES)[number];
