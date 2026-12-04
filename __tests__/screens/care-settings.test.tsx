/**
 * The Care settings sheet is the quiet house-rules door: reminders, privacy,
 * and a way to write us. It must not grant premium or write before hydration.
 *
 * Evening reminders (audit F-02) are off until the player turns them on here;
 * this is the only place the phone is ever asked. The scheduling rules
 * themselves are covered in __tests__/utils/daily-nudge-consent.test.ts.
 */
import { act, fireEvent, render } from "@testing-library/react-native";
import { Linking } from "react-native";

import HomeScreen from "@/app/(tabs)/index";
import { usePetStore } from "@/store/use-pet-store";
import { usePlayerStore } from "@/store/use-player-store";
import {
  cancelDailyNudges,
  getNudgePermission,
  requestNudgePermission,
  rescheduleDailyNudges,
} from "@/utils/daily-nudge";

jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: jest.fn().mockResolvedValue(null),
  setItem: jest.fn().mockResolvedValue(undefined),
  removeItem: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("expo-haptics", () => ({
  impactAsync: jest.fn().mockResolvedValue(undefined),
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
}));

jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: jest.fn(), replace: jest.fn() }),
}));

jest.mock("@/utils/daily-nudge", () => {
  // Same "latest flip wins" bookkeeping as the real module.
  let latest = 0;
  return {
    requestNudgePermission: jest.fn().mockResolvedValue(true),
    rescheduleDailyNudges: jest.fn().mockResolvedValue(undefined),
    cancelDailyNudges: jest.fn().mockResolvedValue(undefined),
    getNudgePermission: jest.fn().mockResolvedValue("granted"),
    beginReminderChange: () => ++latest,
    isLatestReminderChange: (change: number) => change === latest,
  };
});

jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });

async function flushHydration() {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function reminderSwitch(screen: ReturnType<typeof render>) {
  return screen.getByRole("switch", { name: "Evening reminders" });
}

async function openSettings() {
  usePlayerStore.setState({ selectedMonster: "nilly" });
  usePetStore.setState({
    lastSessionAt: Date.now(),
    lastCaredAt: Date.now(),
  });
  const screen = render(<HomeScreen />);
  await act(async () => {
    await flushHydration();
  });
  await act(async () => {
    fireEvent.press(screen.getByLabelText("Open care settings"));
  });
  expect(screen.getByLabelText("Care settings")).toBeTruthy();
  return screen;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getNudgePermission).mockResolvedValue("granted");
});

describe("Care settings", () => {
  it("opens from Home and shows privacy without leaving the phone", async () => {
    usePlayerStore.setState({
      isPremium: false,
      selectedMonster: "nilly",
      monsterName: "Pip",
      hasCompletedOnboarding: true,
    });
    usePetStore.setState({
      lastSessionAt: Date.now(),
      lastCaredAt: Date.now(),
    });

    const screen = render(<HomeScreen />);
    await act(async () => {
      await flushHydration();
    });

    // Opening the sheet quietly checks phone permission; let that settle.
    await act(async () => {
      fireEvent.press(screen.getByLabelText("Open care settings"));
    });
    expect(screen.getByLabelText("Care settings")).toBeTruthy();

    fireEvent.press(screen.getByLabelText("Read the privacy note"));
    expect(screen.getByLabelText("Privacy note")).toBeTruthy();
    expect(
      screen.getByText(/Your chores, points, and monster live on this phone/),
    ).toBeTruthy();
  });

  it("turns evening reminders on only when the player asks and the phone agrees", async () => {
    usePlayerStore.setState({
      selectedMonster: "nilly",
      monsterName: "Pip",
      notifPermissionAsked: false,
      remindersOptedIn: false,
    });
    const screen = await openSettings();

    // Opening the sheet only looks; it never shows the phone's prompt.
    expect(requestNudgePermission).not.toHaveBeenCalled();
    expect(reminderSwitch(screen).props.accessibilityState.checked).toBe(false);
    expect(screen.getByText("Off")).toBeTruthy();

    await act(async () => {
      fireEvent.press(reminderSwitch(screen));
    });

    expect(requestNudgePermission).toHaveBeenCalledTimes(1);
    expect(usePlayerStore.getState().notifPermissionAsked).toBe(true);
    expect(usePlayerStore.getState().remindersOptedIn).toBe(true);
    expect(rescheduleDailyNudges).toHaveBeenCalledWith("Pip", true);
    expect(screen.getByText(/Evening reminders are on/)).toBeTruthy();
    expect(reminderSwitch(screen).props.accessibilityState.checked).toBe(true);
    expect(screen.getByText("On")).toBeTruthy();
  });

  it("stays off, kindly, when the phone says no", async () => {
    jest.mocked(requestNudgePermission).mockResolvedValueOnce(false);
    jest.mocked(getNudgePermission).mockResolvedValue("blocked");
    usePlayerStore.setState({ monsterName: "Pip", remindersOptedIn: false });
    const screen = await openSettings();

    await act(async () => {
      fireEvent.press(reminderSwitch(screen));
    });

    expect(usePlayerStore.getState().remindersOptedIn).toBe(false);
    expect(rescheduleDailyNudges).not.toHaveBeenCalled();
    expect(reminderSwitch(screen).props.accessibilityState.checked).toBe(false);
    expect(screen.getByText(/That’s okay/)).toBeTruthy();
    fireEvent.press(screen.getByLabelText("Open phone settings"));
    expect(Linking.openSettings).toHaveBeenCalled();
  });

  it("turning reminders off cancels them and remembers the choice", async () => {
    usePlayerStore.setState({ monsterName: "Pip", remindersOptedIn: true });
    const screen = await openSettings();
    expect(reminderSwitch(screen).props.accessibilityState.checked).toBe(true);

    await act(async () => {
      fireEvent.press(reminderSwitch(screen));
    });

    expect(cancelDailyNudges).toHaveBeenCalledTimes(1);
    expect(requestNudgePermission).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().remindersOptedIn).toBe(false);
    expect(screen.getByText(/Evening reminders are off/)).toBeTruthy();
    expect(reminderSwitch(screen).props.accessibilityState.checked).toBe(false);
  });

  it("explains, without nagging, when the phone has since blocked reminders", async () => {
    jest.mocked(getNudgePermission).mockResolvedValue("blocked");
    usePlayerStore.setState({ monsterName: "Pip", remindersOptedIn: true });
    const screen = await openSettings();

    expect(
      screen.getByText(/your phone is blocking notifications/),
    ).toBeTruthy();
    expect(screen.getByLabelText("Open phone settings")).toBeTruthy();
    expect(requestNudgePermission).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().remindersOptedIn).toBe(true);
  });

  it("a quick double tap asks the phone once", async () => {
    let answer!: (granted: boolean) => void;
    jest
      .mocked(requestNudgePermission)
      .mockImplementationOnce(() => new Promise((r) => (answer = r)));
    usePlayerStore.setState({ monsterName: "Pip", remindersOptedIn: false });
    const screen = await openSettings();

    const toggle = reminderSwitch(screen);
    await act(async () => {
      fireEvent.press(toggle);
      fireEvent.press(toggle);
    });
    await act(async () => {
      answer(true);
    });

    expect(requestNudgePermission).toHaveBeenCalledTimes(1);
    expect(rescheduleDailyNudges).toHaveBeenCalledTimes(1);
    expect(usePlayerStore.getState().remindersOptedIn).toBe(true);
  });
});
