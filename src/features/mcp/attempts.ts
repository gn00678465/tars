/**
 * Sign-ins in progress, in memory only: each has its own state store, so its `state` and PKCE
 * verifier never meet another attempt's (one pi-mcp provider per store), and neither reaches the
 * keyring or the database.
 * - The verifier and `state` are useful for 15 minutes only.
 * - After tars serve restarts, an old authorization URL comes back as `state`; the owner presses
 *   sign-in again. Credentials already stored are not affected.
 * - Nothing is left behind in the keyring for anyone to clean up.
 */
import type { MemoryOAuthStateStore, McpSignInRedirect } from "@earendil-works/pi-mcp/oauth";

export const ATTEMPT_MS = 15 * 60_000;

export type SignInVia =
  | { readonly kind: "web" }
  | { readonly kind: "loopback"; readonly redirectUrl: string };

export interface Attempt {
  readonly serverId: string;
  readonly seq: number;
  readonly authEpoch: number;
  readonly store: MemoryOAuthStateStore;
  readonly authorization: McpSignInRedirect;
  readonly redirectUrl: string;
  readonly via: SignInVia;
  readonly startedAt: number;
}

export class Attempts {
  private readonly latest = new Map<string, number>();
  private readonly pending = new Map<string, Attempt>();

  constructor(private readonly now: () => number) {}

  /** The last seq handed out for this server; a newer sign-in counts from the moment it gets one. */
  latestSeq(serverId: string): number {
    return this.latest.get(serverId) ?? 0;
  }

  /** Only inside serial(serverId). */
  allocate(serverId: string): number {
    const seq = this.latestSeq(serverId) + 1;
    this.latest.set(serverId, seq);
    return seq;
  }

  private expired = (a: Attempt) => this.now() - a.startedAt > ATTEMPT_MS;

  private sweep(): void {
    for (const [state, a] of this.pending) if (this.expired(a)) this.pending.delete(state);
  }

  /** Registers `a` in place of every other attempt for its server. */
  register(a: Attempt): void {
    this.sweep();
    this.removeFor(a.serverId);
    this.pending.set(a.authorization.state, a);
  }

  /**
   * Takes the attempt for `state` out, with no await between finding and deleting it, so two
   * identical responses arriving together cannot both claim it.
   */
  claim(state: string): Attempt | "missing" | "expired" {
    const a = this.pending.get(state);
    if (a === undefined) return "missing";
    this.pending.delete(state);
    const late = this.expired(a);
    this.sweep();
    return late ? "expired" : a;
  }

  removeFor(serverId: string): void {
    for (const [state, a] of this.pending) if (a.serverId === serverId) this.pending.delete(state);
  }

  /** A registered, unexpired attempt that is still the newest one handed out. */
  signInPending(serverId: string): boolean {
    for (const a of this.pending.values())
      if (a.serverId === serverId && !this.expired(a) && a.seq === this.latestSeq(serverId))
        return true;
    return false;
  }
}
