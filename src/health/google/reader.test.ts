// The iOS reader over a scripted Google client: which calls it makes, the per-day cache that lets an interrupted first
// import resume, and a refused type left out without failing the read.
import { describe, expect, it, vi } from "vitest";
import type { GoogleClient } from "./client";
import { GoogleError } from "./oauth";
import { CACHE_AFTER_S, CACHE_TTL_MS, createReader, type DayCache } from "./reader";
import sleepJson from "./__fixtures__/sleep.json";
import hrvJson from "./__fixtures__/daily-heart-rate-variability.json";
import heartRateJson from "./__fixtures__/heart-rate.json";

const TZ = "Asia/Kolkata";
const NOW = Date.parse("2026-10-20T06:00:00Z");
const FIXTURES: Record<string, unknown[]> = { sleep: sleepJson.dataPoints, "daily-heart-rate-variability": hrvJson.dataPoints, "heart-rate": heartRateJson.dataPoints };

function client(refuse: string[] = []) {
  const list = vi.fn(async (type: string) => {
    if (refuse.includes(type)) throw new GoogleError("PERMISSION_DENIED", 403, type);
    return FIXTURES[type] ?? [];
  });
  const dailyRollUp = vi.fn(async () => [] as unknown[]);
  return { list, dailyRollUp } as unknown as GoogleClient & { list: typeof list; dailyRollUp: typeof dailyRollUp };
}

function memoryCache(): DayCache & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return { entries, get: async (k) => entries.get(k) ?? null, set: async (k, v) => void entries.set(k, v), prune: async () => {} };
}

const range = { start: new Date("2026-09-29T18:30:00Z"), end: new Date("2026-10-02T18:30:00Z") };

describe("reader", () => {
  it("reads a type's Google points and returns Health Connect records", async () => {
    const r = createReader({ client: client(), timeZone: () => TZ, now: () => NOW });
    const hrv = await r.readAll("HeartRateVariabilityRmssd", range);
    expect(hrv.map((x) => x.heartRateVariabilityMillis).sort()).toEqual([41.5, 44.5]);
  });

  it("the sleep a nightly type needs is listed once for the sync's range", async () => {
    const g = client();
    const r = createReader({ client: g, timeZone: () => TZ, now: () => NOW });
    await Promise.all([r.readAll("SleepSession", range), r.readAll("HeartRateVariabilityRmssd", range), r.readAll("RespiratoryRate", range)]);
    expect(g.list.mock.calls.filter(([type]) => type === "sleep")).toHaveLength(1);
  });

  it("a type Google refuses is left out through onSkipped, and reported", async () => {
    const refused = vi.fn();
    const r = createReader({ client: client(["heart-rate"]), timeZone: () => TZ, now: () => NOW, onRefused: refused });
    const skipped = vi.fn();
    expect(await r.readAll("HeartRate", range, { onSkipped: skipped })).toEqual([]);
    expect(skipped).toHaveBeenCalledWith(range);
    expect(refused).toHaveBeenCalledWith("HeartRate", 403);
  });

  it("any other failure is thrown: the sync fails and tries again next time", async () => {
    const g = client();
    g.list.mockRejectedValueOnce(new GoogleError("network"));
    const r = createReader({ client: g, timeZone: () => TZ, now: () => NOW });
    await expect(r.readAll("HeartRate", range)).rejects.toThrow("network");
  });

  it("a past day's heart rate is cached, so an interrupted import resumes without reading it again", async () => {
    const cache = memoryCache();
    const g = client();
    const old = { start: range.start, end: new Date(NOW - (CACHE_AFTER_S + 60) * 1000) };
    const first = createReader({ client: g, timeZone: () => TZ, now: () => NOW, cache });
    const records = await first.readAll("HeartRate", old);
    expect(cache.entries.size).toBe(1);

    // The app was killed: a new reader (a new process) finds the day.
    const second = createReader({ client: g, timeZone: () => TZ, now: () => NOW + 60_000, cache });
    expect(await second.readAll("HeartRate", old)).toEqual(records);
    expect(g.list).toHaveBeenCalledTimes(1);

    // Past its time, the entry is read again.
    const later = createReader({ client: g, timeZone: () => TZ, now: () => NOW + CACHE_TTL_MS + 1, cache });
    await later.readAll("HeartRate", old);
    expect(g.list).toHaveBeenCalledTimes(2);
  });

  it("recent days are never cached: the sync re-reads them on every run", async () => {
    const cache = memoryCache();
    const r = createReader({ client: client(), timeZone: () => TZ, now: () => NOW, cache });
    await r.readAll("HeartRate", { start: new Date(NOW - 86_400_000), end: new Date(NOW) });
    await r.readAll("SleepSession", range);
    expect(cache.entries.size).toBe(0);
  });

  it("types Google can't read return nothing and make no request", async () => {
    const g = client();
    const r = createReader({ client: g, timeZone: () => TZ, now: () => NOW });
    expect(await r.readAll("MenstruationFlow", range)).toEqual([]);
    expect(await r.readAll("BloodPressure", range)).toEqual([]);
    expect(g.list).not.toHaveBeenCalled();
  });

  it("roll-up types ask for every local day the range touches", async () => {
    const g = client();
    const r = createReader({ client: g, timeZone: () => TZ, now: () => NOW });
    await r.readAll("TotalCaloriesBurned", range);
    // 2026-09-30 00:00 to 2026-10-03 00:00 local: three days, end exclusive.
    expect(g.dailyRollUp).toHaveBeenCalledWith("total-calories", "2026-09-30", "2026-10-03");
  });
});
