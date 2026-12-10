// The iOS settings that depend on who builds the app, read from the environment (`.env.local`, never committed):
//
//   IOS_BUNDLE_ID          the app's bundle id, e.g. it.yourname.pulse (also the Google Cloud iOS client's bundle id)
//   GOOGLE_IOS_CLIENT_ID   the Google Cloud OAuth client of type iOS, e.g. 1234-abc.apps.googleusercontent.com
//
// Everything else lives in app.json. Android reads none of this: its config is app.json's alone.
// docs/ios.md has the Google Cloud setup.
import type { ConfigContext, ExpoConfig } from "expo/config";

export default ({ config }: ConfigContext): ExpoConfig => {
  const clientId = process.env.GOOGLE_IOS_CLIENT_ID?.trim() ?? "";
  // Google redirects the consent back to the reversed client id: com.googleusercontent.apps.<id>.
  const googleScheme = clientId ? clientId.split(".").reverse().join(".") : null;
  return {
    ...(config as ExpoConfig),
    ios: {
      ...config.ios,
      bundleIdentifier: process.env.IOS_BUNDLE_ID?.trim() || "it.example.pulse",
      scheme: googleScheme ? ["pulse", googleScheme] : ["pulse"],
    },
    extra: { ...config.extra, googleIosClientId: clientId },
  };
};
