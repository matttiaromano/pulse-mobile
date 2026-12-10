// What this platform has. Pulse began on Android; the iOS port (docs/ios.md) reads the Google Health API in place of
// Health Connect, and leaves out for now what needs Android's native modules: live workouts and live heart rate over
// Bluetooth (modules/pulse-workouts, pulse-bt), the Fitbit Air's battery (modules/pulse-air), home-screen widgets
// (modules/pulse-widgets), updates by APK (src/state/update.ts) and syncing in the background (src/background/task.ts). Screens hide those entries where this says so.
import { Platform } from "react-native";

export const IS_IOS = Platform.OS === "ios";

export const FEATURES = {
  liveWorkout: !IS_IOS,
  liveHeartRate: !IS_IOS,
  airBattery: !IS_IOS,
  widgets: !IS_IOS,
  apkUpdates: !IS_IOS,
  /** Syncing while Pulse is closed: Health Connect's background read permission and the WorkManager task. */
  backgroundSync: !IS_IOS,
} as const;
