// Expo reads app.json, then this file. Every normal build gets app.json
// unchanged. APP_VARIANT=cap4 makes the separate CAP-4 storage-test app
// (docs/receipt-retention/CAP4_PROCEDURE.md): its own package id, so it
// installs beside the real app and never shares its saves.
module.exports = ({ config }) => {
  if (process.env.APP_VARIANT !== "cap4") return config;
  return {
    ...config,
    name: "Mess Monster CAP-4",
    android: { ...config.android, package: "com.messmonster.app.cap4" },
    ios: {
      ...config.ios,
      bundleIdentifier: `${config.ios?.bundleIdentifier ?? "com.messmonster.app"}.cap4`,
    },
    extra: { ...config.extra, cap4: true },
  };
};
