// Pure conversion: Google Health API v4 data points → Health Connect record shapes (RecordResult<T>), so the iOS source
// feeds the same import mapping (src/health/import.ts) as Health Connect on Android. No I/O.
//
// Point shapes from the fixtures of the pulse web app (src/server/sources/google/__fixtures__) and the mapping removed in
// 2129db1 (src/google/map.ts). int64 fields arrive as JSON strings and proto3 omits zero, false and empty fields, so every
// read goes through num/str and treats "absent" as "unknown", never as zero.
//
// Where Google has no Health Connect equivalent the record is built to give the same Pulse rows:
//   daily HRV, respiration, SpO2 → one instant reading a minute before the end of the night that ends that day (where
//                                  Fitbit stamps them in Health Connect), so mapMetrics takes them as the night's;
//   nightly temperature          → one SkinTemperature record over that night: Google's baseline, one delta;
//   daily totals (calories, floors, elevation) → one record over the local day;
//   distance, active calories    → only daily roll-ups exist: each workout's own value (its metrics summary) over the
//                                  workout, the rest of the day's total over the rest of the day, so day totals and
//                                  workout values both come out right.
import type { RecordResult } from "react-native-health-connect";
import { ExerciseType, MealType, SleepStageType, type ExerciseTypeName } from "@/health/import";
import type { ReadType } from "@/health/readTypes";
import { addDays, localDay, localMidnight } from "@/lib/time";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Own-property path lookup: the objects come from Google, so "constructor" must not walk the prototype. */
export function at(v: unknown, path: string): unknown {
  for (const k of path.split(".")) {
    if (!isObj(v) || !Object.hasOwn(v, k)) return undefined;
    v = v[k];
  }
  return v;
}

/** A number, or an int64 sent as a string. */
export function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}
const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
const list = (v: unknown) => (Array.isArray(v) ? v : []);

/** Unix seconds of an RFC 3339 instant. */
export function secs(v: unknown): number | null {
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** `YYYY-MM-DD` from a civil `{year, month, day}` (numbers, or numeric strings). */
export function civil(v: unknown): string | null {
  const [y, m, d] = ["year", "month", "day"].map((k) => num(at(v, k)));
  if (y === null || m === null || d === null) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const iso = (s: number) => new Date(s * 1000).toISOString();

/** The body key of a type: `daily-resting-heart-rate` → `dailyRestingHeartRate`. */
export const bodyKey = (type: string) => type.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());

/** Health Connect's record metadata for a point: Google's resource name as the id, the source as origin and device. */
function metadata(p: unknown): { id?: string; dataOrigin: string; device?: { model?: string } } {
  const platform = str(at(p, "dataSource.platform")) ?? "UNKNOWN";
  const app = str(at(p, "dataSource.application.packageName"));
  const model = str(at(p, "dataSource.device.displayName"));
  const id = str(at(p, "name"));
  return { ...(id && { id }), dataOrigin: `google:${platform}${app ? `:${app}` : ""}`, ...(model && { device: { model } }) };
}

const sourceKey = (m: ReturnType<typeof metadata>) => `${m.dataOrigin}|${m.device?.model ?? ""}`;

// ───────────────────────────── nights (the stamp for daily readings) ─────────────────────────────

export type Interval = { startTs: number; endTs: number };

/** The longest sleep ending on each local day, from Google sleep points: where that day's nightly readings belong. */
export function nightsByWakeDay(sleepPoints: unknown[], tz: string): Map<string, Interval> {
  const out = new Map<string, Interval>();
  for (const p of sleepPoints) {
    const startTs = secs(at(p, "sleep.interval.startTime"));
    const endTs = secs(at(p, "sleep.interval.endTime"));
    if (startTs === null || endTs === null || endTs <= startTs) continue;
    const day = localDay(endTs, tz);
    const cur = out.get(day);
    if (!cur || endTs - startTs > cur.endTs - cur.startTs) out.set(day, { startTs, endTs });
  }
  return out;
}

/** Local 06:00 of `day`: inside mapMetrics' morning window (00:00–12:00) when no night ends that day. */
const morningOf = (day: string, tz: string) => localMidnight(day, tz) + 6 * 3600;
/** Where a daily reading for `day` is stamped: a minute before its night's end, else that morning. */
const stampOf = (day: string, nights: Map<string, Interval>, tz: string) => {
  const n = nights.get(day);
  return n ? n.endTs - 60 : morningOf(day, tz);
};

// ───────────────────────────── sleep ─────────────────────────────

const STAGE: Record<string, number> = {
  AWAKE: SleepStageType.AWAKE,
  // Fitbit's classic (unstaged) nights: restless counts as awake, as Fitbit's own minutesAwake does.
  RESTLESS: SleepStageType.AWAKE,
  ASLEEP: SleepStageType.SLEEPING,
  LIGHT: SleepStageType.LIGHT,
  DEEP: SleepStageType.DEEP,
  REM: SleepStageType.REM,
};

export function convertSleep(points: unknown[]): RecordResult<"SleepSession">[] {
  const out: RecordResult<"SleepSession">[] = [];
  for (const p of points) {
    const o = at(p, "sleep");
    const start = secs(at(o, "interval.startTime"));
    const end = secs(at(o, "interval.endTime"));
    if (!isObj(o) || start === null || end === null || end <= start) continue;
    const stages = list(o.stages).flatMap((s) => {
      const a = secs(at(s, "startTime"));
      const b = secs(at(s, "endTime"));
      if (a === null || b === null || b <= a) return [];
      return [{ startTime: iso(a), endTime: iso(b), stage: STAGE[String(at(s, "type"))] ?? SleepStageType.UNKNOWN }];
    });
    out.push({ startTime: iso(start), endTime: iso(end), stages, title: undefined, metadata: metadata(p) } as unknown as RecordResult<"SleepSession">);
  }
  return out;
}

// ───────────────────────────── heart rate and steps ─────────────────────────────

/** Heart-rate samples, one record per source holding its samples in time order (as Health Connect batches them). */
export function convertHeartRate(points: unknown[]): RecordResult<"HeartRate">[] {
  const bySource = new Map<string, { meta: ReturnType<typeof metadata>; samples: { t: number; bpm: number }[] }>();
  for (const p of points) {
    const t = secs(at(p, "heartRate.sampleTime.physicalTime"));
    const bpm = num(at(p, "heartRate.beatsPerMinute"));
    if (t === null || bpm === null || bpm <= 0) continue;
    const meta = metadata(p);
    delete meta.id; // samples have no stable id; a record without one is never deduplicated away
    const key = sourceKey(meta);
    let src = bySource.get(key);
    if (!src) bySource.set(key, (src = { meta, samples: [] }));
    src.samples.push({ t, bpm: Math.round(bpm) });
  }
  return [...bySource.values()].map(({ meta, samples }) => {
    samples.sort((a, b) => a.t - b.t);
    return {
      startTime: iso(samples[0].t),
      endTime: iso(samples[samples.length - 1].t),
      samples: samples.map((s) => ({ time: iso(s.t), beatsPerMinute: s.bpm })),
      metadata: meta,
    } as unknown as RecordResult<"HeartRate">;
  });
}

export function convertSteps(points: unknown[]): RecordResult<"Steps">[] {
  const out: RecordResult<"Steps">[] = [];
  for (const p of points) {
    const start = secs(at(p, "steps.interval.startTime"));
    const end = secs(at(p, "steps.interval.endTime"));
    const count = num(at(p, "steps.count"));
    if (start === null || end === null || count === null || count <= 0 || end < start) continue;
    out.push({ startTime: iso(start), endTime: iso(end), count: Math.round(count), metadata: metadata(p) } as unknown as RecordResult<"Steps">);
  }
  return out;
}

// ───────────────────────────── daily readings ─────────────────────────────

/** Each point's payload and its local day: a `date` type's civil date, a sample type's sample day. */
function daily(points: unknown[], type: string, tz: string): { p: unknown; o: Obj; day: string; t: number | null }[] {
  const out: { p: unknown; o: Obj; day: string; t: number | null }[] = [];
  for (const p of points) {
    const o = at(p, bodyKey(type));
    if (!isObj(o)) continue;
    const t = secs(at(o, "sampleTime.physicalTime"));
    const day = civil(o.date) ?? (t === null ? null : localDay(t, tz));
    if (day) out.push({ p, o, day, t });
  }
  return out;
}

export type NightContext = { tz: string; nights: Map<string, Interval> };

export function convertRestingHeartRate(points: unknown[], { tz, nights }: NightContext): RecordResult<"RestingHeartRate">[] {
  return daily(points, "daily-resting-heart-rate", tz).flatMap(({ p, o, day }) => {
    const bpm = num(o.beatsPerMinute);
    return bpm === null || bpm <= 0 ? [] : [{ time: iso(stampOf(day, nights, tz)), beatsPerMinute: Math.round(bpm), metadata: metadata(p) } as unknown as RecordResult<"RestingHeartRate">];
  });
}

export function convertHrv(points: unknown[], { tz, nights }: NightContext): RecordResult<"HeartRateVariabilityRmssd">[] {
  return daily(points, "daily-heart-rate-variability", tz).flatMap(({ p, o, day }) => {
    // The night's average RMSSD is what Recovery's baseline uses (as on the web); the deep-sleep value is not mixed in.
    const ms = num(o.averageHeartRateVariabilityMilliseconds);
    return ms === null || ms <= 0 ? [] : [{ time: iso(stampOf(day, nights, tz)), heartRateVariabilityMillis: ms, metadata: metadata(p) } as unknown as RecordResult<"HeartRateVariabilityRmssd">];
  });
}

export function convertRespiratoryRate(points: unknown[], { tz, nights }: NightContext): RecordResult<"RespiratoryRate">[] {
  return daily(points, "daily-respiratory-rate", tz).flatMap(({ p, o, day }) => {
    const rate = num(o.breathsPerMinute);
    return rate === null || rate <= 0 ? [] : [{ time: iso(stampOf(day, nights, tz)), rate, metadata: metadata(p) } as unknown as RecordResult<"RespiratoryRate">];
  });
}

export function convertOxygenSaturation(points: unknown[], { tz, nights }: NightContext): RecordResult<"OxygenSaturation">[] {
  return daily(points, "daily-oxygen-saturation", tz).flatMap(({ p, o, day }) => {
    const percentage = num(o.averagePercentage);
    return percentage === null || percentage <= 0 ? [] : [{ time: iso(stampOf(day, nights, tz)), percentage, metadata: metadata(p) } as unknown as RecordResult<"OxygenSaturation">];
  });
}

/** Google's nightly temperature as Health Connect's skin temperature: its baseline, and one delta over the night. */
export function convertSkinTemperature(points: unknown[], { tz, nights }: NightContext): RecordResult<"SkinTemperature">[] {
  return daily(points, "daily-sleep-temperature-derivations", tz).flatMap(({ p, o, day }) => {
    const nightly = num(o.nightlyTemperatureCelsius);
    const baseline = num(o.baselineTemperatureCelsius);
    // Without a baseline the delta is unknown: mapMetrics would read the absolute temperature as a deviation.
    if (nightly === null || baseline === null) return [];
    const n = nights.get(day) ?? { startTs: localMidnight(day, tz), endTs: localMidnight(day, tz) + 12 * 3600 };
    return [{
      startTime: iso(n.startTs),
      endTime: iso(n.endTs),
      baseline: { inCelsius: baseline },
      deltas: [{ time: iso(n.startTs), delta: { inCelsius: nightly - baseline } }],
      measurementLocation: 0,
      metadata: metadata(p),
    } as unknown as RecordResult<"SkinTemperature">];
  });
}

/** Google's VO2 max values are estimates (the daily Cardio Fitness Score and the run estimate): method OTHER, half weight in Pulse Age. */
export function convertVo2Max(dailyPoints: unknown[], runPoints: unknown[], { tz, nights }: NightContext): RecordResult<"Vo2Max">[] {
  const record = (p: unknown, t: number, v: number | null) =>
    v === null || v <= 0 ? [] : [{ time: iso(t), vo2MillilitersPerMinuteKilogram: v, measurementMethod: 0, metadata: metadata(p) } as unknown as RecordResult<"Vo2Max">];
  return [
    ...daily(dailyPoints, "daily-vo2-max", tz).flatMap(({ p, o, day, t }) => record(p, t ?? stampOf(day, nights, tz), num(o.vo2Max))),
    ...daily(runPoints, "run-vo2-max", tz).flatMap(({ p, o, day, t }) => record(p, t ?? stampOf(day, nights, tz), num(o.runVo2Max))),
  ];
}

export function convertWeight(points: unknown[], tz: string): RecordResult<"Weight">[] {
  return daily(points, "weight", tz).flatMap(({ p, o, t }) => {
    const g = num(o.weightGrams);
    return g === null || g <= 0 || t === null ? [] : [{ time: iso(t), weight: { inKilograms: g / 1000, inGrams: g }, metadata: metadata(p) } as unknown as RecordResult<"Weight">];
  });
}

export function convertBodyFat(points: unknown[], tz: string): RecordResult<"BodyFat">[] {
  return daily(points, "body-fat", tz).flatMap(({ p, o, t }) => {
    const pct = num(o.percentage);
    return pct === null || pct <= 0 || t === null ? [] : [{ time: iso(t), percentage: pct, metadata: metadata(p) } as unknown as RecordResult<"BodyFat">];
  });
}

// ───────────────────────────── daily roll-ups ─────────────────────────────

/** A roll-up point's day and value (`path` inside the type's body), or nothing when either is missing. */
export function rollupValues(points: unknown[], type: string, path: string): { day: string; value: number }[] {
  return points.flatMap((p) => {
    const day = civil(at(p, "civilStartTime.date"));
    const value = num(at(at(p, bodyKey(type)), path));
    return day === null || value === null ? [] : [{ day, value }];
  });
}

const dayInterval = (day: string, tz: string): Interval => ({ startTs: localMidnight(day, tz), endTs: localMidnight(addDays(day, 1), tz) });
const ROLLUP_META = { dataOrigin: "google:rollup" };

export function convertTotalCalories(points: unknown[], tz: string): RecordResult<"TotalCaloriesBurned">[] {
  return rollupValues(points, "total-calories", "kcalSum").filter((x) => x.value > 0).map(({ day, value }) => {
    const w = dayInterval(day, tz);
    return { startTime: iso(w.startTs), endTime: iso(w.endTs), energy: { inKilocalories: value }, metadata: ROLLUP_META } as unknown as RecordResult<"TotalCaloriesBurned">;
  });
}

export function convertFloors(points: unknown[], tz: string): RecordResult<"FloorsClimbed">[] {
  return rollupValues(points, "floors", "countSum").filter((x) => x.value > 0).map(({ day, value }) => {
    const w = dayInterval(day, tz);
    return { startTime: iso(w.startTs), endTime: iso(w.endTs), floors: value, metadata: ROLLUP_META } as unknown as RecordResult<"FloorsClimbed">;
  });
}

export function convertElevation(points: unknown[], tz: string): RecordResult<"ElevationGained">[] {
  return rollupValues(points, "altitude", "gainMillimetersSum").filter((x) => x.value > 0).map(({ day, value }) => {
    const w = dayInterval(day, tz);
    return { startTime: iso(w.startTs), endTime: iso(w.endTs), elevation: { inMeters: value / 1000 }, metadata: ROLLUP_META } as unknown as RecordResult<"ElevationGained">;
  });
}

export function convertBloodGlucose(points: unknown[], tz: string): RecordResult<"BloodGlucose">[] {
  return rollupValues(points, "blood-glucose", "bloodGlucoseMilligramsPerDeciliterAvg").filter((x) => x.value > 0).map(({ day, value }) =>
    ({ time: iso(localMidnight(day, tz) + 12 * 3600), level: { inMilligramsPerDeciliter: value }, metadata: ROLLUP_META } as unknown as RecordResult<"BloodGlucose">),
  );
}

export function convertBodyTemperature(points: unknown[], tz: string): RecordResult<"BodyTemperature">[] {
  return rollupValues(points, "core-body-temperature", "temperatureCelsiusAvg").filter((x) => x.value > 0).map(({ day, value }) =>
    ({ time: iso(localMidnight(day, tz) + 12 * 3600), temperature: { inCelsius: value }, metadata: ROLLUP_META } as unknown as RecordResult<"BodyTemperature">),
  );
}

// ───────────────────────────── workouts ─────────────────────────────

/** Google's exercise types that differ from Health Connect's names; the rest match by name, else OTHER_WORKOUT. */
const EXERCISE_ALIAS: Record<string, ExerciseTypeName> = {
  AEROBIC_WORKOUT: "EXERCISE_CLASS",
  ASSAULT_BIKE: "BIKING_STATIONARY",
  BACKPACKING: "HIKING",
  BALLET: "DANCING",
  BALLROOM_DANCE: "DANCING",
  BARRE_CLASS: "EXERCISE_CLASS",
  BODY_WEIGHT: "CALISTHENICS",
  BOOTCAMP: "BOOT_CAMP",
  BREAKDANCING: "DANCING",
  CANOEING: "PADDLING",
  CARDIO_SCULPT: "EXERCISE_CLASS",
  CARDIO_WORKOUT: "EXERCISE_CLASS",
  CIRCUIT_TRAINING: "HIGH_INTENSITY_INTERVAL_TRAINING",
  CLIMBING: "ROCK_CLIMBING",
  CORE_TRAINING: "STRENGTH_TRAINING",
  CROSS_COUNTRY_SKI: "SKIING",
  CROSS_TRAINING: "STRENGTH_TRAINING",
  CROSSFIT: "HIGH_INTENSITY_INTERVAL_TRAINING",
  ELECTRIC_BIKE: "BIKING",
  FIELD_HOCKEY: "ICE_HOCKEY",
  FREE_WEIGHTS: "WEIGHTLIFTING",
  FRISBEE_PLAYING_GENERAL: "FRISBEE_DISC",
  FUNCTIONAL_STRENGTH_TRAINING: "STRENGTH_TRAINING",
  HIIT: "HIGH_INTENSITY_INTERVAL_TRAINING",
  HIP_HOP: "DANCING",
  HOCKEY: "ICE_HOCKEY",
  INCLINE_RUN: "RUNNING_TREADMILL",
  INCLINE_WALK: "WALKING",
  INDOOR_CLIMBING: "ROCK_CLIMBING",
  INTERVAL_WORKOUT: "HIGH_INTENSITY_INTERVAL_TRAINING",
  JAZZ_DANCE: "DANCING",
  JIU_JITSU: "MARTIAL_ARTS",
  JUMPING_ROPE: "JUMP_ROPE",
  KARATE: "MARTIAL_ARTS",
  KAYAKING: "PADDLING",
  KICKBOXING: "BOXING",
  KITESURFING: "SURFING",
  MODERN_DANCE: "DANCING",
  MOUNTAIN_BIKE: "BIKING",
  MUAY_THAI: "MARTIAL_ARTS",
  NORDIC_WALKING: "WALKING",
  OUTDOOR_BIKE: "BIKING",
  PADDLEBOARDING: "PADDLING",
  POWERLIFTING: "WEIGHTLIFTING",
  POWER_WALKING: "WALKING",
  RESISTANCE_BANDS: "STRENGTH_TRAINING",
  ROLLERBLADING: "SKATING",
  ROLLER_SKATING: "SKATING",
  SPEED_SKATING: "ICE_SKATING",
  SPINNING: "BIKING_STATIONARY",
  STAIRCLIMBER: "STAIR_CLIMBING_MACHINE",
  STATIONARY_BIKE: "BIKING_STATIONARY",
  STEP_TRAINING: "STAIR_CLIMBING",
  STROLLER_WALK: "WALKING",
  SWIMMING: "SWIMMING_POOL",
  TABATA_WORKOUT: "HIGH_INTENSITY_INTERVAL_TRAINING",
  TAEKWONDO: "MARTIAL_ARTS",
  TAI_CHI: "MARTIAL_ARTS",
  TANGO: "DANCING",
  TRAIL_RUN: "RUNNING",
  TREADMILL: "RUNNING_TREADMILL",
  TREADMILL_WALK: "WALKING",
  TRX: "STRENGTH_TRAINING",
  ULTIMATE_FRISBEE: "FRISBEE_DISC",
  VOLLEYBALL_BEACH: "VOLLEYBALL",
  WALK_WITH_WEIGHTS: "WALKING",
  WATER_VOLLEYBALL: "VOLLEYBALL",
  WEIGHT_MACHINES: "STRENGTH_TRAINING",
  WEIGHTS: "WEIGHTLIFTING",
  WINDSURFING: "SURFING",
  WORKOUT: "OTHER_WORKOUT",
  YOGA_BIKRAM: "YOGA",
  YOGA_HATHA: "YOGA",
  YOGA_POWER: "YOGA",
  YOGA_VINYASA: "YOGA",
  ZUMBA: "DANCING",
};

/** Health Connect's exercise code for a Google exercise type. */
export function exerciseCode(googleType: string | null): number {
  if (!googleType) return ExerciseType.OTHER_WORKOUT;
  const name = EXERCISE_ALIAS[googleType] ?? (Object.hasOwn(ExerciseType, googleType) ? (googleType as ExerciseTypeName) : "OTHER_WORKOUT");
  return ExerciseType[name];
}

type Workout = { record: RecordResult<"ExerciseSession">; w: Interval; kcal: number | null; metres: number | null };

export function workouts(points: unknown[]): Workout[] {
  const out: Workout[] = [];
  for (const p of points) {
    const o = at(p, "exercise");
    const start = secs(at(o, "interval.startTime"));
    const end = secs(at(o, "interval.endTime"));
    if (!isObj(o) || start === null || end === null || end <= start) continue;
    const mm = num(at(o, "metricsSummary.distanceMillimeters"));
    out.push({
      record: { startTime: iso(start), endTime: iso(end), exerciseType: exerciseCode(str(o.exerciseType)), title: str(o.displayName) ?? undefined, metadata: metadata(p) } as unknown as RecordResult<"ExerciseSession">,
      w: { startTs: start, endTs: end },
      kcal: num(at(o, "metricsSummary.caloriesKcal")),
      metres: mm === null ? null : mm / 1000,
    });
  }
  return out;
}

export const convertExercises = (points: unknown[]) => workouts(points).map((x) => x.record);

/** [w) without the parts `holes` cover, as sorted disjoint intervals. */
export function subtract(w: Interval, holes: Interval[]): Interval[] {
  const out: Interval[] = [];
  let cursor = w.startTs;
  for (const h of [...holes].sort((a, b) => a.startTs - b.startTs)) {
    if (h.endTs <= cursor || h.startTs >= w.endTs) continue;
    if (h.startTs > cursor) out.push({ startTs: cursor, endTs: h.startTs });
    cursor = Math.max(cursor, h.endTs);
  }
  if (cursor < w.endTs) out.push({ startTs: cursor, endTs: w.endTs });
  return out;
}

/**
 * A daily total split between the day's workouts (each its own value, over the workout) and the rest of the day (what
 * the workouts leave of the total, over the time they don't cover, in proportion to length). A workout counts on the day
 * it starts.
 */
function splitDaily(totals: { day: string; value: number }[], ws: Workout[], value: (w: Workout) => number | null, tz: string): { w: Interval; value: number }[] {
  const out: { w: Interval; value: number }[] = [];
  const own = ws.flatMap((x) => {
    const v = value(x);
    return v !== null && v > 0 ? [{ x, v, day: localDay(x.w.startTs, tz) }] : [];
  });
  for (const o of own) out.push({ w: o.x.w, value: o.v });
  for (const { day, value: total } of totals) {
    const mine = own.filter((o) => o.day === day);
    const rest = total - mine.reduce((a, o) => a + o.v, 0);
    if (!(rest > 0)) continue;
    const pieces = subtract(dayInterval(day, tz), ws.map((x) => x.w));
    const length = pieces.reduce((a, p) => a + p.endTs - p.startTs, 0);
    if (length <= 0) continue;
    for (const p of pieces) out.push({ w: p, value: (rest * (p.endTs - p.startTs)) / length });
  }
  return out.sort((a, b) => a.w.startTs - b.w.startTs);
}

export function convertDistance(rollup: unknown[], exercisePoints: unknown[], tz: string): RecordResult<"Distance">[] {
  const totals = rollupValues(rollup, "distance", "millimetersSum").map(({ day, value }) => ({ day, value: value / 1000 }));
  return splitDaily(totals, workouts(exercisePoints), (x) => x.metres, tz).map(({ w, value }) =>
    ({ startTime: iso(w.startTs), endTime: iso(w.endTs), distance: { inMeters: value }, metadata: ROLLUP_META } as unknown as RecordResult<"Distance">),
  );
}

export function convertActiveCalories(rollup: unknown[], exercisePoints: unknown[], tz: string): RecordResult<"ActiveCaloriesBurned">[] {
  const totals = rollupValues(rollup, "active-energy-burned", "kcalSum");
  return splitDaily(totals, workouts(exercisePoints), (x) => x.kcal, tz).map(({ w, value }) =>
    ({ startTime: iso(w.startTs), endTime: iso(w.endTs), energy: { inKilocalories: value }, metadata: ROLLUP_META } as unknown as RecordResult<"ActiveCaloriesBurned">),
  );
}

// ───────────────────────────── water and food ─────────────────────────────

export function convertHydration(points: unknown[]): RecordResult<"Hydration">[] {
  return points.flatMap((p) => {
    const o = at(p, "hydrationLog");
    const start = secs(at(o, "interval.startTime"));
    const end = secs(at(o, "interval.endTime")) ?? start;
    const ml = num(at(o, "amountConsumed.milliliters"));
    return start === null || ml === null || ml <= 0 ? [] : [{ startTime: iso(start), endTime: iso(Math.max(start, end ?? start)), volume: { inMilliliters: ml }, metadata: metadata(p) } as unknown as RecordResult<"Hydration">];
  });
}

const MEAL: Record<string, number> = {
  BEFORE_BREAKFAST: MealType.BREAKFAST,
  BREAKFAST: MealType.BREAKFAST,
  BEFORE_LUNCH: MealType.LUNCH,
  LUNCH: MealType.LUNCH,
  BEFORE_DINNER: MealType.DINNER,
  DINNER: MealType.DINNER,
  AFTER_DINNER: MealType.SNACK,
  SNACK: MealType.SNACK,
};

export function convertNutrition(points: unknown[]): RecordResult<"Nutrition">[] {
  return points.flatMap((p) => {
    const o = at(p, "nutritionLog");
    const start = secs(at(o, "interval.startTime"));
    if (!isObj(o) || start === null) return [];
    const end = secs(at(o, "interval.endTime")) ?? start;
    const grams = (v: unknown) => (num(v) === null ? undefined : { inGrams: num(v)! });
    const protein = list(o.nutrients).find((n) => at(n, "nutrient") === "PROTEIN");
    return [{
      startTime: iso(start),
      endTime: iso(Math.max(start, end)),
      name: str(o.foodDisplayName) ?? undefined,
      mealType: MEAL[String(o.mealType)] ?? MealType.UNKNOWN,
      // proto3 drops a zero, so a food without energy is 0 kcal.
      energy: { inKilocalories: num(at(o, "energy.kcal")) ?? 0 },
      protein: grams(at(protein, "quantity.grams")),
      totalCarbohydrate: grams(at(o, "totalCarbohydrate.grams")),
      totalFat: grams(at(o, "totalFat.grams")),
      metadata: metadata(p),
    } as unknown as RecordResult<"Nutrition">];
  });
}

// ───────────────────────────── which Google type feeds which record type ─────────────────────────────

/** How a record type is read from Google: listed points, a daily roll-up, or not at all (Google has no read for it). */
export type Plan =
  | { kind: "list"; types: readonly string[] }
  | { kind: "rollup"; types: readonly string[] }
  | { kind: "none" };

export const PLAN: Record<ReadType, Plan> = {
  SleepSession: { kind: "list", types: ["sleep"] },
  HeartRate: { kind: "list", types: ["heart-rate"] },
  RestingHeartRate: { kind: "list", types: ["daily-resting-heart-rate"] },
  HeartRateVariabilityRmssd: { kind: "list", types: ["daily-heart-rate-variability"] },
  RespiratoryRate: { kind: "list", types: ["daily-respiratory-rate"] },
  OxygenSaturation: { kind: "list", types: ["daily-oxygen-saturation"] },
  SkinTemperature: { kind: "list", types: ["daily-sleep-temperature-derivations"] },
  Steps: { kind: "list", types: ["steps"] },
  Distance: { kind: "rollup", types: ["distance"] },
  ExerciseSession: { kind: "list", types: ["exercise"] },
  TotalCaloriesBurned: { kind: "rollup", types: ["total-calories"] },
  ActiveCaloriesBurned: { kind: "rollup", types: ["active-energy-burned"] },
  Vo2Max: { kind: "list", types: ["daily-vo2-max", "run-vo2-max"] },
  Weight: { kind: "list", types: ["weight"] },
  BodyFat: { kind: "list", types: ["body-fat"] },
  LeanBodyMass: { kind: "none" },
  FloorsClimbed: { kind: "rollup", types: ["floors"] },
  ElevationGained: { kind: "rollup", types: ["altitude"] },
  Hydration: { kind: "list", types: ["hydration-log"] },
  Nutrition: { kind: "list", types: ["nutrition-log"] },
  BloodGlucose: { kind: "rollup", types: ["blood-glucose"] },
  BloodPressure: { kind: "none" },
  BodyTemperature: { kind: "rollup", types: ["core-body-temperature"] },
  // Google's cycle types are write-only: no read exists for them.
  MenstruationPeriod: { kind: "none" },
  MenstruationFlow: { kind: "none" },
  IntermenstrualBleeding: { kind: "none" },
  OvulationTest: { kind: "none" },
};

/** The scope each readable record type needs (one of them, where several are listed). */
const G = (s: string) => `https://www.googleapis.com/auth/googlehealth.${s}`;
export const SCOPE_OF: Partial<Record<ReadType, string[]>> = {
  SleepSession: [G("sleep.readonly")],
  HeartRate: [G("health_metrics_and_measurements.readonly")],
  RestingHeartRate: [G("health_metrics_and_measurements.readonly")],
  HeartRateVariabilityRmssd: [G("health_metrics_and_measurements.readonly")],
  RespiratoryRate: [G("health_metrics_and_measurements.readonly")],
  OxygenSaturation: [G("health_metrics_and_measurements.readonly")],
  SkinTemperature: [G("health_metrics_and_measurements.readonly")],
  Steps: [G("activity_and_fitness.readonly")],
  Distance: [G("activity_and_fitness.readonly")],
  ExerciseSession: [G("activity_and_fitness.readonly")],
  TotalCaloriesBurned: [G("activity_and_fitness.readonly")],
  ActiveCaloriesBurned: [G("activity_and_fitness.readonly")],
  Vo2Max: [G("activity_and_fitness.readonly")],
  Weight: [G("health_metrics_and_measurements.readonly")],
  BodyFat: [G("health_metrics_and_measurements.readonly")],
  FloorsClimbed: [G("activity_and_fitness.readonly")],
  ElevationGained: [G("activity_and_fitness.readonly")],
  Hydration: [G("nutrition.readonly"), G("nutrition.writeonly")],
  Nutrition: [G("nutrition.readonly"), G("nutrition.writeonly")],
  BloodGlucose: [G("health_metrics_and_measurements.readonly")],
  BodyTemperature: [G("health_metrics_and_measurements.readonly")],
};
