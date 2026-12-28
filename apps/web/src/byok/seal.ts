import type { ByokSealed, ByokSealResult } from "@tars/protocol";

/** jose comes only when a key is sent. */
export async function sealKey(
  seal: ByokSealResult,
  sealed: Omit<ByokSealed, "seal">,
): Promise<string> {
  const { CompactEncrypt, importJWK } = await import("jose");
  const plaintext: ByokSealed = { seal: seal.seal, ...sealed };
  return new CompactEncrypt(new TextEncoder().encode(JSON.stringify(plaintext)))
    .setProtectedHeader({ alg: "ECDH-ES", enc: "A256GCM" })
    .encrypt(await importJWK(seal.jwk, "ECDH-ES"));
}
