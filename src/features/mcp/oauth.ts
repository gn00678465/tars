/**
 * tars's OAuth for MCP servers, in place of pi-mcp's two-half sign-in and its auth provider:
 * those send discovery, registration and refresh requests through the global fetch on some paths
 * (oauth/sign-in.js flowOptions, oauth/auth-provider.js refresh). Built on
 * authorizeMcp instead, every request takes the fetch given here, which is guardedFetch.
 * The owner's own client when the server has one (tokens.ts McpOwnClient), otherwise DCR with
 * client_name "tars"; no Client ID Metadata Document.
 */
import type { AuthProvider, McpFetch } from "@earendil-works/pi-mcp";
import {
  authorizeMcp,
  McpOAuthAuthorizationRequiredError,
  McpOAuthProvider,
  parseWwwAuthenticate,
  type McpAuthorizationResponse,
  type McpOAuthState,
  type McpOAuthStateStore,
  type McpSignInRedirect,
} from "@earendil-works/pi-mcp/oauth";
import type { McpOwnClient } from "./tokens.ts";

/** Same bound as pi-mcp's OAUTH_REQUEST_TIMEOUT_MS; through the signal, so it covers reading the body. */
export const OAUTH_REQUEST_MS = 15_000;

/** Access tokens this close to expiry are refreshed before they are sent. */
const REFRESH_SKEW_MS = 30_000;

/** A redirect URI for a provider that never redirects: refreshing with a DCR client ignores it. */
const NO_REDIRECT = "http://127.0.0.1/callback";

export const timed =
  (fetch: McpFetch): McpFetch =>
  (input, init) => {
    const timeout = AbortSignal.timeout(OAUTH_REQUEST_MS);
    return fetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
  };

interface OAuthDeps {
  readonly serverUrl: string;
  readonly store: McpOAuthStateStore;
  readonly fetch: McpFetch;
  /** Read each time a provider is made, so a refresh uses the client the keyring holds now. */
  readonly client?: () => Promise<McpOwnClient | undefined>;
}

/** pi-mcp's provider ignores stored state whose serverUrl differs from its own, as it writes it. */
const own = (serverUrl: string) => String(new URL(serverUrl));

/** With the owner's client, pi-mcp neither registers one nor stores it in the state. */
const provider = async (
  d: OAuthDeps,
  redirectUrl: string,
  onRedirect: (url: URL) => void = () => {},
) => {
  const client = await d.client?.();
  return new McpOAuthProvider({
    serverUrl: d.serverUrl,
    redirectUrl,
    clientMetadata: { client_name: "tars" },
    ...(client === undefined
      ? {}
      : {
          clientId: client.clientId,
          ...(client.clientSecret === undefined ? {} : { clientSecret: client.clientSecret }),
        }),
    store: d.store,
    onRedirect,
  });
};

/**
 * The first value of a sign-in attempt's own store: discovery and a client registered for
 * `redirectUrl` from what the keyring holds, never its tokens, state or verifier.
 */
export function seedSignIn(
  saved: McpOAuthState | undefined,
  serverUrl: string,
  redirectUrl: string,
): McpOAuthState {
  const seed: McpOAuthState = { serverUrl: own(serverUrl) };
  if (saved?.serverUrl !== seed.serverUrl) return seed;
  if (saved.discovery !== undefined) seed.discovery = saved.discovery;
  const client = saved.clientInformation;
  if (
    client !== undefined &&
    "redirect_uris" in client &&
    client.redirect_uris.includes(redirectUrl)
  )
    seed.clientInformation = client;
  return seed;
}

/**
 * The browser step. No refresh first: a server that needs a sign-in was just added, unlinked, or
 * its refresh already failed, and its old token must not come back.
 */
export async function beginSignIn(
  d: OAuthDeps & { readonly redirectUrl: string },
): Promise<McpSignInRedirect> {
  let authorizationUrl: URL | undefined;
  const p = await provider(d, d.redirectUrl, (url) => {
    authorizationUrl = url;
  });
  await authorizeMcp(p, { serverUrl: d.serverUrl, fetch: d.fetch, skipRefresh: true });
  if (authorizationUrl === undefined) throw new Error("授權伺服器沒有給授權網址");
  const scope = authorizationUrl.searchParams.get("scope");
  return {
    kind: "redirect",
    authorizationUrl: authorizationUrl.href,
    redirectUrl: authorizationUrl.searchParams.get("redirect_uri") ?? d.redirectUrl,
    state: await p.state(),
    ...(scope ? { scope } : {}),
  };
}

/** Exchanges the code into the attempt's own store; the caller decides whether it reaches the keyring. */
export async function finishSignIn(
  d: OAuthDeps & {
    readonly authorization: McpSignInRedirect;
    readonly response: McpAuthorizationResponse;
  },
): Promise<void> {
  if (d.response.state !== d.authorization.state) throw new Error("授權回應屬於另一次授權");
  if ((await d.store.load())?.oauthState !== d.authorization.state)
    throw new Error("這台 MCP server 之後又開始了另一次授權");
  await authorizeMcp(await provider(d, d.authorization.redirectUrl), {
    serverUrl: d.serverUrl,
    fetch: d.fetch,
    scope: d.authorization.scope,
    authorizationRedirectUrl: d.authorization.redirectUrl,
    authorizationCode: d.response.code,
    iss: d.response.iss,
  });
}

export interface McpAuthProvider extends AuthProvider {
  /** Waits for a refresh in flight, so a rotated refresh token is saved before shutdown. */
  settled(): Promise<void>;
}

/**
 * Bearer tokens for one connection. One refresh at a time; a request whose token another one
 * already replaced just retries. A refresh never registers a client or starts a browser step
 * (refreshOnly), unlike pi-mcp's adapter of a provider. When the owner must sign in again it throws
 * McpOAuthAuthorizationRequiredError before anything is sent.
 */
export function authProvider(d: OAuthDeps): McpAuthProvider {
  let refreshing: Promise<void> | undefined;
  const refresh = (stale: string | undefined, resourceMetadataUrl?: URL) => {
    refreshing ??= (async () => {
      const state = await d.store.load();
      if (state?.tokens?.access_token !== stale) return;
      if (!state?.tokens?.refresh_token) throw new McpOAuthAuthorizationRequiredError();
      const client = state.clientInformation;
      const redirect =
        client !== undefined && "redirect_uris" in client
          ? (client.redirect_uris[0] ?? NO_REDIRECT)
          : NO_REDIRECT;
      const result = await authorizeMcp(await provider(d, redirect), {
        serverUrl: d.serverUrl,
        fetch: d.fetch,
        refreshOnly: true,
        ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
      });
      if (result === "REDIRECT") throw new McpOAuthAuthorizationRequiredError();
    })().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  };
  return {
    token: async () => {
      await refreshing?.catch(() => undefined);
      const state = await d.store.load();
      const token = state?.tokens?.access_token;
      const expired =
        state?.tokensExpireAt !== undefined && state.tokensExpireAt - REFRESH_SKEW_MS <= Date.now();
      if (!expired || !state?.tokens?.refresh_token) return token;
      try {
        await refresh(token);
      } catch (err) {
        if (err instanceof McpOAuthAuthorizationRequiredError) throw err;
        // A network failure falls through: the old token goes out and a 401 decides.
      }
      return (await d.store.load())?.tokens?.access_token;
    },
    onUnauthorized: async (ctx) => {
      const challenge = parseWwwAuthenticate(ctx.response.headers.get("www-authenticate"));
      // A refresh keeps the granted scope, so more scope needs a new sign-in.
      if (challenge.error === "insufficient_scope") throw new McpOAuthAuthorizationRequiredError();
      await refresh(ctx.token, challenge.resourceMetadataUrl);
    },
    settled: async () => {
      await refreshing?.catch(() => undefined);
    },
  };
}
