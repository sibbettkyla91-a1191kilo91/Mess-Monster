/**
 * No path around the reminder consent check (audit F-02).
 *
 * Behaviour tests cover what each path does; this guards the shape of the
 * app so a new path can't quietly skip the check:
 *   - only Care settings asks the phone for notification permission
 *   - only the reminder module (whose single scheduling function checks the
 *     player's yes) loads the notifications library
 */
import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "..", "..");
const APP_DIRS = ["app", "components", "hooks", "store", "utils", "constants"];

function sourceFiles(dir: string): string[] {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(rel);
    return /\.(ts|tsx|js|jsx)$/.test(entry.name) ? [rel] : [];
  });
}

const files = APP_DIRS.flatMap(sourceFiles).map((rel) => ({
  rel: rel.split(path.sep).join("/"),
  text: fs.readFileSync(path.join(ROOT, rel), "utf8"),
}));

const using = (pattern: RegExp) =>
  files
    .filter((f) => pattern.test(f.text))
    .map((f) => f.rel)
    .sort();

it("finds the app's source", () => {
  expect(files.length).toBeGreaterThan(20);
  expect(using(/rescheduleDailyNudges\(/).length).toBeGreaterThan(0);
});

it("only Care settings asks the phone for notification permission", () => {
  expect(using(/requestNudgePermission\(/)).toEqual([
    "components/care-settings.tsx",
    "utils/daily-nudge.ts",
  ]);
  expect(using(/requestPermissionsAsync\(/)).toEqual(["utils/daily-nudge.ts"]);
});

it("only the reminder module loads the notifications library", () => {
  expect(using(/expo-notifications/)).toEqual(["utils/notifications-api.ts"]);
  expect(using(/notifications-api/)).toEqual(["utils/daily-nudge.ts"]);
  expect(using(/scheduleNotificationAsync\(/)).toEqual([
    "utils/daily-nudge.ts",
  ]);
});

it("the Tasks screen no longer asks about reminders when a reward is claimed", () => {
  const explore = files.find((f) => f.rel === "app/(tabs)/explore.tsx")!;
  expect(explore).toBeDefined();
  expect(explore.text).not.toMatch(
    /daily-nudge|NudgePermission|rescheduleDailyNudges/,
  );
});
