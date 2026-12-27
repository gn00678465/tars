import { byokSealed, type ByokSealed, type ByokSealResult } from "@tars/protocol";
import { compactDecrypt, exportJWK, generateKeyPair, type CryptoKey } from "jose";

export const SEAL_TTL_MS = 5 * 60_000;

interface Seal {
  readonly id: string;
  readonly privateKey: CryptoKey;
  readonly expiresAt: number;
}

/**
 * The one-time keys a page encrypts a provider's key to: one per connection, the newest, in this
 * process's memory only. The first try to open one uses it up, whatever comes of it.
 */
export class Seals {
  private readonly byConn = new Map<string, Seal>();

  constructor(
    private readonly now: () => number,
    private readonly newId: () => string,
  ) {}

  async issue(conn: string): Promise<ByokSealResult> {
    const { publicKey, privateKey } = await generateKeyPair("ECDH-ES", { crv: "P-256" });
    const { x, y } = await exportJWK(publicKey);
    if (x === undefined || y === undefined) throw new Error("no coordinates in a P-256 key");
    const seal = { id: this.newId(), privateKey, expiresAt: this.now() + SEAL_TTL_MS };
    this.byConn.set(conn, seal);
    return {
      seal: seal.id,
      jwk: { kty: "EC", crv: "P-256", x, y },
      expiresAt: seal.expiresAt,
    };
  }

  async open(
    conn: string,
    sent: { readonly seal: string; readonly jwe: string },
  ): Promise<ByokSealed | undefined> {
    const seal = this.byConn.get(conn);
    if (seal?.id !== sent.seal) return undefined;
    this.byConn.delete(conn);
    if (this.now() >= seal.expiresAt) return undefined;
    try {
      const { plaintext } = await compactDecrypt(sent.jwe, seal.privateKey, {
        keyManagementAlgorithms: ["ECDH-ES"],
        contentEncryptionAlgorithms: ["A256GCM"],
      });
      const opened = byokSealed.safeParse(JSON.parse(new TextDecoder().decode(plaintext)));
      return opened.success && opened.data.seal === seal.id ? opened.data : undefined;
    } catch {
      return undefined;
    }
  }

  forget(conn: string): void {
    this.byConn.delete(conn);
  }

  clear(): void {
    this.byConn.clear();
  }
}
