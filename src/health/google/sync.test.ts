// End to end on iOS: the Health Connect sync (sync.ts) over the Google source (connect.ios.ts), with the pulse web app's
// Google fixtures in place of the network. Checks the rows Pulse stores, and that later syncs re-read recent days.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCOPES } from "./oauth";
import sleepJson from "./__fixtures__/sleep.json";
import exerciseJson from "./__fixtures__/exercise.json";
import heartRateJson from "./__fixtures__/heart-rate.json";
import stepsJson from "./__fixtures__/steps.json";
import hrvJson from "./__fixtures__/daily-heart-rate-variability.json";
import rhrJson from "./__fixtures__/daily-resting-heart-rate.json";
import respJson from "./__fixtures__/daily-respiratory-rate.json";
import caloriesJson from "./__fixtures__/total-calories.dailyRollUp.json";

// The phone's zone: the iOS source reads Google's civil days in it.
vi.hoisted(() => void (process.env.TZ = "Asia/Kolkata"));

const storage = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (k: string) => storage.get(k) ?? null,
    setItem: async (k: string, v: string) => void storage.set(k, v),
    multiSet: async (kv: [string, string][]) => kv.forEach(([k, v]) => storage.set(k, v)),
    multiRemove: async (ks: string[]) => ks.forEach((k) => storage.delete(k)),
    removeItem: async (k: string) => void storage.delete(k),
  },
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: { googleIosClientId: "1234-abc.apps.googleusercontent.com" } } } }));
vi.mock("expo-crypto", () => ({ CryptoDigestAlgorithm: {}, CryptoEncoding: {}, digestStringAsync: vi.fn(), getRandomBytes: vi.fn() }));
vi.mock("expo-file-system", () => ({ Directory: class { exists = false; list = () => []; }, File: class { exists = false; }, Paths: {} }));
vi.mock("expo-web-browser", () => ({ openAuthSessionAsync: vi.fn(), openBrowserAsync: vi.fn() }));
vi.mock("@/lib/telemetry", () => ({ report: vi.fn() }));
const session = JSON.stringify({ accessToken: "at", expiresAt: 4_000_000_000, refreshToken: "rt", scope: SCOPES.join(" ") });
vi.mock("expo-secure-store", () => ({ AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 0, getItemAsync: async () => session, setItemAsync: async () => {}, deleteItemAsync: async () => {} }));

// The network: each Google type answers its fixture; heart rate and steps only inside the asked range.
const at = (p: unknown, path: string) => path.split(".").reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], p);
const LISTS: Record<string, { points: unknown[]; time?: string }> = {
  sleep: { points: sleepJson.dataPoints },
  exercise: { points: exerciseJson.dataPoints },
  "heart-rate": { points: heartRateJson.dataPoints, time: "heartRate.sampleTime.physicalTime" },
  steps: { points: stepsJson.dataPoints, time: "steps.interval.startTime" },
  "daily-heart-rate-variability": { points: hrvJson.dataPoints },
  "daily-resting-heart-rate": { points: rhrJson.dataPoints },
  "daily-respiratory-rate": { points: respJson.dataPoints },
};
const list = vi.fn(async (type: string, from: number, to: number) => {
  const t = LISTS[type];
  if (!t) return [];
  if (!t.time) return t.points;
  return t.points.filter((p) => {
    const s = Date.parse(String(at(p, t.time!))) / 1000;
    return s >= from && s < to;
  });
});
const dailyRollUp = vi.fn(async (type: string) => (type === "total-calories" ? caloriesJson.rollupDataPoints : []));
vi.mock("@/health/google/client", () => ({ createGoogleClient: () => ({ list, dailyRollUp }) }));
// sync.ts imports `@/health/connect`, which Metro resolves to connect.ios.ts on iOS.
vi.mock("@/health/connect", async () => await import("@/health/connect.ios"));

const { MemoryStore } = await import("@/data/memory");
const { syncHealthConnect } = await import("@/health/sync");

const TZ = "Asia/Kolkata";
const NOW = new Date("2026-10-02T12:00:00Z");

describe("the sync over Google on iOS", () => {
  beforeEach(() => {
    storage.clear();
    list.mockClear();
    // The source stamps its token with the clock, so the clock has to agree with the sync's `now`.
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  });
  afterEach(() => void vi.useRealTimers());

  it("imports nights, nightly readings, heart rate, steps, workouts and calories", async () => {
    const store = new MemoryStore();
    const r = await syncHealthConnect(store, { timeZone: TZ, now: NOW, historyDays: 5 });
    expect(r.warnings.filter((w) => w.startsWith("skipped_records"))).toEqual([]);
    expect(r.counts.full).toBe(1);

    const sessions = await store.allSessions();
    expect(sessions.filter((s) => s.isMain).map((s) => s.day).sort()).toEqual(["2026-09-30", "2026-10-01", "2026-10-02"]);
    const metrics = Object.fromEntries((await store.allMetrics()).map((m) => [m.day, m]));
    expect(metrics["2026-10-01"]).toMatchObject({ hrvMs: 41.5, respBpm: 14.2, calories: 2311 });
    expect(metrics["2026-10-02"].hrvMs).toBe(44.5);
    expect(metrics["2026-10-01"].steps).toBe(140);
    expect((await store.allExercises()).map((e) => [e.day, e.type])).toEqual([["2026-10-01", "RUNNING"]]);
    expect(r.counts.hr).toBeGreaterThan(0);
  });

  it("a later sync re-reads the recent days, never the whole history and never 'unchanged'", async () => {
    const store = new MemoryStore();
    await syncHealthConnect(store, { timeZone: TZ, now: NOW, historyDays: 5 });
    const r = await syncHealthConnect(store, { timeZone: TZ, now: new Date(NOW.getTime() + 15 * 60_000), historyDays: 5 });
    expect(r.unchanged).toBeUndefined();
    expect(r.counts.full).toBeUndefined();
    expect(r.from).toBe("2026-09-29");
  });
});
