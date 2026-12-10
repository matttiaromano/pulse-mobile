// Google Health API: the scope list, the error type and the response parsers, shared by the token, the client and the
// iOS source. Adapted from the Google code removed in 2129db1 (src/google/oauth.ts).
//
// Hygiene rule: errors and logs carry a status and a short code only, never a token or a response body. JSON.parse's
// own error quotes the input, so bodies are parsed through parseJson.

export const FETCH_TIMEOUT_MS = 30_000;

/**
 * The scopes Pulse asks for on iOS: every read scope the screens use, health scopes only (never `openid`, `email` or
 * `profile`: there are no accounts here). Nutrition has no read-only scope that lists the logs: `nutrition.writeonly` is
 * the one that lets dataPoints.list return food and hydration entries, so it is asked for although Pulse writes nothing.
 */
export const SCOPES = [
  "activity_and_fitness.readonly",
  "health_metrics_and_measurements.readonly",
  "sleep.readonly",
  "nutrition.readonly",
  "nutrition.writeonly",
].map((s) => `https://www.googleapis.com/auth/googlehealth.${s}`);

/** Scopes that name the person. No request holds one. */
export const isIdentityScope = (s: string) => ["openid", "email", "profile"].includes(s) || s.includes("/auth/userinfo.");

/**
 * `code` is ours (`auth_revoked`, `not_connected`, `http_503`, ...) or Google's own error code (`invalid_grant`,
 * `INVALID_ARGUMENT`). Safe to store in `sync_state.last_error` and to report.
 */
export class GoogleError extends Error {
  override name = "GoogleError";
  constructor(
    readonly code: string,
    readonly status?: number,
    where?: string,
  ) {
    super(`[google] ${where ? `${where}: ` : ""}${code}${status ? ` (HTTP ${status})` : ""}`);
  }
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Google's error code from a token-endpoint (`{error: "invalid_grant"}`) or API (`{error: {status, details}}`) body. */
export function errorCode(body: unknown): string | undefined {
  const e = (body as { error?: unknown } | null | undefined)?.error;
  const { details, status } = (e ?? {}) as { status?: unknown; details?: unknown };
  const reason = Array.isArray(details) ? details.find((d) => d?.reason)?.reason : undefined;
  const code = typeof e === "string" ? e : (reason ?? status);
  // Only enum-shaped codes: a free-text field must never reach a log.
  return typeof code === "string" && /^[A-Za-z_]{1,64}$/.test(code) ? code : undefined;
}
