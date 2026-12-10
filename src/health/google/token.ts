// The Google access token on iOS: authorization code with PKCE in an ASWebAuthenticationSession sheet (expo-web-browser),
// redirected to the iOS client's reversed client id scheme; the code and later the refresh token are exchanged at
// Google's token endpoint without a secret (native clients have none). Adapted from the token code removed in 2129db1
// (src/google/token.ts), iOS half only.
//
// - getAccessToken(): a token valid right now, renewed first when it expires within a minute. Throws
//   GoogleError("not_connected") with no grant, GoogleError("auth_revoked") once the grant is dead.
// - refresh(): forces a renewal (the client calls it once, right after a 401).
// - markRevoked(): records that the grant is dead, so every later getAccessToken() throws auth_revoked until the
//   person connects again.
//
// Tokens live only in the secure store (and in memory while the app runs), never in a log or an error message. Health
// scopes only: nothing about the Google account is asked for or kept.
import { errorCode, FETCH_TIMEOUT_MS, GoogleError, parseJson, SCOPES } from "./oauth";
import type { TokenSource } from "./client";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const SESSION_KEY = "pulse.google.session";
/** A token this close to its expiry counts as expired. */
export const EXPIRY_MARGIN_S = 60;

/** The reversed client id: the URL scheme Google redirects to on iOS (`com.googleusercontent.apps.<id>`). */
export const reversedClientId = (clientId: string) => clientId.split(".").reverse().join(".");
/** Where Google sends the consent back. The scheme is registered in the app config (app.config.ts). */
export const redirectUri = (clientId: string) => `${reversedClientId(clientId)}:/oauthredirect`;

/** What the secure store keeps. `revokedAt` (unix s) once the grant is dead. */
export type Session = { accessToken: string; expiresAt: number; refreshToken: string; scope: string; revokedAt?: number | null };

export const isFresh = (s: Session, nowS: number) => s.expiresAt > nowS + EXPIRY_MARGIN_S;

/** The SCOPES Google granted, in SCOPES order: anything else in the answer is dropped. */
export const grantedOf = (granted: Iterable<string>) => {
  const g = new Set(granted);
  return SCOPES.filter((s) => g.has(s));
};

export const base64url = (b64: string) => b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const bytesToBase64url = (bytes: Uint8Array) => base64url(btoa(String.fromCharCode(...bytes)));

/** Google's consent URL for the iOS client: code flow, PKCE S256, health scopes only, the account chooser every time. */
export function consentUrl(o: { clientId: string; state: string; challenge: string }): string {
  const q = new URLSearchParams({
    client_id: o.clientId,
    redirect_uri: redirectUri(o.clientId),
    response_type: "code",
    scope: SCOPES.join(" "),
    code_challenge: o.challenge,
    code_challenge_method: "S256",
    state: o.state,
    // The account chooser, then the consent screen, which is what returns a refresh token.
    prompt: "select_account consent",
  });
  return `${AUTH_URL}?${q}`;
}

/** The code in Google's redirect. Throws `cancelled` when the person said no, `state_mismatch` for a redirect this app did not start. */
export function codeFromRedirect(url: string, state: string): string {
  const q = new URLSearchParams(url.slice(url.indexOf("?") + 1).split("#")[0]);
  if (q.get("state") !== state) throw new GoogleError("state_mismatch", undefined, "consent");
  const error = q.get("error");
  if (error) throw new GoogleError(error === "access_denied" ? "cancelled" : (errorCode({ error }) ?? "failed"), undefined, "consent");
  const code = q.get("code");
  if (!code) throw new GoogleError("failed", undefined, "consent");
  return code;
}

/** One POST to Google's token endpoint. Errors carry Google's code only. */
export async function tokenRequest(fetchFn: typeof fetch, params: Record<string, string>, nowS: number, where: string) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetchFn(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString(), signal: abort.signal });
    text = await res.text();
  } catch {
    throw new GoogleError("network", undefined, where);
  } finally {
    clearTimeout(timer);
  }
  const body = parseJson(text) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; scope?: unknown } | undefined;
  if (!res.ok) {
    const code = errorCode(body) ?? `http_${res.status}`;
    // Only invalid_grant means the grant is dead. A 5xx is Google having a bad day, not a revocation.
    throw new GoogleError(code === "invalid_grant" ? "auth_revoked" : code, res.status, where);
  }
  if (typeof body?.access_token !== "string" || typeof body.expires_in !== "number") throw new GoogleError("bad_token_response", res.status, where);
  return {
    accessToken: body.access_token,
    expiresAt: nowS + body.expires_in,
    refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : undefined,
    scope: typeof body.scope === "string" ? body.scope : undefined,
  };
}

export type SecureStore = { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<void>; remove(key: string): Promise<void> };

export type AuthDeps = {
  clientId: string;
  secure: SecureStore;
  openAuthSession(url: string, redirect: string): Promise<{ type: string; url?: string }>;
  randomBytes(n: number): Uint8Array;
  /** base64 (standard alphabet, padded) of SHA-256 over the UTF-8 string. */
  sha256Base64(text: string): Promise<string>;
  fetch?: typeof fetch;
  /** Milliseconds. */
  now?: () => number;
};

export type GoogleAuth = TokenSource & {
  /** Interactive: Google's account chooser and consent. Resolves the granted scopes; throws a GoogleError (`cancelled`, `no_scopes`, `network`, ...). */
  connect(): Promise<{ scope: string[] }>;
  /** Revokes the grant at Google where it can, then forgets the tokens. Never throws. */
  disconnect(): Promise<void>;
  /** The granted scopes, and whether the grant is dead (needs a new consent). Null when not connected. */
  grant(): Promise<{ scope: string[]; revoked: boolean } | null>;
};

function parseSession(raw: string | null): Session | null {
  const s = raw ? (parseJson(raw) as Partial<Session> | undefined) : undefined;
  return typeof s?.accessToken === "string" && typeof s.expiresAt === "number" && typeof s.refreshToken === "string" && typeof s.scope === "string" ? (s as Session) : null;
}

export function createGoogleAuth(deps: AuthDeps): GoogleAuth {
  const { clientId, secure, fetch: fetchFn = fetch, now = Date.now } = deps;
  const nowS = () => Math.floor(now() / 1000);
  const redirect = redirectUri(clientId);
  let session: Session | null | undefined; // undefined until read from the secure store
  let renewing: Promise<string> | null = null;

  const load = async () => (session !== undefined ? session : (session = parseSession(await secure.get(SESSION_KEY))));
  const save = async (s: Session | null) => {
    session = s;
    await (s ? secure.set(SESSION_KEY, JSON.stringify(s)) : secure.remove(SESSION_KEY));
  };

  async function live(): Promise<Session> {
    const s = await load();
    if (!s) throw new GoogleError("not_connected");
    if (s.revokedAt) throw new GoogleError("auth_revoked");
    return s;
  }

  async function renew(): Promise<string> {
    const old = await live();
    try {
      const t = await tokenRequest(fetchFn, { client_id: clientId, refresh_token: old.refreshToken, grant_type: "refresh_token" }, nowS(), "token refresh");
      await save({ ...old, accessToken: t.accessToken, expiresAt: t.expiresAt, refreshToken: t.refreshToken ?? old.refreshToken });
      return t.accessToken;
    } catch (err) {
      if (err instanceof GoogleError && err.code === "auth_revoked") await auth.markRevoked();
      throw err;
    }
  }

  /** One renewal at a time: concurrent reads may ask together. */
  const renewOnce = () => (renewing ??= renew().finally(() => (renewing = null)));

  const auth: GoogleAuth = {
    async getAccessToken() {
      const s = await live();
      return isFresh(s, nowS()) ? s.accessToken : renewOnce();
    },

    refresh: renewOnce,

    async markRevoked() {
      const s = await load();
      if (s && !s.revokedAt) await save({ ...s, revokedAt: nowS() });
    },

    async grant() {
      const s = await load();
      return s ? { scope: s.scope.split(/\s+/).filter(Boolean), revoked: !!s.revokedAt } : null;
    },

    async connect() {
      const verifier = bytesToBase64url(deps.randomBytes(32)); // 43 characters, the RFC 7636 minimum
      const state = bytesToBase64url(deps.randomBytes(16));
      const challenge = base64url(await deps.sha256Base64(verifier));
      const r = await deps.openAuthSession(consentUrl({ clientId, state, challenge }), redirect);
      if (r.type !== "success" || !r.url) throw new GoogleError("cancelled", undefined, "consent");
      const code = codeFromRedirect(r.url, state);
      const t = await tokenRequest(fetchFn, { client_id: clientId, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirect }, nowS(), "token exchange");
      if (!t.refreshToken) throw new GoogleError("no_refresh_token", undefined, "token exchange");
      const scope = grantedOf((t.scope ?? SCOPES.join(" ")).split(/\s+/));
      if (!scope.length) throw new GoogleError("no_scopes", undefined, "consent");
      await save({ accessToken: t.accessToken, expiresAt: t.expiresAt, refreshToken: t.refreshToken, scope: scope.join(" "), revokedAt: null });
      return { scope };
    },

    async disconnect() {
      const s = await load().catch(() => null);
      if (s) {
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), 10_000);
        try {
          // Revoking the refresh token revokes the whole grant.
          const res = await fetchFn(REVOKE_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: s.refreshToken }).toString(), signal: abort.signal });
          await res.text();
        } catch {
          // Best effort: offline, or already revoked. The person can also remove Pulse under Google Account › Third-party access.
        } finally {
          clearTimeout(timer);
        }
      }
      await save(null).catch(() => {});
    },
  };
  return auth;
}
