// iOS only. expo-notifications' plugin adds the `aps-environment` entitlement (remote push), which a free Apple ID
// ("Personal Team") cannot sign, so the build fails. Pulse sends local notifications only (src/background/notify.ts:
// alerts and the check-in reminder) and never asks for a push token, so the entitlement goes. Android is untouched.
const { withEntitlementsPlist } = require("expo/config-plugins");

module.exports = (config) =>
  withEntitlementsPlist(config, (c) => {
    delete c.modResults["aps-environment"];
    return c;
  });
