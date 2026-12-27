import type { ByokSealResult } from "@tars/protocol";
import { CompactEncrypt, importJWK } from "jose";

export async function sealed(
  made: ByokSealResult,
  o: {
    readonly provider: string;
    readonly key: string;
    readonly baseUrl?: string | null;
    readonly alg?: string;
    readonly enc?: string;
    readonly payload?: object;
  },
): Promise<{ seal: string; jwe: string }> {
  const plain = o.payload ?? {
    seal: made.seal,
    provider: o.provider,
    baseUrl: o.baseUrl ?? null,
    key: o.key,
  };
  const alg = o.alg ?? "ECDH-ES";
  const jwe = await new CompactEncrypt(new TextEncoder().encode(JSON.stringify(plain)))
    .setProtectedHeader({ alg, enc: o.enc ?? "A256GCM" })
    .encrypt(await importJWK(made.jwk, alg));
  return { seal: made.seal, jwe };
}
