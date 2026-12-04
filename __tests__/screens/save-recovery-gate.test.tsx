/**
 * What the player sees when a save will not open (audit P1-1).
 *
 * A save the phone refused to hand over must never look like a first launch:
 * no monster picker, no empty house. The tabs and onboarding both show a
 * calm "couldn't open" screen with Try again; a retry that works opens the
 * real house; a read that never answers turns into a retry offer instead of
 * an endless spinner.
 */
import { act, fireEvent, render } from "@testing-library/react-native";

import TabLayout from "@/app/(tabs)/_layout";
import OnboardingScreen from "@/app/onboarding";
import { SAVE_GATE_SLOW_MS } from "@/hooks/use-save-gate";
import { PERSISTED_STORES } from "@/store/persisted-stores";
import { usePlayerStore } from "@/store/use-player-store";

type Ctl = {
  data: Map<string, string>;
  failReads: Record<string, number>;
  hang: Set<string>;
  release: Record<string, () => void>;
};
type Holder = typeof globalThis & {
  __mmGateCtl?: Ctl;
  __mmGateRedirects?: string[];
};
const holder = globalThis as Holder;
holder.__mmGateRedirects ??= [];

jest.mock("@react-native-async-storage/async-storage", () => {
  const h = globalThis as Holder;
  // Stores read their saves at import, before any test runs: start empty.
  h.__mmGateCtl ??= {
    data: new Map(),
    failReads: {},
    hang: new Set(),
    release: {},
  };
  return {
    getItem: jest.fn((key: string) => {
      const c = h.__mmGateCtl!;
      if (c.hang.has(key)) {
        return new Promise((resolve) => {
          c.release[key] = () =>
            resolve(c.data.has(key) ? c.data.get(key)! : null);
        });
      }
      if ((c.failReads[key] ?? 0) > 0) {
        c.failReads[key] -= 1;
        return Promise.reject(new Error("simulated I/O error"));
      }
      return Promise.resolve(c.data.has(key) ? c.data.get(key)! : null);
    }),
    setItem: jest.fn(async (key: string, value: string) => {
      h.__mmGateCtl!.data.set(key, value);
    }),
    removeItem: jest.fn(async (key: string) => {
      h.__mmGateCtl!.data.delete(key);
    }),
  };
});

jest.mock("expo-router", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Text, View } = require("react-native");
  const h = globalThis as Holder;
  function Tabs({ children }: { children?: unknown }) {
    return (
      <View>
        <Text testID="tabs">tabs</Text>
        {children}
      </View>
    );
  }
  Tabs.Screen = function TabsScreen() {
    return null;
  };
  function Redirect({ href }: { href: string }) {
    h.__mmGateRedirects!.push(href);
    return null;
  }
  return {
    Tabs,
    Redirect,
    useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  };
});

jest.mock("expo-status-bar", () => ({ StatusBar: () => null }));
jest.mock("expo-haptics", () => ({
  impactAsync: jest.fn().mockResolvedValue(undefined),
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
}));
jest.mock("@/utils/daily-nudge", () => ({
  requestNudgePermission: jest.fn().mockResolvedValue(false),
  rescheduleDailyNudges: jest.fn().mockResolvedValue(undefined),
}));

const PLAYER_SAVE = JSON.stringify({
  state: {
    totalPoints: 300,
    spentPoints: 20,
    streak: 2,
    lastActiveDay: "",
    activeDaysCount: 5,
    isPremium: false,
    selectedMonster: "luna",
    monsterName: "Moth",
    hasCompletedOnboarding: true,
  },
  version: 6,
});

const ctl = () => holder.__mmGateCtl!;
const redirects = () => holder.__mmGateRedirects!;

async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

/**
 * Put every store back into "cold start" against the current ctl: each
 * re-reads its save, so a configured failure lands on this launch.
 */
async function relaunch() {
  await act(async () => {
    for (const { store } of PERSISTED_STORES) void store.persist.rehydrate();
    await flush();
  });
}

beforeEach(() => {
  holder.__mmGateCtl = {
    data: new Map([["mm-player", PLAYER_SAVE]]),
    failReads: {},
    hang: new Set(),
    release: {},
  };
  holder.__mmGateRedirects = [];
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("tabs when a save will not open", () => {
  it("opens normally when every save loads", async () => {
    await relaunch();
    const screen = render(<TabLayout />);
    await act(flush);

    expect(screen.getByTestId("tabs")).toBeTruthy();
    expect(screen.queryByText("Try again")).toBeNull();
    expect(redirects()).toEqual([]);
  });

  it("shows the gentle retry screen — not onboarding, not tabs", async () => {
    ctl().failReads["mm-player"] = 1;
    await relaunch();
    const screen = render(<TabLayout />);
    await act(flush);

    expect(screen.getByText("Your save didn't open")).toBeTruthy();
    expect(
      screen.getByText(/We haven't changed or erased anything/),
    ).toBeTruthy();
    expect(screen.getByLabelText("Try again")).toBeTruthy();
    expect(screen.queryByTestId("tabs")).toBeNull();
    expect(redirects()).toEqual([]);
    expect(ctl().data.get("mm-player")).toBe(PLAYER_SAVE);
  });

  it("opens the real house when Try again works", async () => {
    ctl().failReads["mm-player"] = 1;
    await relaunch();
    const screen = render(<TabLayout />);
    await act(flush);

    await act(async () => {
      fireEvent.press(screen.getByLabelText("Try again"));
      await flush();
    });

    expect(screen.getByTestId("tabs")).toBeTruthy();
    expect(redirects()).toEqual([]);
    expect(usePlayerStore.getState().selectedMonster).toBe("luna");
    expect(usePlayerStore.getState().monsterName).toBe("Moth");
  });

  it("stays on the retry screen, with a hint, while failures repeat", async () => {
    ctl().failReads["mm-player"] = 3;
    await relaunch();
    const screen = render(<TabLayout />);
    await act(flush);

    for (let i = 0; i < 2; i++) {
      await act(async () => {
        fireEvent.press(screen.getByLabelText("Try again"));
        await flush();
      });
    }

    expect(screen.getByText("Your save didn't open")).toBeTruthy();
    expect(screen.getByText(/Still stuck\?/)).toBeTruthy();
    expect(screen.queryByTestId("tabs")).toBeNull();
    expect(redirects()).toEqual([]);
    expect(ctl().data.get("mm-player")).toBe(PLAYER_SAVE);

    await act(async () => {
      fireEvent.press(screen.getByLabelText("Try again"));
      await flush();
    });
    expect(screen.getByTestId("tabs")).toBeTruthy();
  });

  it("turns a read that never answers into a retry offer, then opens when it lands", async () => {
    jest.useFakeTimers();
    ctl().hang.add("mm-player");
    await relaunch();
    const screen = render(<TabLayout />);
    await act(flush);

    expect(screen.getByLabelText("Opening Mess Monster")).toBeTruthy();

    act(() => {
      jest.advanceTimersByTime(SAVE_GATE_SLOW_MS);
    });
    expect(screen.getByText("Still opening the house…")).toBeTruthy();
    expect(screen.getByLabelText("Try again")).toBeTruthy();

    await act(async () => {
      ctl().release["mm-player"]();
      await flush();
    });
    expect(screen.getByTestId("tabs")).toBeTruthy();
    expect(redirects()).toEqual([]);
  });

  // F-07: a retry whose read also hangs used to leave a disabled spinner
  // forever, and the "Still stuck?" hint could never appear.
  it("offers Try again again when a retried read also hangs, then opens when it lands", async () => {
    jest.useFakeTimers();
    ctl().hang.add("mm-player");
    await relaunch();
    const screen = render(<TabLayout />);
    await act(flush);
    // The retry button's own disabled flag (the Pressable's accessibilityState).
    const disabled = (label: string): boolean =>
      screen.getByLabelText(label).props.accessibilityState?.disabled === true;

    act(() => {
      jest.advanceTimersByTime(SAVE_GATE_SLOW_MS);
    });
    expect(disabled("Try again")).toBe(false);

    // Two retries in a row, each of whose reads also never answers.
    for (let round = 1; round <= 2; round++) {
      await act(async () => {
        fireEvent.press(screen.getByLabelText("Try again"));
        await flush();
      });
      // While the retry is still young: a spinner, not a second press.
      expect(disabled("Trying again")).toBe(true);
      expect(screen.queryByTestId("tabs")).toBeNull();

      act(() => {
        jest.advanceTimersByTime(SAVE_GATE_SLOW_MS);
      });
      // The retried read hung too: Try again is offered again.
      expect(screen.getByText("Still opening the house…")).toBeTruthy();
      expect(disabled("Try again")).toBe(false);
      expect(screen.queryByLabelText("Trying again")).toBeNull();
      if (round === 1) expect(screen.queryByText(/Still stuck\?/)).toBeNull();
      else expect(screen.getByText(/Still stuck\?/)).toBeTruthy();
    }

    // Nothing was written over while the reads hung.
    expect(ctl().data.get("mm-player")).toBe(PLAYER_SAVE);
    expect(redirects()).toEqual([]);

    // The latest read finally answers: the real house opens, choice intact.
    await act(async () => {
      ctl().release["mm-player"]();
      await flush();
    });
    expect(screen.getByTestId("tabs")).toBeTruthy();
    expect(redirects()).toEqual([]);
    expect(usePlayerStore.getState().selectedMonster).toBe("luna");
    expect(usePlayerStore.getState().monsterName).toBe("Moth");
    expect(ctl().data.get("mm-player")).toContain('"selectedMonster":"luna"');
  });
});

describe("onboarding when a save will not open", () => {
  it("never offers the monster picker for a save it could not read", async () => {
    ctl().failReads["mm-player"] = 1;
    await relaunch();
    const screen = render(<OnboardingScreen />);
    await act(flush);

    expect(screen.getByText("Your save didn't open")).toBeTruthy();
    expect(screen.queryByText("Begin")).toBeNull();
    expect(redirects()).toEqual([]);

    await act(async () => {
      fireEvent.press(screen.getByLabelText("Try again"));
      await flush();
    });
    // The real save says onboarding is done: straight back to the house.
    expect(redirects()).toEqual(["/(tabs)"]);
  });
});
