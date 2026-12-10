// The iOS OAuth flow over a scripted browser sheet and token endpoint: PKCE, the redirect check, renewal and revocation.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { GoogleError, isIdentityScope, SCOPES } from "./oauth";
import { codeFromRedirect, consentUrl, createGoogleAuth, redirectUri, reversedClientId, type AuthDeps } from "./token";

const CLIENT = "1234-abc.apps.googleusercontent.com";
const T = 1_800_000_000_000;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function setup(over: Partial<AuthDeps> = {}) {
  const secure = new Map<string, string>();
  let clock = T;
  let sentUrl = "";
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body));
    if (String(url).endsWith("/revoke")) return new Response("", { status: 200 });
    if (body.get("grant_type") === "authorization_code") return json({ access_token: "at1", refresh_token: "rt1", expires_in: 3600, scope: SCOPES.join(" ") });
    return json({ access_token: "at2", expires_in: 3600 });
  });
  const deps: AuthDeps = {
    clientId: CLIENT,
    secure: { get: async (k) => secure.get(k) ?? null, set: async (k, v) => void secure.set(k, v), remove: async (k) => void secure.delete(k) },
    openAuthSession: vi.fn(async (url: string, redirect: string) => {
      sentUrl = url;
      const state = new URL(url).searchParams.get("state");
      return { type: "success", url: `${redirect}?state=${state}&code=c0de` };
    }),
    randomBytes: (n) => new Uint8Array(n).fill(7),
    sha256Base64: async (text) => createHash("sha256").update(text).digest("base64"),
    fetch: fetch as unknown as typeof globalThis.fetch,
    now: () => clock,
    ...over,
  };
  return { auth: createGoogleAuth(deps), deps, fetch, secure, tick: (ms: number) => (clock += ms), sentUrl: () => sentUrl };
}

describe("consent", () => {
  it("asks for health scopes only, with PKCE S256, back to the reversed client id", () => {
    const q = new URL(consentUrl({ clientId: CLIENT, state: "st", challenge: "ch" })).searchParams;
    expect(q.get("scope")!.split(" ")).toEqual(SCOPES);
    expect(SCOPES.some(isIdentityScope)).toBe(false);
    expect([q.get("client_id"), q.get("redirect_uri"), q.get("code_challenge_method"), q.get("response_type")]).toEqual([CLIENT, "com.googleusercontent.apps.1234-abc:/oauthredirect", "S256", "code"]);
    expect(reversedClientId(CLIENT)).toBe("com.googleusercontent.apps.1234-abc");
  });

  it("a redirect this app did not start, or a refusal, is an error", () => {
    expect(() => codeFromRedirect("x:/o?state=other&code=1", "st")).toThrow("state_mismatch");
    expect(() => codeFromRedirect("x:/o?state=st&error=access_denied", "st")).toThrow("cancelled");
    expect(codeFromRedirect("x:/o?state=st&code=abc", "st")).toBe("abc");
  });

  it("connect exchanges the code with its verifier and keeps the tokens in the secure store", async () => {
    const { auth, fetch, secure, sentUrl } = setup();
    expect((await auth.connect()).scope).toEqual(SCOPES);
    const challenge = new URL(sentUrl()).searchParams.get("code_challenge")!;
    const exchange = new URLSearchParams(String(fetch.mock.calls[0][1]?.body));
    const verifier = exchange.get("code_verifier")!;
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(challenge);
    expect(exchange.get("redirect_uri")).toBe(redirectUri(CLIENT));
    expect([...secure.values()].join()).toContain("rt1");
    expect(await auth.getAccessToken()).toBe("at1");
  });

  it("a cancelled sheet grants nothing", async () => {
    const { auth } = setup({ openAuthSession: async () => ({ type: "cancel" }) });
    await expect(auth.connect()).rejects.toMatchObject({ code: "cancelled" });
    expect(await auth.grant()).toBeNull();
  });
});

describe("tokens", () => {
  it("an expiring token is renewed with the refresh token, once for concurrent callers", async () => {
    const { auth, fetch, tick } = setup();
    await auth.connect();
    tick(3600_000);
    const [a, b] = await Promise.all([auth.getAccessToken(), auth.getAccessToken()]);
    expect([a, b]).toEqual(["at2", "at2"]);
    expect(fetch.mock.calls.filter(([, init]) => String(init?.body).includes("refresh_token"))).toHaveLength(1);
  });

  it("invalid_grant marks the grant dead: every later call needs a new consent", async () => {
    const { auth, fetch, tick } = setup();
    await auth.connect();
    fetch.mockResolvedValueOnce(json({ error: "invalid_grant" }, 400));
    tick(3600_000);
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "auth_revoked" });
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: "auth_revoked" });
    expect(await auth.grant()).toMatchObject({ revoked: true });
  });

  it("not connected is its own error; disconnect revokes and forgets", async () => {
    const { auth, fetch } = setup();
    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(GoogleError);
    await auth.connect();
    await auth.disconnect();
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/revoke"))).toBe(true);
    expect(await auth.grant()).toBeNull();
  });
});
