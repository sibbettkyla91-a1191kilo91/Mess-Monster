/**
 * The Care settings reminders switch while the phone is still answering
 * (F-02 follow-up). Real switch, real reminder code, real player save; only
 * the phone is fake, and its permission answer can be held.
 *
 *   - closing the sheet before the phone answers keeps the player's "on"
 *   - a later "off" always beats an earlier "on" still waiting on the phone
 */
import { act, fireEvent, render } from "@testing-library/react-native";
import * as ReactNative from "react-native";

import { CareSettings } from "@/components/care-settings";
import { usePlayerStore } from "@/store/use-player-store";
import { NUDGE_IDS } from "@/utils/daily-nudge";

type Phone = {
  granted: boolean;
  scheduled: Set<string>;
  answers: ((granted: boolean) => void)[]; // pending permission prompts
};
type Holder = typeof globalThis & {
  __mmUiPhone?: Phone;
  __mmUiDisk?: Map<string, string>;
};
const holder = globalThis as Holder;

jest.mock("@react-native-async-storage/async-storage", () => {
  const h = globalThis as Holder;
  h.__mmUiDisk ??= new Map();
  return {
    getItem: jest.fn(async (key: string) => h.__mmUiDisk!.get(key) ?? null),
    setItem: jest.fn(async (key: string, value: string) => {
      h.__mmUiDisk!.set(key, value);
    }),
    removeItem: jest.fn(async (key: string) => {
      h.__mmUiDisk!.delete(key);
    }),
  };
});

jest.mock("expo-haptics", () => ({
  impactAsync: jest.fn().mockResolvedValue(undefined),
  ImpactFeedbackStyle: { Light: "light" },
}));

jest.mock("@/utils/notifications-api", () => {
  const p = () => (globalThis as Holder).__mmUiPhone!;
  const api = {
    setNotificationHandler: jest.fn(),
    setNotificationChannelAsync: jest.fn().mockResolvedValue(null),
    AndroidImportance: { DEFAULT: 3 },
    getPermissionsAsync: jest.fn(async () => ({
      granted: p().granted,
      canAskAgain: true,
    })),
    // The phone's prompt stays open until the test answers it.
    requestPermissionsAsync: jest.fn(
      () =>
        new Promise((resolve) => {
          p().answers.push((granted) => {
            p().granted = granted;
            resolve({ granted, canAskAgain: true });
          });
        }),
    ),
    cancelScheduledNotificationAsync: jest.fn(async (id: string) => {
      p().scheduled.delete(id);
    }),
    scheduleNotificationAsync: jest.fn(async (req: { identifier: string }) => {
      p().scheduled.add(req.identifier);
      return req.identifier;
    }),
    SchedulableTriggerInputTypes: { DATE: "date" },
  };
  return { loadNotifications: jest.fn(async () => api) };
});

const THEME = {
  accent: "#7a5",
  cardBg: "#fff",
  text: "#222",
  muted: "#666",
  border: "#ddd",
};

/** Care settings wired to the real player save, as Home wires it. */
function Sheet() {
  const on = usePlayerStore((s) => s.remindersOptedIn);
  const setOn = usePlayerStore((s) => s.setRemindersOptedIn);
  const mark = usePlayerStore((s) => s.markNotifPermissionAsked);
  return (
    <CareSettings
      theme={THEME}
      monsterName="Pip"
      lastCaredAt={0}
      remindersOn={on}
      onSetRemindersOn={setOn}
      onMarkNotifAsked={mark}
      onClose={() => undefined}
    />
  );
}

// react-native builds its components on first use. Touch the ones the sheet
// uses now, while the file loads, so that cost (tens of seconds on a cold
// Jest cache, as in CI) isn't charged to the first test's time limit.
void [
  ReactNative.Pressable,
  ReactNative.ScrollView,
  ReactNative.Text,
  ReactNative.View,
  ReactNative.Linking,
  ReactNative.Platform,
];

const phone = () => holder.__mmUiPhone!;
const ours = () => NUDGE_IDS.filter((id) => phone().scheduled.has(id));
const toggle = (screen: ReturnType<typeof render>) =>
  screen.getByRole("switch", { name: "Evening reminders" });

async function settle() {
  for (let i = 0; i < 10; i++) {
    await new Promise<void>((r) => setImmediate(r));
  }
}

async function openSheet() {
  const screen = render(<Sheet />);
  await act(settle);
  return screen;
}

beforeAll(async () => {
  holder.__mmUiDisk = new Map();
  holder.__mmUiPhone = { granted: false, scheduled: new Set(), answers: [] };
  await usePlayerStore.persist.rehydrate();
  await settle();
});

beforeEach(async () => {
  holder.__mmUiPhone = { granted: false, scheduled: new Set(), answers: [] };
  usePlayerStore.getState().setRemindersOptedIn(false);
  await settle();
});

it("closing the sheet while the phone is asking still keeps the player's yes", async () => {
  const screen = await openSheet();
  await act(async () => {
    fireEvent.press(toggle(screen));
    await settle();
  });
  expect(phone().answers).toHaveLength(1); // the phone's prompt is open

  screen.unmount(); // the sheet goes away before the answer arrives
  await act(async () => {
    phone().answers[0](true);
    await settle();
  });

  expect(usePlayerStore.getState().remindersOptedIn).toBe(true);
  expect(ours()).toHaveLength(3);
});

it("a later 'off' beats an earlier 'on' that is still waiting on the phone", async () => {
  // First sheet: tap on; the phone's prompt stays open; the sheet closes.
  const first = await openSheet();
  await act(async () => {
    fireEvent.press(toggle(first));
    await settle();
  });
  first.unmount();

  // Second sheet: turn on (answered), then turn off.
  const second = await openSheet();
  await act(async () => {
    fireEvent.press(toggle(second));
    await settle();
  });
  await act(async () => {
    phone().answers[1](true);
    await settle();
  });
  expect(usePlayerStore.getState().remindersOptedIn).toBe(true);
  expect(ours()).toHaveLength(3);
  await act(async () => {
    fireEvent.press(toggle(second));
    await settle();
  });
  expect(usePlayerStore.getState().remindersOptedIn).toBe(false);
  expect(ours()).toHaveLength(0);

  // Only now does the first, stale prompt get its "yes".
  await act(async () => {
    phone().answers[0](true);
    await settle();
  });

  expect(usePlayerStore.getState().remindersOptedIn).toBe(false);
  expect(ours()).toHaveLength(0);
  expect(toggle(second).props.accessibilityState.checked).toBe(false);
});

it("while the phone is asking, the switch is busy and ignores further taps", async () => {
  const screen = await openSheet();
  await act(async () => {
    fireEvent.press(toggle(screen));
    await settle();
  });
  expect(toggle(screen).props.accessibilityState.disabled).toBe(true);
  await act(async () => {
    fireEvent.press(toggle(screen));
    fireEvent.press(toggle(screen));
    await settle();
  });
  expect(phone().answers).toHaveLength(1); // asked once

  await act(async () => {
    phone().answers[0](false); // the player says no on the phone
    await settle();
  });
  expect(usePlayerStore.getState().remindersOptedIn).toBe(false);
  expect(ours()).toHaveLength(0);
  expect(toggle(screen).props.accessibilityState.disabled).toBe(false);
});
