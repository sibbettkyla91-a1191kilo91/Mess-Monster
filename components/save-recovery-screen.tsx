import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";

/**
 * Shown instead of the app when a save could not be read (or is taking far
 * too long). Nothing has been written over: the save is still on the phone,
 * and "Try again" reads it again. Same palette as BootScreen so the two read
 * as one calm moment, not an error page.
 */
export function SaveRecoveryScreen({
  reason,
  busy,
  attempts,
  onRetry,
  tone = "mint",
}: {
  /** failed — the phone refused the read; slow — still waiting on it. */
  reason: "failed" | "slow";
  /** A retry is in flight. */
  busy: boolean;
  /** Retries so far. */
  attempts: number;
  onRetry: () => void;
  tone?: "mint" | "night";
}) {
  const night = tone === "night";
  const ink = night ? "#f4efe6" : "#1e3a2f";
  const soft = night ? "#f4efe6" : "#5a6b60";
  const accent = night ? "#e8b86d" : "#52b788";

  const title =
    reason === "slow" ? "Still opening the house…" : "Your save didn't open";
  const body =
    reason === "slow"
      ? "This is taking longer than usual. You can keep waiting, or try again."
      : "Your phone didn't hand it over this time. We haven't changed or erased anything.";

  return (
    <View
      style={[
        styles.screen,
        { backgroundColor: night ? "#0c0a12" : "#e8f0e6" },
      ]}
      accessibilityLiveRegion="polite"
    >
      <Text style={[styles.wordmark, { color: ink }]}>Mess Monster</Text>
      <Text style={[styles.title, { color: ink }]} accessibilityRole="header">
        {title}
      </Text>
      <Text style={[styles.body, { color: soft }]}>{body}</Text>
      <Pressable
        onPress={onRetry}
        disabled={busy}
        accessibilityRole="button"
        accessibilityLabel={busy ? "Trying again" : "Try again"}
        accessibilityState={{ disabled: busy, busy }}
        style={({ pressed }) => [
          styles.button,
          { backgroundColor: accent, opacity: busy ? 0.6 : pressed ? 0.8 : 1 },
        ]}
      >
        {busy ? (
          <ActivityIndicator color={night ? "#0c0a12" : "#ffffff"} />
        ) : (
          <Text
            style={[
              styles.buttonText,
              { color: night ? "#0c0a12" : "#ffffff" },
            ]}
          >
            Try again
          </Text>
        )}
      </Pressable>
      {attempts >= 2 && !busy ? (
        <Text style={[styles.hint, { color: soft }]}>
          Still stuck? Closing the app fully, or restarting your phone, usually
          clears it. Your save stays on this phone.
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
    paddingHorizontal: 28,
  },
  wordmark: {
    fontSize: 28,
    fontWeight: "800",
    marginBottom: 8,
  },
  title: {
    fontSize: 19,
    fontWeight: "700",
    textAlign: "center",
  },
  body: {
    fontSize: 15,
    lineHeight: 21,
    textAlign: "center",
    opacity: 0.8,
  },
  button: {
    marginTop: 8,
    minWidth: 160,
    minHeight: 48,
    paddingHorizontal: 24,
    borderRadius: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonText: {
    fontSize: 16,
    fontWeight: "700",
  },
  hint: {
    fontSize: 13,
    lineHeight: 18,
    textAlign: "center",
    opacity: 0.7,
    marginTop: 4,
  },
});
