/**
 * App launch re-plans evening reminders from the save (audit F-02).
 *
 * Launch is the one scheduling path no button press starts: after the pet
 * save loads (and waits for the player save), it re-plans the reminder
 * window. It must follow the player's stored choice — never phone permission
 * alone — and must not act on a player save it could not read.
 */
import { PERSISTED_STORES } from "@/store/persisted-stores";
import { canWriteSave } from "@/store/persist-health";
import { usePlayerStore } from "@/store/use-player-store";
import { NUDGE_IDS } from "@/utils/daily-nudge";

type Phone = {
  granted: boolean;
  scheduled: Set<string>;
  scheduleCalls: number;
  prompts: number;
};
type Ctl = { data: Map<string, string>; failReads: Record<string, number> };
type Holder = typeof globalThis & {
  __mmLaunchPhone?: Phone;
  __mmLaunchCtl?: Ctl;
};
const holder = globalThis as Holder;

jest.mock("@react-native-async-storage/async-storage", () => {
  const h = globalThis as Holder;
  h.__mmLaunchCtl ??= { data: new Map(), failReads: {} };
  return {
    getItem: jest.fn((key: string) => {
      const c = h.__mmLaunchCtl!;
      if ((c.failReads[key] ?? 0) > 0) {
        c.failReads[key] -= 1;
        return Promise.reject(new Error("simulated I/O error"));
      }
      return Promise.resolve(c.data.has(key) ? c.data.get(key)! : null);
    }),
    setItem: jest.fn(async (key: string, value: string) => {
      h.__mmLaunchCtl!.data.set(key, value);
    }),
    removeItem: jest.fn(async (key: string) => {
      h.__mmLaunchCtl!.data.delete(key);
    }),
  };
});

// The phone (see daily-nudge-consent.test.ts for why this module is faked).
jest.mock("@/utils/notifications-api", () => {
  const p = () => (globalThis as Holder).__mmLaunchPhone!;
  const api = {
    setNotificationHandler: jest.fn(),
    setNotificationChannelAsync: jest.fn().mockResolvedValue(null),
    AndroidImportance: { DEFAULT: 3 },
    getPermissionsAsync: jest.fn(async () => ({
      granted: p().granted,
      canAskAgain: true,
    })),
    requestPermissionsAsync: jest.fn(async () => {
      p().prompts += 1;
      return { granted: p().granted, canAskAgain: true };
    }),
    cancelScheduledNotificationAsync: jest.fn(async (id: string) => {
      p().scheduled.delete(id);
    }),
    scheduleNotificationAsync: jest.fn(async (req: { identifier: string }) => {
      p().scheduleCalls += 1;
      p().scheduled.add(req.identifier);
      return req.identifier;
    }),
    SchedulableTriggerInputTypes: { DATE: "date" },
  };
  return { loadNotifications: jest.fn(async () => api) };
});

const OTHER_ID = "not-mess-monster-alarm";
const phone = () => holder.__mmLaunchPhone!;
const ctl = () => holder.__mmLaunchCtl!;
const ours = () =>
  [...phone().scheduled].filter((id) => NUDGE_IDS.includes(id));

const playerSave = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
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
      ...extra,
    },
    version: 6,
  });

async function settle() {
  for (let i = 0; i < 10; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Every store re-reads its save, as on a cold start. */
async function relaunch() {
  for (const { store } of PERSISTED_STORES) {
    store.persist.rehydrate()?.catch(() => undefined);
  }
  await settle();
}

beforeEach(() => {
  // Each test is its own install: start memory from the store's defaults
  // (a reload with no save keeps whatever is in memory, as zustand does).
  usePlayerStore.setState(usePlayerStore.getInitialState(), true);
  holder.__mmLaunchPhone = {
    granted: true, // the phone allows notifications (e.g. from an old version)
    scheduled: new Set([OTHER_ID]),
    scheduleCalls: 0,
    prompts: 0,
  };
  holder.__mmLaunchCtl = { data: new Map(), failReads: {} };
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

it("an existing player who never opted in: launch clears old reminders, schedules none", async () => {
  // The previous version asked at the first reward and the phone allowed it,
  // so its three reminders are still on the phone.
  ctl().data.set("mm-player", playerSave({ notifPermissionAsked: true }));
  for (const id of NUDGE_IDS) phone().scheduled.add(id);

  await relaunch();

  expect(usePlayerStore.getState().monsterName).toBe("Moth");
  expect(usePlayerStore.getState().remindersOptedIn).toBe(false);
  expect(ours()).toEqual([]);
  expect(phone().scheduled.has(OTHER_ID)).toBe(true);
  expect(phone().scheduleCalls).toBe(0);
  expect(phone().prompts).toBe(0);
});

it("a player who opted in: each launch re-plans exactly one window", async () => {
  ctl().data.set("mm-player", playerSave({ remindersOptedIn: true }));

  await relaunch();
  expect(usePlayerStore.getState().remindersOptedIn).toBe(true);
  expect(ours().sort()).toEqual([...NUDGE_IDS].sort());

  await relaunch();
  await relaunch();
  expect(ours().sort()).toEqual([...NUDGE_IDS].sort());
  expect(phone().scheduled.size).toBe(NUDGE_IDS.length + 1);
  expect(phone().prompts).toBe(0);
});

it("a fresh install: launch schedules nothing and never prompts", async () => {
  await relaunch();
  expect(usePlayerStore.getState().remindersOptedIn).toBe(false);
  expect(ours()).toEqual([]);
  expect(phone().scheduleCalls).toBe(0);
  expect(phone().prompts).toBe(0);
});

it("an unreadable player save: launch schedules nothing until a retry reads it", async () => {
  ctl().data.set("mm-player", playerSave({ remindersOptedIn: true }));
  ctl().failReads["mm-player"] = 1;

  await relaunch();
  expect(canWriteSave("mm-player")).toBe(false);
  expect(phone().scheduleCalls).toBe(0);
  expect(ours()).toEqual([]);
  expect(ctl().data.get("mm-player")).toBe(
    playerSave({ remindersOptedIn: true }),
  );

  // Try again succeeds: launch finishes and follows the save's real answer.
  await usePlayerStore.persist.rehydrate();
  await settle();
  expect(canWriteSave("mm-player")).toBe(true);
  expect(usePlayerStore.getState().remindersOptedIn).toBe(true);
  expect(ours().sort()).toEqual([...NUDGE_IDS].sort());
});
