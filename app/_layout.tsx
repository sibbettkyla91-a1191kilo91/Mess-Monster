import {
  DarkTheme,
  DefaultTheme,
  ThemeProvider,
} from "@react-navigation/native";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { AppState } from "react-native";
import "react-native-reanimated";

import { AppErrorBoundary } from "@/components/app-error-boundary";
import { Cap4ProbeScreen } from "@/components/cap4-probe-screen";
import { useColorScheme } from "@/hooks/use-color-scheme";
import { usePetStore } from "@/store/use-pet-store";
import { useTasksStore } from "@/store/use-tasks-store";
import { subscribeUnsettledFeedRecovery } from "@/store/recover-unsettled-feeds";
import {
  recoverUnsettledGrants,
  subscribeUnsettledGrantRecovery,
} from "@/store/recover-unsettled-grants";
import { subscribeUnsettledPurchaseRecovery } from "@/store/recover-unsettled-purchases";
import { subscribeRetentionPass } from "@/store/retention-pass";
import {
  recoverUnsettledMilestones,
  subscribeUnsettledMilestoneRecovery,
} from "@/store/progression-milestones";
import {
  initSessionWelcome,
  noteReturnFromLastSession,
} from "@/store/use-session-store";
import { isCap4Build } from "@/utils/cap4-probe";
import { initCrashReporting, wrapRoot } from "@/utils/crash-reporting";
import { initNotifications } from "@/utils/daily-nudge";

initCrashReporting();
// Must subscribe before the pet store can finish hydrating: it snapshots the
// persisted lastSessionAt so Home can say hello after a long gap.
initSessionWelcome();

export const unstable_settings = {
  anchor: "onboarding",
};

function RootLayout() {
  const colorScheme = useColorScheme();

  useEffect(() => {
    // Handler + Android channel only — permission is requested later, at
    // the first reward claim, never on first launch.
    void initNotifications();
  }, []);

  // Hours can pass while the app sits in the background: stats fall behind and
  // the calendar day can roll over. A cold start catches up from each store's
  // rehydration, so this is the other way back in — one listener at the app
  // root, replaying the same store actions rather than duplicating them.
  useEffect(() => {
    let previous = AppState.currentState;
    const sub = AppState.addEventListener("change", (next) => {
      const returning =
        (previous === "background" || previous === "inactive") &&
        next === "active";
      previous = next;
      if (!returning) return;
      // Pre-hydration writes get clobbered by the hydration merge, and
      // rehydration runs this same catch-up itself, so there is nothing worth
      // doing until each store is ready.
      if (usePetStore.persist.hasHydrated()) {
        // Read-only, and before decay stamps lastSessionAt to now.
        noteReturnFromLastSession();
        usePetStore.getState().applyDecay();
      }
      if (useTasksStore.persist.hasHydrated()) {
        useTasksStore.getState().refreshDailyRoll();
      }
      // A reward whose save failed earlier keeps its intent until that save
      // lands (C1). Coming back is a natural moment to try again; both are
      // no-ops until their stores have hydrated, and when nothing is owed.
      recoverUnsettledGrants();
      recoverUnsettledMilestones();
    });
    return () => sub.remove();
  }, []);

  // Reserved grants live in the tasks store; their points/pet/history writes
  // live in other stores. After a crash between those writes, replay any
  // leftover intent once all three stores have actually rehydrated.
  useEffect(() => subscribeUnsettledGrantRecovery(), []);
  useEffect(() => subscribeUnsettledPurchaseRecovery(), []);
  useEffect(() => subscribeUnsettledFeedRecovery(), []);
  // Progression milestones (pet slice claimed-mark + player/store payout).
  useEffect(() => subscribeUnsettledMilestoneRecovery(), []);
  // Receipt retention (C5). Disabled: subscribes to nothing until the
  // V2-06 conditions are met and RETENTION_PASS_ENABLED is turned on.
  useEffect(() => subscribeRetentionPass(), []);

  return (
    <AppErrorBoundary>
      <ThemeProvider value={colorScheme === "dark" ? DarkTheme : DefaultTheme}>
        <Stack>
          <Stack.Screen name="onboarding" options={{ headerShown: false }} />
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        </Stack>
        <StatusBar style="auto" />
      </ThemeProvider>
    </AppErrorBoundary>
  );
}

// The separate CAP-4 storage-test build (own package id, own storage) shows
// only the probe; every real build gets the app. See utils/cap4-probe.ts.
export default isCap4Build() ? Cap4ProbeScreen : wrapRoot(RootLayout);
