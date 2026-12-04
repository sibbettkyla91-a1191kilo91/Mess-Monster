import Constants from "expo-constants";
import * as Haptics from "expo-haptics";
import { useEffect, useRef, useState } from "react";
import {
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { PRIVACY_CONTACT_EMAIL, PRIVACY_SUMMARY } from "@/constants/legal";
import { localDayString } from "@/utils/local-day";
import {
  beginReminderChange,
  cancelDailyNudges,
  getNudgePermission,
  isLatestReminderChange,
  NudgePermission,
  requestNudgePermission,
  rescheduleDailyNudges,
} from "@/utils/daily-nudge";

type ThemeBits = {
  accent: string;
  cardBg: string;
  text: string;
  muted: string;
  border: string;
};

/**
 * Evening reminders are off unless the player turns them on here (audit
 * F-02). Turning them on asks the phone for permission — the only place the
 * app ever asks — and they are on only if the phone also says yes. Turning
 * them off cancels Mess Monster's own reminders straight away.
 */
export function CareSettings({
  theme,
  monsterName,
  lastCaredAt,
  remindersOn,
  onSetRemindersOn,
  onMarkNotifAsked,
  onClose,
}: {
  theme: ThemeBits;
  monsterName: string;
  lastCaredAt: number;
  remindersOn: boolean;
  onSetRemindersOn: (on: boolean) => void;
  onMarkNotifAsked: () => void;
  onClose: () => void;
}) {
  const [pane, setPane] = useState<"menu" | "privacy">("menu");
  const [nudgeNote, setNudgeNote] = useState<string | null>(null);
  // What the phone allows. Checked quietly when the sheet opens — never a prompt.
  const [phone, setPhone] = useState<NudgePermission | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false); // a second tap before re-render is ignored
  const mounted = useRef(true);
  const version = Constants.expoConfig?.version ?? "1.0.0";

  useEffect(() => {
    mounted.current = true;
    void getNudgePermission().then((p) => {
      if (mounted.current) setPhone(p);
    });
    return () => {
      mounted.current = false;
    };
  }, []);

  // The player's choice is saved even if this sheet closes while the phone
  // is still answering; only the on-screen notes need the sheet.
  const turnOn = async () => {
    const change = beginReminderChange();
    const granted = await requestNudgePermission();
    onMarkNotifAsked();
    const now = await getNudgePermission();
    if (mounted.current) setPhone(now);
    // A later flip of the switch (e.g. off) happened meanwhile: it wins.
    if (!isLatestReminderChange(change)) return;
    if (!granted) {
      // The phone said no: reminders stay off, and we don't ask again.
      if (mounted.current) {
        setNudgeNote(
          now === "unavailable"
            ? "Reminders aren’t available on this device."
            : "That’s okay. Your phone isn’t letting Mess Monster send notifications. If you change your mind, allow them in your phone’s settings, then turn this on.",
        );
      }
      return;
    }
    onSetRemindersOn(true);
    const caredToday =
      localDayString(new Date(lastCaredAt)) === localDayString();
    await rescheduleDailyNudges(monsterName, caredToday);
    if (mounted.current && isLatestReminderChange(change)) {
      setNudgeNote("Evening reminders are on. One quiet check-in a day.");
    }
  };

  const turnOff = async () => {
    beginReminderChange();
    onSetRemindersOn(false);
    await cancelDailyNudges();
    if (mounted.current) {
      setNudgeNote("Evening reminders are off. Mess Monster won’t send any.");
    }
  };

  const toggleReminders = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setBusy(true);
    try {
      if (remindersOn) await turnOff();
      else await turnOn();
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  // On here, but the phone has since stopped allowing notifications.
  const phoneBlocking = remindersOn && (phone === "ask" || phone === "blocked");
  const reminderHint = !remindersOn
    ? "Off. One gentle hello around 6pm, only if you want it."
    : phoneBlocking
      ? "On here, but your phone is blocking notifications for Mess Monster, so none will arrive."
      : "On. One gentle hello around 6pm, only on days you haven’t stopped by.";
  const offerPhoneSettings =
    Platform.OS !== "web" &&
    (phoneBlocking || (!remindersOn && phone === "blocked"));

  return (
    <Pressable
      style={styles.overlay}
      onPress={onClose}
      accessibilityRole="button"
      accessibilityLabel="Close settings"
    >
      <Pressable
        style={[
          styles.sheet,
          { backgroundColor: theme.cardBg, borderColor: theme.border },
        ]}
        onPress={() => undefined}
        accessibilityRole="summary"
        accessibilityLabel="Care settings"
      >
        {pane === "menu" ? (
          <>
            <Text style={[styles.title, { color: theme.text }]}>Care</Text>
            <Text style={[styles.lede, { color: theme.muted }]}>
              Small house rules. Nothing here is required.
            </Text>

            <Pressable
              style={({ pressed }) => [
                styles.row,
                { borderColor: theme.border, opacity: pressed ? 0.75 : 1 },
              ]}
              onPress={() => void toggleReminders()}
              disabled={busy}
              accessibilityRole="switch"
              accessibilityLabel="Evening reminders"
              accessibilityHint={
                remindersOn
                  ? "Turns evening reminders off"
                  : "Turns evening reminders on"
              }
              accessibilityState={{ checked: remindersOn, disabled: busy }}
            >
              <View style={styles.rowHeader}>
                <Text style={[styles.rowTitle, { color: theme.text }]}>
                  Evening reminders
                </Text>
                <Text
                  style={[
                    styles.pill,
                    {
                      color: remindersOn ? theme.accent : theme.muted,
                      borderColor: remindersOn ? theme.accent : theme.border,
                    },
                  ]}
                >
                  {remindersOn ? "On" : "Off"}
                </Text>
              </View>
              <Text style={[styles.rowHint, { color: theme.muted }]}>
                {reminderHint}
              </Text>
            </Pressable>
            {offerPhoneSettings ? (
              <Pressable
                onPress={() => {
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  void Linking.openSettings();
                }}
                style={styles.close}
                accessibilityRole="link"
                accessibilityLabel="Open phone settings"
              >
                <Text style={[styles.linkText, { color: theme.accent }]}>
                  Open phone settings
                </Text>
              </Pressable>
            ) : null}
            {nudgeNote ? (
              <Text style={[styles.note, { color: theme.accent }]}>
                {nudgeNote}
              </Text>
            ) : null}

            <Pressable
              style={({ pressed }) => [
                styles.row,
                { borderColor: theme.border, opacity: pressed ? 0.75 : 1 },
              ]}
              onPress={() => {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                setPane("privacy");
              }}
              accessibilityRole="button"
              accessibilityLabel="Read the privacy note"
            >
              <Text style={[styles.rowTitle, { color: theme.text }]}>
                Privacy
              </Text>
              <Text style={[styles.rowHint, { color: theme.muted }]}>
                Your house stays on this phone.
              </Text>
            </Pressable>

            <Pressable
              style={({ pressed }) => [
                styles.row,
                { borderColor: theme.border, opacity: pressed ? 0.75 : 1 },
              ]}
              onPress={() => {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                void Linking.openURL(`mailto:${PRIVACY_CONTACT_EMAIL}`);
              }}
              accessibilityRole="link"
              accessibilityLabel="Email the studio"
            >
              <Text style={[styles.rowTitle, { color: theme.text }]}>
                Talk to us
              </Text>
              <Text style={[styles.rowHint, { color: theme.muted }]}>
                {PRIVACY_CONTACT_EMAIL}
              </Text>
            </Pressable>

            <Text style={[styles.meta, { color: theme.muted }]}>
              Mess Monster {version} · free · zero shame
            </Text>
            <Pressable
              onPress={onClose}
              style={styles.close}
              accessibilityRole="button"
              accessibilityLabel="Done"
            >
              <Text style={[styles.closeText, { color: theme.accent }]}>
                Done
              </Text>
            </Pressable>
          </>
        ) : (
          <>
            <Text style={[styles.title, { color: theme.text }]}>Privacy</Text>
            <ScrollView
              style={styles.privacyScroll}
              accessibilityLabel="Privacy note"
            >
              <Text style={[styles.privacyBody, { color: theme.text }]}>
                {PRIVACY_SUMMARY}
              </Text>
            </ScrollView>
            <Pressable
              onPress={() => setPane("menu")}
              style={styles.close}
              accessibilityRole="button"
              accessibilityLabel="Back to care settings"
            >
              <Text style={[styles.closeText, { color: theme.accent }]}>
                Back
              </Text>
            </Pressable>
          </>
        )}
      </Pressable>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "rgba(12,10,18,0.45)",
    justifyContent: "flex-end",
  },
  sheet: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderWidth: 1,
    paddingHorizontal: 22,
    paddingTop: 22,
    paddingBottom: 28,
    gap: 12,
  },
  title: {
    fontSize: 22,
    fontWeight: "800",
  },
  lede: {
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 4,
  },
  row: {
    borderWidth: 1,
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 4,
  },
  rowHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  rowTitle: {
    fontSize: 16,
    fontWeight: "700",
  },
  pill: {
    fontSize: 12,
    fontWeight: "700",
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 2,
    overflow: "hidden",
  },
  linkText: {
    fontSize: 14,
    fontWeight: "700",
  },
  rowHint: {
    fontSize: 13,
    lineHeight: 18,
  },
  note: {
    fontSize: 13,
    lineHeight: 18,
  },
  meta: {
    fontSize: 12,
    marginTop: 4,
  },
  close: {
    alignSelf: "flex-start",
    paddingVertical: 8,
  },
  closeText: {
    fontSize: 16,
    fontWeight: "700",
  },
  privacyScroll: {
    maxHeight: 280,
  },
  privacyBody: {
    fontSize: 15,
    lineHeight: 22,
    opacity: 0.88,
  },
});
