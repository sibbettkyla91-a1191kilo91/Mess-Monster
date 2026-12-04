import { Platform } from "react-native";

/**
 * The slice of expo-notifications Mess Monster uses, loaded on demand.
 *
 * Kept in its own file so tests can stand in a fake phone for it: Jest in
 * this project cannot run the dynamic import() below (it needs Node's
 * --experimental-vm-modules), so under test the real loader always returns
 * null. Moved here unchanged from utils/daily-nudge.ts.
 */

/**
 * Load only the expo-notifications submodules we need, never the package
 * barrel. Importing "expo-notifications" evaluates getExpoPushTokenAsync →
 * DevicePushTokenAutoRegistration.fx, which calls addPushTokenListener at
 * module scope — remote-push machinery that throws in Expo Go on Android
 * (removed in SDK 53). Local scheduled notifications need no push token,
 * so these side-effect-free deep imports are the entire surface we use.
 */
export async function loadNotifications() {
  try {
    if (Platform.OS === "web") return null;
    const [
      { setNotificationHandler },
      setNotificationChannelAsyncModule,
      { AndroidImportance },
      { getPermissionsAsync, requestPermissionsAsync },
      cancelScheduledNotificationAsyncModule,
      scheduleNotificationAsyncModule,
      { SchedulableTriggerInputTypes },
    ] = await Promise.all([
      import("expo-notifications/build/NotificationsHandler"),
      import("expo-notifications/build/setNotificationChannelAsync"),
      import("expo-notifications/build/NotificationChannelManager.types"),
      import("expo-notifications/build/NotificationPermissions"),
      import("expo-notifications/build/cancelScheduledNotificationAsync"),
      import("expo-notifications/build/scheduleNotificationAsync"),
      import("expo-notifications/build/Notifications.types"),
    ]);
    // SDK 54 ships these three as default exports; named destructure is SDK 55+.
    return {
      setNotificationHandler,
      setNotificationChannelAsync: setNotificationChannelAsyncModule.default,
      AndroidImportance,
      getPermissionsAsync,
      requestPermissionsAsync,
      cancelScheduledNotificationAsync:
        cancelScheduledNotificationAsyncModule.default,
      scheduleNotificationAsync: scheduleNotificationAsyncModule.default,
      SchedulableTriggerInputTypes,
    };
  } catch {
    // Unavailable (web, tests) — every caller treats null as a no-op.
    return null;
  }
}

export type NotificationsApi = NonNullable<
  Awaited<ReturnType<typeof loadNotifications>>
>;
