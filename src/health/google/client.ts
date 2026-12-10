// Google Health API v4 client: local-day windows, pagination, a 4 req/s limiter and retries. Adapted from the client
// removed in 2129db1 (src/google/client.ts; pattern from Hælan's api/client.ts). Reads only: Pulse writes nothing to
// Google on iOS yet.
//
// Times are unix seconds and days are local `YYYY-MM-DD`. Errors carry status and code only (oauth.ts), never a token
// or a body.
import { addDays, localDay, localMidnight, wall } from "@/lib/time";
import { DATA_TYPES, type DataType, type DataTypeId, type FilterMember } from "./catalogue";
import { errorCode, FETCH_TIMEOUT_MS, GoogleError, parseJson } from "./oauth";

const API = "https://health.googleapis.com/v4/users/me/dataTypes";
const MIN_GAP_MS = 250; // 4 req/s, under the documented 5 QPS per user
const MAX_TRIES = 5; // per request, for 429, 5xx and network failures
const BACKOFF_MS = 1000;
/** Longest Retry-After waited out inside a run. A longer one fails the read now; the next sync tries again. */
const MAX_WAIT_MS = 60_000;
const MAX_PAGES = 1000; // a nextPageToken that never advances must not loop forever
/** Longest dailyRollUp range. */
const ROLLUP_MAX_DAYS = 14;

/** Where the access token comes from (token.ts). */
export type TokenSource = { getAccessToken(): Promise<string>; refresh(): Promise<string>; markRevoked(): Promise<void> };

// --- Local days ---------------------------------------------------------------------------------

/** The first local midnight at or after `s`. */
function ceilMidnight(s: number, tz: string): number {
  const m = localMidnight(localDay(s, tz), tz);
  return m >= s ? m : localMidnight(addDays(localDay(s, tz), 1), tz);
}

export type TimeWindow = { start: number; end: number };

/** Splits [from, to) at local midnights into windows of at most `maxDays` local days, with no gap or overlap. */
export function localWindows(from: number, to: number, maxDays: number, tz: string): TimeWindow[] {
  const out: TimeWindow[] = [];
  let day = localDay(from, tz);
  for (let start = from; start < to; ) {
    day = addDays(day, maxDays);
    const end = Math.min(to, localMidnight(day, tz));
    if (end <= start) continue; // only in a zone whose midnight falls in a DST gap
    out.push({ start, end });
    start = end;
  }
  return out;
}

const civilDate = (day: string) => {
  const [year, month, d] = day.split("-").map(Number);
  return { date: { year, month, day: d } };
};

/** `<snake_type>.<member> >= X AND < Y`. Civil members are written in `tz`; `date` rounds the end up to a whole day. */
export function buildFilter(type: DataTypeId, member: FilterMember, w: TimeWindow, tz: string): string {
  const field = `${type.replaceAll("-", "_")}.${member}`;
  const [lo, hi] =
    member === "date"
      ? [localDay(w.start, tz), localDay(ceilMidnight(w.end, tz), tz)]
      : member === "interval.civil_start_time"
        ? [w.start, w.end].map((s) => {
            const { day, time } = wall(s, tz);
            return `${day}T${time}`;
          })
        : [w.start, w.end].map((s) => new Date(s * 1000).toISOString());
  return `${field} >= "${lo}" AND ${field} < "${hi}"`;
}

// --- Client -------------------------------------------------------------------------------------

async function refreshOrRevoke(tokens: TokenSource): Promise<string> {
  try {
    return await tokens.refresh();
  } catch (err) {
    if (err instanceof GoogleError && err.code === "auth_revoked") await tokens.markRevoked();
    throw err;
  }
}

export type ClientDeps = {
  tokens: TokenSource;
  timeZone: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Milliseconds. */
  now?: () => number;
  /** Attempts per request for 429, 5xx and network failures. */
  maxTries?: number;
};

/** One per source: the 4 req/s limiter lives in the instance, so concurrent reads share it. */
export function createGoogleClient({
  tokens,
  timeZone: tz,
  fetch: fetchFn = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  maxTries = MAX_TRIES,
}: ClientDeps) {
  let nextSlot = 0;
  async function throttle() {
    const t = now();
    const wait = Math.max(0, nextSlot - t);
    nextSlot = Math.max(t, nextSlot) + MIN_GAP_MS;
    if (wait) await sleep(wait);
  }

  function retryAfterMs(header: string | null): number | undefined {
    if (!header) return undefined;
    const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - now();
    return Number.isNaN(ms) ? undefined : ms;
  }

  /** The 200 body. One forced refresh on 401, then `auth_revoked`; 429 waits Retry-After; 5xx backs off. */
  async function request(url: string, where: string, body?: string): Promise<string> {
    let tries = 0; // failed attempts that may be retried: 429, 5xx, network
    let refreshed = false;
    let force = false; // set for the one attempt right after a 401
    for (;;) {
      const token = force ? await refreshOrRevoke(tokens) : await tokens.getAccessToken();
      force = false;
      await throttle();
      let res: Response;
      // AbortSignal.timeout is not in React Native's AbortSignal: an AbortController and a timer do the same.
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS);
      try {
        res = await fetchFn(url, {
          method: body ? "POST" : "GET",
          headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
          body,
          signal: abort.signal,
        });
        // Inside the try: a body cut off mid-read is a network failure too.
        if (res.ok) return await res.text();
      } catch {
        if (++tries >= maxTries) throw new GoogleError("network", undefined, where);
        await sleep(BACKOFF_MS * 2 ** (tries - 1));
        continue;
      } finally {
        clearTimeout(timer);
      }
      const { status } = res;
      if (status === 401) {
        if (refreshed) {
          await tokens.markRevoked();
          throw new GoogleError("auth_revoked", status, where);
        }
        refreshed = force = true;
        continue;
      }
      if ((status === 429 || status >= 500) && ++tries < maxTries) {
        const after = status === 429 ? retryAfterMs(res.headers.get("retry-after")) : undefined;
        if (after !== undefined && after > MAX_WAIT_MS) throw new GoogleError(errorCode(parseJson(await res.text())) ?? "http_429", status, where);
        await sleep(Math.min(MAX_WAIT_MS, Math.max(0, after ?? BACKOFF_MS * 2 ** (tries - 1))));
        continue;
      }
      throw new GoogleError(errorCode(parseJson(await res.text())) ?? `http_${status}`, status, where);
    }
  }

  /** Parses a 200 body; one that is not the expected envelope is an error, never "no data". */
  function readPage(body: string, key: string, where: string): { points: unknown[]; next?: string } {
    const j = parseJson(body);
    if (typeof j !== "object" || j === null) throw new GoogleError("bad_response", 200, where);
    const { [key]: pts = [], nextPageToken: next } = j as Record<string, unknown>;
    if (!Array.isArray(pts)) throw new GoogleError("bad_response", 200, where);
    return { points: pts, next: typeof next === "string" && next ? next : undefined };
  }

  /** Every data point of `type` in [from, to) (unix seconds), split into local-day windows of at most the type's `maxDays`. */
  async function list(type: DataTypeId, from: number, to: number): Promise<unknown[]> {
    const t: DataType = DATA_TYPES[type];
    if (!t.member) throw new GoogleError("unsupported_action", undefined, `${type} list`);
    const out: unknown[] = [];
    for (const w of localWindows(from, to, t.maxDays, tz)) {
      const filter = buildFilter(type, t.member, w, tz);
      let pageToken: string | undefined;
      let pages = 0;
      do {
        if (++pages > MAX_PAGES) throw new GoogleError("too_many_pages", undefined, type);
        const q = new URLSearchParams({ filter, pageSize: String(t.pageSize), ...(pageToken && { pageToken }) });
        const page = readPage(await request(`${API}/${type}/dataPoints?${q}`, type), "dataPoints", type);
        out.push(...page.points);
        pageToken = page.next;
      } while (pageToken);
    }
    return out;
  }

  /**
   * `dailyRollUp` for civil days [fromDay, toDay) (exclusive end), in ranges of at most ROLLUP_MAX_DAYS. One POST per
   * range: rollups do not paginate. Days with no data are omitted.
   */
  async function dailyRollUp(type: DataTypeId, fromDay: string, toDay: string): Promise<unknown[]> {
    const t: DataType = DATA_TYPES[type];
    if (!t.dailyRollUp) throw new GoogleError("unsupported_action", undefined, `${type} dailyRollUp`);
    const out: unknown[] = [];
    for (let day = fromDay; day < toDay; ) {
      const step = Math.min(t.maxDays, ROLLUP_MAX_DAYS);
      const end = addDays(day, step) < toDay ? addDays(day, step) : toDay;
      const req = JSON.stringify({ range: { start: civilDate(day), end: civilDate(end) } });
      const body = await request(`${API}/${type}/dataPoints:dailyRollUp`, `${type} dailyRollUp`, req);
      out.push(...readPage(body, "rollupDataPoints", `${type} dailyRollUp`).points);
      day = end;
    }
    return out;
  }

  return { list, dailyRollUp };
}

export type GoogleClient = ReturnType<typeof createGoogleClient>;
