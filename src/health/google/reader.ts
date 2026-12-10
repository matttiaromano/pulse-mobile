// Reads one Health Connect record type for a range from the Google Health API and converts it (convert.ts). The iOS
// source's readAll is this. Injected client, cache and clock, so it runs in Node for the tests.
//
// - Sleep and workout points are kept for a few minutes per range: the nightly readings are stamped on the night's end
//   and distance and active calories split around workouts, and the sync asks for those types over the same range.
// - Heart rate and steps of a range that ended days ago are cached on disk as converted records (the first import reads
//   them a day at a time: 180 days, most of its ~1,000 requests). An import cut short (the app killed, the network gone)
//   finds the days it already read and goes on from there. Entries expire after CACHE_TTL_MS.
// - A type Google refuses (403: a scope the person didn't grant; 400/404: a type the account or API lacks) is left out
//   through `onSkipped`, as Health Connect's malformed records are, so one type never stops the sync.
import type { RecordResult } from "react-native-health-connect";
import type { ReadType } from "@/health/readTypes";
import type { Range, ReadOptions } from "@/health/source";
import { addDays, localDay } from "@/lib/time";
import type { DataTypeId } from "./catalogue";
import type { GoogleClient } from "./client";
import * as c from "./convert";
import { GoogleError } from "./oauth";

/** A small key-value store on disk for the per-day cache. */
export type DayCache = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  /** Removes the entries written before `before` (ms). */
  prune(before: number): Promise<void>;
};

/** How long a cached day lasts: long enough to resume an interrupted first import, short enough to never go stale. */
export const CACHE_TTL_MS = 3 * 86_400_000;
/** Only ranges that ended at least this long ago are cached: the sync re-reads the last days on every run. */
export const CACHE_AFTER_S = 5 * 86_400;
/** How long sleep and workout points are reused for other types of the same range. */
const MEMO_MS = 10 * 60_000;
const SKIP_STATUSES = new Set([400, 403, 404]);

export type ReaderDeps = {
  client: GoogleClient;
  timeZone: () => string;
  cache?: DayCache;
  now?: () => number;
  /** Told of a Google type refused with `status` (left out of the sync). */
  onRefused?: (googleType: string, status: number) => void;
};

export function createReader(deps: ReaderDeps) {
  const { client, cache, now = Date.now } = deps;
  const memo = new Map<string, { at: number; points: Promise<unknown[]> }>();

  const secs = (d: Date) => Math.floor(d.getTime() / 1000);

  /** Listed points of one Google type over the range. */
  function listed(type: DataTypeId, range: Range): Promise<unknown[]> {
    const key = `${type}:${range.start.getTime()}:${range.end.getTime()}`;
    const hit = memo.get(key);
    if (hit && now() - hit.at < MEMO_MS) return hit.points;
    const points = client.list(type, secs(range.start), secs(range.end));
    if (type === "sleep" || type === "exercise") {
      for (const [k, v] of memo) if (now() - v.at >= MEMO_MS) memo.delete(k);
      memo.set(key, { at: now(), points });
      points.catch(() => memo.delete(key));
    }
    return points;
  }

  /** Daily roll-up points for every local day the range touches. */
  function rolled(type: DataTypeId, range: Range): Promise<unknown[]> {
    const tz = deps.timeZone();
    const from = localDay(secs(range.start), tz);
    const last = localDay(Math.max(secs(range.start), secs(range.end) - 1), tz);
    return client.dailyRollUp(type, from, addDays(last, 1));
  }

  /** Sleep for the nights the range's daily readings belong to: a night is listed by its end. */
  const nights = async (range: Range) => c.nightsByWakeDay(await listed("sleep", range), deps.timeZone());

  async function convert<T extends ReadType>(type: T, range: Range): Promise<RecordResult<T>[]> {
    const tz = deps.timeZone();
    const ctx = async (): Promise<c.NightContext> => ({ tz, nights: await nights(range) });
    let out: unknown[];
    switch (type as ReadType) {
      case "SleepSession": out = c.convertSleep(await listed("sleep", range)); break;
      case "HeartRate": out = c.convertHeartRate(await listed("heart-rate", range)); break;
      case "Steps": out = c.convertSteps(await listed("steps", range)); break;
      case "RestingHeartRate": out = c.convertRestingHeartRate(await listed("daily-resting-heart-rate", range), await ctx()); break;
      case "HeartRateVariabilityRmssd": out = c.convertHrv(await listed("daily-heart-rate-variability", range), await ctx()); break;
      case "RespiratoryRate": out = c.convertRespiratoryRate(await listed("daily-respiratory-rate", range), await ctx()); break;
      case "OxygenSaturation": out = c.convertOxygenSaturation(await listed("daily-oxygen-saturation", range), await ctx()); break;
      case "SkinTemperature": out = c.convertSkinTemperature(await listed("daily-sleep-temperature-derivations", range), await ctx()); break;
      case "Vo2Max": {
        const [daily, run] = await Promise.all([listed("daily-vo2-max", range), listed("run-vo2-max", range).catch(skipOr([]))]);
        out = c.convertVo2Max(daily, run, await ctx());
        break;
      }
      case "Weight": out = c.convertWeight(await listed("weight", range), tz); break;
      case "BodyFat": out = c.convertBodyFat(await listed("body-fat", range), tz); break;
      case "ExerciseSession": out = c.convertExercises(await listed("exercise", range)); break;
      case "Distance": out = c.convertDistance(await rolled("distance", range), await listed("exercise", range).catch(skipOr([])), tz); break;
      case "ActiveCaloriesBurned": out = c.convertActiveCalories(await rolled("active-energy-burned", range), await listed("exercise", range).catch(skipOr([])), tz); break;
      case "TotalCaloriesBurned": out = c.convertTotalCalories(await rolled("total-calories", range), tz); break;
      case "FloorsClimbed": out = c.convertFloors(await rolled("floors", range), tz); break;
      case "ElevationGained": out = c.convertElevation(await rolled("altitude", range), tz); break;
      case "BloodGlucose": out = c.convertBloodGlucose(await rolled("blood-glucose", range), tz); break;
      case "BodyTemperature": out = c.convertBodyTemperature(await rolled("core-body-temperature", range), tz); break;
      case "Hydration": out = c.convertHydration(await listed("hydration-log", range)); break;
      case "Nutrition": out = c.convertNutrition(await listed("nutrition-log", range)); break;
      default: out = [];
    }
    return out as RecordResult<T>[];
  }

  /** A refused secondary read (run VO2 max, the workouts a split needs) counts as empty; anything else is thrown. */
  function skipOr<T>(empty: T) {
    return (e: unknown): T => {
      if (e instanceof GoogleError && e.status !== undefined && SKIP_STATUSES.has(e.status)) return empty;
      throw e;
    };
  }

  const cacheable = (type: ReadType, range: Range) => !!cache && (type === "HeartRate" || type === "Steps") && secs(range.end) <= now() / 1000 - CACHE_AFTER_S;

  return {
    async readAll<T extends ReadType>(type: T, range: Range, opts: ReadOptions = {}): Promise<RecordResult<T>[]> {
      if (c.PLAN[type].kind === "none") return [];
      const key = `${type}:${range.start.toISOString()}:${range.end.toISOString()}`;
      if (cacheable(type, range)) {
        const hit = await cache!.get(key).catch(() => null);
        if (hit) {
          const entry = JSON.parse(hit) as { at: number; records: RecordResult<T>[] };
          if (now() - entry.at < CACHE_TTL_MS) return entry.records;
        }
      }
      try {
        const records = await convert(type, range);
        if (cacheable(type, range)) await cache!.set(key, JSON.stringify({ at: now(), records })).catch(() => {});
        return records;
      } catch (e) {
        if (e instanceof GoogleError && e.status !== undefined && SKIP_STATUSES.has(e.status)) {
          deps.onRefused?.(type, e.status);
          opts.onSkipped?.(range);
          return [];
        }
        throw e;
      }
    },

    /** Drops cached days past their time. */
    prune: () => cache?.prune(now() - CACHE_TTL_MS) ?? Promise.resolve(),
  };
}

export type GoogleReader = ReturnType<typeof createReader>;
