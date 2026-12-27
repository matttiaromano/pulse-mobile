// The health source contract: what the sync, the settings and the onboarding need from wherever the records come from.
//
//   Android: Health Connect (connect.ts), as halo reads it.
//   iOS:     the Google Health API (connect.ios.ts), whose data points are converted into Health Connect's record shapes
//            (google/convert.ts), so the import mapping (import.ts), the pipeline and the scores stay the same.
//
// Callers import `@/health/connect`; Metro picks `connect.ios.ts` on iOS (platform extensions), so Android never loads
// the Google code and iOS never calls Health Connect. Both files check themselves against this type.
import type { RecordResult } from "react-native-health-connect";
import type { ReadType } from "./readTypes";

export type Availability = "available" | "update_required" | "unavailable";

export type PermissionState = {
  granted: ReadType[];
  missing: ReadType[];
  history: boolean;
  /** Background reads allowed (the background sync task needs it). */
  background: boolean;
};

export type Range = { start: Date; end: Date };

export type ReadOptions = {
  /** Told of each range left out because a record starting in it could not be read. */
  onSkipped?: (range: Range) => void;
};

/**
 * One page of the source's change feed since a token. `upserted` holds each written record's time fields (its start,
 * or its instant), so the sync can widen its window back to the oldest one.
 */
export type ChangesPage = {
  expired: boolean;
  upserted: { time?: string; startTime?: string; metadata?: { id?: string } }[];
  deletedIds: string[];
  nextToken: string;
  hasMore: boolean;
};

export type HealthSource = {
  availability(): Promise<Availability>;
  ensureInitialized(): Promise<boolean>;
  permissionState(): Promise<PermissionState>;
  /** The source's consent: Health Connect's permission sheet, or Google's consent screen. */
  askPermissions(): Promise<PermissionState>;
  askBackgroundPermission(): Promise<PermissionState>;
  openHealthConnectSettings(): void | Promise<void> | boolean | Promise<boolean>;
  exerciseWriteAllowed(ask: boolean): Promise<boolean>;
  saveExercise(w: { clientRecordId: string; start: number; end: number; exerciseType: number; title: string }): Promise<string | null>;
  deleteExercise(id: string): Promise<void>;
  readAll<T extends ReadType>(type: T, range: Range, opts?: ReadOptions): Promise<RecordResult<T>[]>;
  /** A read refused for want of permission. */
  isReadRefused(e: unknown): boolean;
  /** A read stopped by the source's rate limit; a later sync reads. */
  isQuotaExceeded(e: unknown): boolean;
  /** A token marking now in the change feed, for the next sync; null when the source gives none. */
  changesToken(types: ReadType[]): Promise<string | null>;
  changesPage(token: string): Promise<ChangesPage>;
};
