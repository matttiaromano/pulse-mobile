# Pulse on iOS

Pulse on iOS is an unofficial port and not the upstream project. It computes the same scores (Sleep Performance, Recovery, Strain, Pulse Age, Stress Monitor, Energy Bank) and has the same screens, Journal, Nutrition and Coach. Android is unchanged.

## Where the data comes from

Health Connect exists only on Android. Apple Health gets Fitbit data from the Google Health app (5.05 and later), but without HRV, and Recovery needs HRV. So on iOS Pulse reads the **Google Health API** directly, signed in with OAuth (PKCE, a native iOS client, no client secret). The data still goes only from Google to this phone.

```mermaid
flowchart LR
  subgraph Android
    HC[Health Connect] --> A[connect.ts]
  end
  subgraph iOS
    G[Google Health API] --> R[google/reader.ts]
    R --> C[google/convert.ts<br/>points → Health Connect records]
    C --> I[connect.ios.ts]
  end
  A --> S[health/sync.ts]
  I --> S
  S --> M[import.ts mapRecords] --> DB[(SQLite)] --> P[pipeline and scores]
```

- `src/health/source.ts` is the contract. Both `connect.ts` (Health Connect) and `connect.ios.ts` (Google) meet it, and Metro picks the right file for each platform.
- `src/health/google/` holds the OAuth token (`token.ts`), the HTTP client (`client.ts`, 4 requests a second, retries, local-day windows), the data-type catalogue (`catalogue.ts`), the conversion (`convert.ts`) and the reader (`reader.ts`).
- A few Health Connect records have no Google read: lean body mass, blood pressure and the cycle log. Pulse lists only what Google can read.
- Daily HRV, respiration and SpO2 are stamped one minute before the end of the night that ends that day, where Fitbit stamps them in Health Connect. Distance and active calories exist only as daily totals: each workout keeps its own value and the rest of the day gets the remainder.
- Google has no change feed, so every sync re-reads the days since three days before the last sync. Records deleted in Fitbit leave Pulse when their day is re-read: nights and logs as on Android, workouts only after a re-import (Settings › Data source › Re-import).
- The first import reads 180 days, about 1,000 requests, and takes a few minutes. The progress shows on screen. Heart rate and steps of past days are cached on disk for three days, so an import that is cut short continues where it stopped.

## Not on iOS yet

| Feature | Why | Later |
|---|---|---|
| Live workouts, live heart rate | Android Bluetooth modules (`pulse-workouts`, `pulse-bt`) | standard BLE heart rate on CoreBluetooth |
| Fitbit Air battery | `pulse-air` ships Android-only native libraries | port to CoreBluetooth, if Golden Gate has iOS bindings |
| Saving workouts back | the Health Connect write | Google Health API write (`pulse/src/server/sources/google/write.ts`) |
| Widgets | `pulse-widgets` is an Android App Widget | WidgetKit in Swift |
| Update by APK | Android only | none: install from Xcode or EAS |
| Background sync | Health Connect's background permission and WorkManager | none: tried with `expo-background-task`, iOS never ran it; Pulse syncs when opened and the task is never registered |

These entries are hidden on iOS through `FEATURES` in `src/lib/platform.ts`.

## Google Cloud setup (once)

1. Create a project in the [Google Cloud console](https://console.cloud.google.com/) and enable the **Google Health API**.
2. Set up the OAuth consent screen. Add the scopes Pulse asks for (`SCOPES` in `src/health/google/oauth.ts`):
   `googlehealth.activity_and_fitness.readonly`, `googlehealth.health_metrics_and_measurements.readonly`, `googlehealth.sleep.readonly`, `googlehealth.nutrition.readonly`, `googlehealth.nutrition.writeonly` (the only scope that lists food and water logs).
3. Set the consent screen to **In production**. In Testing, Google expires the grant every 7 days.
4. Create an OAuth client of type **iOS** with your bundle id.

Never commit client ids. Anyone who rebuilds the app creates their own project.

## Build

`.env.local` in the repo root (git-ignored):

```sh
IOS_BUNDLE_ID=it.yourname.pulse
GOOGLE_IOS_CLIENT_ID=1234-abcdef.apps.googleusercontent.com
```

`app.config.ts` reads them. It sets the bundle id, registers the reversed client id as a URL scheme (Google redirects the consent there) and passes the client id to the app. Without a client id the app runs, and Connect says Google sign-in is not set up.

```sh
npx expo prebuild -p ios        # ios/ is generated and git-ignored, like android/
npx expo run:ios --device       # or open ios/Pulse.xcworkspace in Xcode
```

- Xcode 27 builds against the iOS 27 SDK, which requires the UIKit scene lifecycle. On Expo SDK 57 it is turned on with `expo-build-properties` `ios.enableSceneSupport` (app.json). SDK 58 has it built in.
- Expo's precompiled iOS modules are turned off (`ios.usePrecompiledModules: false` in app.json). With them on, SDK 57 links `ExpoModulesCore` as an XCFramework that CocoaPods never copies into the build, and the modules built from source (`expo-system-ui` first) fail with "no such module 'ExpoModulesCore'". Building from source makes the first build slower.
- If Xcode is installed but not selected (`xcode-select -p` shows CommandLineTools), prefix commands with `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`.
- `plugins/withoutPushEntitlement.js` drops the `aps-environment` entitlement that expo-notifications adds. A Personal Team cannot sign push notifications, and Pulse sends local notifications only. The plugin sits before expo-notifications in app.json because a later plugin's mod runs first.
- Signing with a free Apple ID ("Personal Team") works. The app then expires after 7 days and has to be reinstalled.

## Redistribution

The license is PolyForm Noncommercial 1.0.0. Keep `LICENSE` with its `Required Notice:` lines and the third-party licenses (`modules/pulse-air/licenses`), say in the README that this is an unofficial fork, and do not ship your Google client ids.
