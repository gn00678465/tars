import type { ByokOutcome, ByokResult, ByokSealed } from "@tars/protocol";
import { compactDecrypt, exportJWK, generateKeyPair } from "jose";

export const TEST_KEY = "sk-test-placeholder";

export const EMPTY: ByokResult = {
  providers: (["anthropic", "gemini", "openai", "openrouter"] as const).map((id) => ({
    id,
    enabled: false,
    key: { state: "none" },
    baseUrl: null,
    revision: `${id}-1`,
  })),
  models: [],
  modelsTotal: 0,
  aliases: [],
  revision: "models-1",
};

const model = (id: string, label: string, status: "active" | "candidate" | "retired") => ({
  provider: "anthropic" as const,
  id,
  label,
  status,
  isDefault: id === "model-a",
  contextWindow: 200_000,
  maxOutput: 64_000,
  reasoning: true,
});

export const CONNECTED: ByokResult = {
  ...EMPTY,
  providers: EMPTY.providers.map((p) =>
    p.id === "anthropic" ? { ...p, enabled: true, key: { state: "set", last4: "lder" } } : p,
  ),
  models: [
    model("model-a", "Claude A", "active"),
    model("model-b", "Claude B", "candidate"),
    model("model-old", "Claude Old", "retired"),
  ],
  modelsTotal: 3,
  aliases: [{ name: "daily", provider: "anthropic", model: "model-a" }],
};

/** The local end's half of byok.*: a real P-256 key per seal, so what the page sent is opened. */
export async function fakeSeal() {
  const { publicKey, privateKey } = await generateKeyPair("ECDH-ES", { crv: "P-256" });
  const { x = "", y = "" } = await exportJWK(publicKey);
  return {
    result: {
      seal: "seal-000000000001",
      jwk: { kty: "EC" as const, crv: "P-256" as const, x, y },
      expiresAt: 1_800_000_300_000,
    },
    open: async (jwe: string): Promise<ByokSealed> => {
      const { plaintext } = await compactDecrypt(jwe, privateKey, {
        keyManagementAlgorithms: ["ECDH-ES"],
        contentEncryptionAlgorithms: ["A256GCM"],
      });
      return JSON.parse(new TextDecoder().decode(plaintext)) as ByokSealed;
    },
  };
}

export const done = (outcome: ByokOutcome) => ({ outcome });
