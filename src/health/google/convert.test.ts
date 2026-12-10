// Google Health API points (the pulse web app's fixtures) → Health Connect record shapes → the same import mapping
// Android runs (import.ts). Each test checks the Pulse rows that come out, not the intermediate records.
import { describe, expect, it } from "vitest";
import { ExerciseType, mapDailyValues, mapExercises, mapHr, mapMetrics, mapSleep, mapSteps, stepsPerDay } from "@/health/import";
import { localMidnight } from "@/lib/time";
import * as c from "./convert";
import sleepJson from "./__fixtures__/sleep.json";
import exerciseJson from "./__fixtures__/exercise.json";
import heartRateJson from "./__fixtures__/heart-rate.json";
import stepsJson from "./__fixtures__/steps.json";
import hrvJson from "./__fixtures__/daily-heart-rate-variability.json";
import rhrJson from "./__fixtures__/daily-resting-heart-rate.json";
import respJson from "./__fixtures__/daily-respiratory-rate.json";
import spo2Json from "./__fixtures__/daily-oxygen-saturation.json";
import tempJson from "./__fixtures__/daily-sleep-temperature-derivations.json";
import vo2Json from "./__fixtures__/daily-vo2-max.json";
import runVo2Json from "./__fixtures__/run-vo2-max.json";
import weightJson from "./__fixtures__/weight.json";
import bodyFatJson from "./__fixtures__/body-fat.json";
import caloriesJson from "./__fixtures__/total-calories.dailyRollUp.json";

const TZ = "Asia/Kolkata"; // the fixtures' offset, +05:30
const ts = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const nights = c.nightsByWakeDay(sleepJson.dataPoints, TZ);
const ctx = { tz: TZ, nights };

describe("sleep", () => {
  it("a staged night keeps its hypnogram and lands on its local wake day", () => {
    const { sessions, segments } = mapSleep(c.convertSleep(sleepJson.dataPoints), TZ);
    const a = sessions.find((s) => s.id === "users/me/dataTypes/sleep/dataPoints/sleep-a")!;
    expect(a).toMatchObject({ day: "2026-10-01", stagesStatus: "SUCCEEDED", asleepMin: 440, awakeMin: 20, deepMin: 60, remMin: 60, lightMin: 320, isMain: true });
    expect(segments.filter((g) => g.sessionId === a.id)).toHaveLength(6);
  });

  it("the night that ends a day is where its daily readings belong", () => {
    expect(nights.get("2026-10-01")).toEqual({ startTs: ts("2026-09-30T18:00:00Z"), endTs: ts("2026-10-01T01:40:00Z") });
    // The longest night ending that day, the one mapSleep keeps as the main sleep.
    expect(nights.get("2026-10-02")).toEqual({ startTs: ts("2026-10-01T17:30:00Z"), endTs: ts("2026-10-02T01:30:00Z") });
    const { sessions } = mapSleep(c.convertSleep(sleepJson.dataPoints), TZ);
    const main = sessions.find((s) => s.day === "2026-10-02" && s.isMain)!;
    expect([main.startTs, main.endTs]).toEqual([nights.get("2026-10-02")!.startTs, nights.get("2026-10-02")!.endTs]);
  });

  it("Fitbit's classic stages read as asleep and awake, with no hypnogram", () => {
    const point = { name: "classic", sleep: { interval: { startTime: "2026-10-01T18:00:00Z", endTime: "2026-10-02T00:00:00Z" }, stages: [
      { type: "ASLEEP", startTime: "2026-10-01T18:00:00Z", endTime: "2026-10-01T21:00:00Z" },
      { type: "RESTLESS", startTime: "2026-10-01T21:00:00Z", endTime: "2026-10-01T21:30:00Z" },
      { type: "ASLEEP", startTime: "2026-10-01T21:30:00Z", endTime: "2026-10-02T00:00:00Z" },
    ] } };
    const { sessions, segments } = mapSleep(c.convertSleep([point]), TZ);
    expect(sessions[0]).toMatchObject({ stagesStatus: null, asleepMin: 330, awakeMin: 30, deepMin: null });
    expect(segments).toEqual([]);
  });
});

describe("nightly readings", () => {
  const metrics = () => {
    const { sessions } = mapSleep(c.convertSleep(sleepJson.dataPoints), TZ);
    return mapMetrics({
      HeartRateVariabilityRmssd: c.convertHrv(hrvJson.dataPoints, ctx),
      RestingHeartRate: c.convertRestingHeartRate(rhrJson.dataPoints, ctx),
      RespiratoryRate: c.convertRespiratoryRate(respJson.dataPoints, ctx),
      OxygenSaturation: c.convertOxygenSaturation(spo2Json.dataPoints, ctx),
      SkinTemperature: c.convertSkinTemperature(tempJson.dataPoints, ctx),
      Vo2Max: c.convertVo2Max(vo2Json.dataPoints, runVo2Json.dataPoints, ctx),
      Weight: c.convertWeight(weightJson.dataPoints, TZ),
      BodyFat: c.convertBodyFat(bodyFatJson.dataPoints, TZ),
      TotalCaloriesBurned: c.convertTotalCalories(caloriesJson.rollupDataPoints, TZ),
    }, sessions, new Map(), TZ);
  };

  it("HRV, respiration and SpO2 are the night's, on the day it ends", () => {
    const day = metrics().find((m) => m.day === "2026-10-01")!;
    expect(day).toMatchObject({ hrvMs: 41.5, respBpm: 14.2, spo2Pct: 96.4 });
    expect(metrics().find((m) => m.day === "2026-10-02")!.hrvMs).toBe(44.5);
  });

  it("the HRV reading sits inside the night, a minute before it ends", () => {
    const [r] = c.convertHrv(hrvJson.dataPoints, ctx).filter((x) => x.heartRateVariabilityMillis === 41.5);
    expect(ts(r.time)).toBe(ts("2026-10-01T01:39:00Z"));
  });

  it("resting heart rate, temperature, VO2 max, weight, body fat and calories", () => {
    const day = metrics().find((m) => m.day === "2026-10-01")!;
    expect(day.rhrBpm).not.toBeNull();
    expect(day.nightlyTempC).toBe(34.12);
    expect(day.tempBaselineC).toBe(34);
    expect(day.vo2maxRun).toBeNull(); // Google's VO2 max values are estimates
    expect(day.vo2maxDaily).toBe(46.3); // the run's estimate is the day's latest
    expect(day.calories).toBe(2311);
    expect(metrics().find((m) => m.day === "2026-09-30")).toMatchObject({ bodyFatPct: 18.2 });
  });

  it("a day with readings but no night stamps them that morning", () => {
    const [r] = c.convertHrv(hrvJson.dataPoints, { tz: TZ, nights: new Map() }).filter((x) => x.heartRateVariabilityMillis === 41.5);
    expect(ts(r.time)).toBe(localMidnight("2026-10-01", TZ) + 6 * 3600);
  });

  it("a nightly temperature without a baseline is left out, never read as a deviation", () => {
    const point = { dailySleepTemperatureDerivations: { date: { year: 2026, month: 10, day: 1 }, nightlyTemperatureCelsius: 34.1 } };
    expect(c.convertSkinTemperature([point], ctx)).toEqual([]);
  });
});

describe("heart rate and steps", () => {
  it("heart-rate samples become one record per source, read as one sample a second", () => {
    const records = c.convertHeartRate(heartRateJson.dataPoints);
    const hr = mapHr(records);
    expect(hr.length).toBeGreaterThan(0);
    expect(hr.every((s, i) => i === 0 || s.ts > hr[i - 1].ts)).toBe(true);
    expect(hr.length).toBe(new Set(heartRateJson.dataPoints.map((p) => ts(p.heartRate.sampleTime.physicalTime))).size);
    // The band and a Health Connect app are separate sources.
    expect(records).toHaveLength(2);
  });

  it("step intervals keep their sources: the max per minute, the largest source per day", () => {
    const records = c.convertSteps(stepsJson.dataPoints);
    // 03:00 is counted by the band (40) and a phone app (55): the larger, never the sum.
    expect(mapSteps(records).reduce((a, m) => a + m.v, 0)).toBeCloseTo(55 + 100 + 12);
    expect(Object.fromEntries([...stepsPerDay(records, TZ)].map(([d, v]) => [d, Math.round(v)]))).toEqual({ "2026-10-01": 140, "2026-10-02": 12 });
  });
});

describe("workouts", () => {
  const distanceRollup = [{ civilStartTime: { date: { year: 2026, month: 10, day: 1 } }, distance: { millimetersSum: "9000000" } }];
  const energyRollup = [{ civilStartTime: { date: { year: 2026, month: 10, day: 1 } }, activeEnergyBurned: { kcalSum: 900 } }];

  it("a workout keeps its own distance and calories; the day keeps Google's totals", () => {
    const distance = c.convertDistance(distanceRollup, exerciseJson.dataPoints, TZ);
    const active = c.convertActiveCalories(energyRollup, exerciseJson.dataPoints, TZ);
    const [run] = mapExercises(c.convertExercises(exerciseJson.dataPoints), active, distance, TZ);
    expect(run).toMatchObject({ type: "RUNNING", name: "Run", distanceM: 6543, calories: 411, day: "2026-10-01" });
    const daily = mapDailyValues({ Distance: distance, ActiveCaloriesBurned: active }, TZ);
    expect(daily.find((v) => v.key === "distance")).toEqual({ day: "2026-10-01", key: "distance", value: 9 });
    expect(daily.find((v) => v.key === "active_calories")).toEqual({ day: "2026-10-01", key: "active_calories", value: 900 });
  });

  it("the rest of the day leaves the workout's time out", () => {
    const pieces = c.subtract({ startTs: 0, endTs: 100 }, [{ startTs: 20, endTs: 30 }, { startTs: 25, endTs: 40 }, { startTs: 90, endTs: 120 }]);
    expect(pieces).toEqual([{ startTs: 0, endTs: 20 }, { startTs: 40, endTs: 90 }]);
  });

  it("Google's exercise types map to Health Connect's codes", () => {
    expect(c.exerciseCode("RUNNING")).toBe(ExerciseType.RUNNING);
    expect(c.exerciseCode("HIIT")).toBe(ExerciseType.HIGH_INTENSITY_INTERVAL_TRAINING);
    expect(c.exerciseCode("TREADMILL")).toBe(ExerciseType.RUNNING_TREADMILL);
    expect(c.exerciseCode("SPINNING")).toBe(ExerciseType.BIKING_STATIONARY);
    expect(c.exerciseCode("PADEL")).toBe(ExerciseType.OTHER_WORKOUT);
    expect(c.exerciseCode(null)).toBe(ExerciseType.OTHER_WORKOUT);
  });
});

describe("water and food", () => {
  it("logs keep their amounts, meal and nutrients", () => {
    const water = c.convertHydration([{ name: "w1", hydrationLog: { interval: { startTime: "2026-10-01T04:00:00Z", endTime: "2026-10-01T04:00:00Z" }, amountConsumed: { milliliters: 250 } } }]);
    const food = c.convertNutrition([{ name: "f1", nutritionLog: { interval: { startTime: "2026-10-01T07:00:00Z" }, foodDisplayName: "Oats", mealType: "BREAKFAST", energy: { kcal: 300 }, totalCarbohydrate: { grams: 50 }, nutrients: [{ nutrient: "PROTEIN", quantity: { grams: 10 } }] } }]);
    const daily = mapDailyValues({ Hydration: water, Nutrition: food }, TZ);
    expect(daily).toEqual(expect.arrayContaining([
      { day: "2026-10-01", key: "water", value: 250 },
      { day: "2026-10-01", key: "calories_in", value: 300 },
      { day: "2026-10-01", key: "protein", value: 10 },
      { day: "2026-10-01", key: "carbs", value: 50 },
    ]));
    expect(food[0]).toMatchObject({ name: "Oats", mealType: 1, metadata: { id: "f1" } });
  });
});

describe("plan", () => {
  it("every readable type has a scope, and the types Google can't read have none", () => {
    for (const [type, plan] of Object.entries(c.PLAN)) {
      if (plan.kind === "none") expect(c.SCOPE_OF[type as keyof typeof c.SCOPE_OF], type).toBeUndefined();
      else expect(c.SCOPE_OF[type as keyof typeof c.SCOPE_OF]?.length, type).toBeGreaterThan(0);
    }
  });
});
