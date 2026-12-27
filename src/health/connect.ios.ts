// The iOS health source: the Google Health API in place of Health Connect (src/health/source.ts). Metro resolves
// `@/health/connect` to this file on iOS. The data points are converted into Health Connect's record shapes
// (google/convert.ts), so the sync, the import mapping and the scores are the ones Android runs.
//
// Health Connect's permission sheet becomes Google's consent screen (OAuth with PKCE in an ASWebAuthenticationSession);
// the change feed becomes "re-read from the last sync" (Google has none); writes are not supported yet.
import Constants from "expo-constants";
import { CryptoDigestAlgorithm, CryptoEncoding, digestStringAsync, getRandomBytes } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import { openAuthSessionAsync } from "expo-web-browser";
import { Linking } from "react-native";
import type { RecordResult } from "react-native-health-connect";
import { report } from "@/lib/telemetry";
import { createGoogleClient } from "./google/client";
import { PLAN, SCOPE_OF } from "./google/convert";
import { createReader, type DayCache } from "./google/reader";
import { createGoogleAuth } from "./google/token";
import { GoogleError } from "./google/oauth";
import { READ_TYPES, type ReadType } from "./readTypes";
import type { Availability, ChangesPage, HealthSource, PermissionState, Range, ReadOptions } from "./source";

export { READ_TYPES, skippedTypes, skippedWarning, type ReadType } from "./readTypes";
export type { Availability, PermissionState, Range, ReadOptions } from "./source";

/** The iOS OAuth client id (app.config.ts puts GOOGLE_IOS_CLIENT_ID here); empty in a build made without one. */
const CLIENT_ID: string = (Constants.expoConfig?.extra as { googleIosClientId?: string } | undefined)?.googleIosClientId ?? "";

// Readable after the first unlock (a later background sync runs with the phone locked), never restored onto another device.
const SECURE: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

export const googleAuth = createGoogleAuth({
  clientId: CLIENT_ID,
  secure: {
    get: (key) => SecureStore.getItemAsync(key, SECURE),
    set: (key, value) => SecureStore.setItemAsync(key, value, SECURE),
    remove: (key) => SecureStore.deleteItemAsync(key, SECURE),
  },
  openAuthSession: (url, redirect) => openAuthSessionAsync(url, redirect),
  randomBytes: (n) => getRandomBytes(n),
  sha256Base64: (text) => digestStringAsync(CryptoDigestAlgorithm.SHA256, text, { encoding: CryptoEncoding.BASE64 }),
});

const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** Converted heart rate and steps of past days, so an interrupted first import resumes (google/reader.ts). */
function fileCache(): DayCache {
  const dir = new Directory(Paths.cache, "google-days");
  const file = (key: string) => new File(dir, `${key.replace(/[^A-Za-z0-9]/g, "_")}.json`);
  return {
    async get(key) {
      const f = file(key);
      return f.exists ? f.text() : null;
    },
    async set(key, value) {
      if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
      file(key).write(value);
    },
    async prune(before) {
      if (!dir.exists) return;
      for (const entry of dir.list()) if (entry instanceof File && (entry.lastModified ?? 0) < before) entry.delete();
    },
  };
}

const reader = createReader({
  client: createGoogleClient({ tokens: googleAuth, timeZone: deviceTimeZone() }),
  timeZone: deviceTimeZone,
  cache: fileCache(),
  onRefused: (type, status) => void report("google.read_refused", { type, status }),
});
void reader.prune().catch(() => {});

export async function availability(): Promise<Availability> {
  return CLIENT_ID ? "available" : "unavailable";
}

export async function ensureInitialized(): Promise<boolean> {
  return !!CLIENT_ID;
}

/** Types Google has a read for; the rest (lean mass, blood pressure, the cycle log) are neither granted nor missing. */
const READABLE = READ_TYPES.filter((t) => PLAN[t].kind !== "none");

/** Granted: the readable types whose scope the grant holds. Google keeps the whole history, so `history` is always true. */
export async function permissionState(): Promise<PermissionState> {
  const grant = await googleAuth.grant();
  const scopes = new Set(grant && !grant.revoked ? grant.scope : []);
  const granted = READABLE.filter((t) => (SCOPE_OF[t] ?? []).some((s) => scopes.has(s)));
  return { granted, missing: READABLE.filter((t) => !granted.includes(t)), history: true, background: false };
}

/** Google's consent screen. A cancel grants nothing (the caller shows its "nothing granted" state). */
export async function askPermissions(): Promise<PermissionState> {
  try {
    await googleAuth.connect();
  } catch (e) {
    if (e instanceof GoogleError && e.code === "cancelled") return permissionState();
    void report("google.connect_failed", { code: e instanceof GoogleError ? e.code : "internal" });
    throw e;
  }
  return permissionState();
}

/** Background reads are not set up on iOS yet. */
export const askBackgroundPermission = permissionState;

/**
 * Where the person sees and removes what Pulse may read: Google Account › Third-party connections. Opened in Safari, not
 * an in-app browser: Safari shares its cookies with the sign-in session, so the person arrives signed in.
 */
export function openHealthConnectSettings(): Promise<boolean> {
  return Linking.openURL("https://myaccount.google.com/connections").then(() => true, () => false);
}

/** Workouts recorded in Pulse are not written back on iOS yet. */
export async function exerciseWriteAllowed(_ask: boolean): Promise<boolean> {
  return false;
}

export async function saveExercise(_w: { clientRecordId: string; start: number; end: number; exerciseType: number; title: string }): Promise<string | null> {
  return null;
}

export async function deleteExercise(_id: string): Promise<void> {
  throw new Error("healthUnavailable");
}

export function readAll<T extends ReadType>(type: T, range: Range, opts: ReadOptions = {}): Promise<RecordResult<T>[]> {
  return reader.readAll(type, range, opts);
}

export const isReadRefused = (e: unknown) => e instanceof GoogleError && e.status === 403;

export const isQuotaExceeded = (e: unknown) => e instanceof GoogleError && e.status === 429;

// Google has no change feed. The token is the time it was taken; reading it back reports "a write RESYNC_DAYS before that
// time", so the sync widens its window back to there and picks up what Fitbit uploaded late, never skips as unchanged,
// and never sees deletions beyond the window it re-reads (nights and logs in it are replaced, as on Android).
const TOKEN_PREFIX = "google:";
/** Each sync re-reads this many days before the last one. */
const RESYNC_DAYS = 3;

export async function changesToken(_types: ReadType[]): Promise<string | null> {
  return `${TOKEN_PREFIX}${new Date().toISOString()}`;
}

export async function changesPage(token: string): Promise<ChangesPage> {
  const at = token.startsWith(TOKEN_PREFIX) ? token.slice(TOKEN_PREFIX.length) : null;
  // A token from another source (a restored backup) is expired: the whole window is read again.
  if (!at || !Number.isFinite(Date.parse(at))) return { expired: true, upserted: [], deletedIds: [], nextToken: token, hasMore: false };
  const from = new Date(Date.parse(at) - RESYNC_DAYS * 86_400_000).toISOString();
  return { expired: false, upserted: [{ time: from }], deletedIds: [], nextToken: await changesToken([]) as string, hasMore: false };
}

// Compile-time check that this module meets the source contract.
const _contract: typeof import("./connect.ios") extends HealthSource ? true : never = true;
void _contract;
