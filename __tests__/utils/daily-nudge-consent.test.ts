/**
 * Evening reminders need the player's own yes (audit F-02).
 *
 * The real scheduler runs here against a fake phone: a notification list
 * keyed by id (as the phone keeps it) and a permission the test controls.
 * The phone also holds a notification that is not ours; nothing may touch it.
 *
 * Rules under test:
 *   - reminders are off by default, and phone permission alone is not a yes
 *   - something is scheduled only with BOTH the player's yes and the phone's
 *   - turning off removes Mess Monster's reminders and nothing else
 *   - the phone's prompt is never shown again once the phone says no
 *   - repeated or overlapping calls never stack duplicates
 *   - a save that could not be read never turns reminders on
 *   - reminders change nothing about care or progression
 */
import { canWriteSave } from "@/store/persist-health";
import { usePetStore } from "@/store/use-pet-store";
import { usePlayerStore } from "@/store/use-player-store";
import {
  cancelDailyNudges,
  getNudgePermission,
  NUDGE_HOUR,
  NUDGE_IDS,
  requestNudgePermission,
  rescheduleDailyNudges,
} from "@/utils/daily-nudge";

type Scheduled = {
  identifier: string;
  content: { title: string; body: string };
  trigger: { date: Date };
};
type Phone = {
  granted: boolean;
  canAskAgain: boolean;
  answer: boolean; // what the player taps on the phone's own prompt
  prompts: number; // how many times the phone's prompt was shown
  requests: number; // how many times the app asked the phone at all
  scheduled: Map<string, Scheduled>;
  scheduleCalls: string[];
  holdPermission: Promise<void> | null;
};
type Ctl = { data: Map<string, string>; failReads: Record<string, number> };
type Holder = typeof globalThis & { __mmPhone?: Phone; __mmNudgeCtl?: Ctl };
const holder = globalThis as Holder;

jest.mock("@react-native-async-storage/async-storage", () => {
  const h = globalThis as Holder;
  h.__mmNudgeCtl ??= { data: new Map(), failReads: {} };
  return {
    getItem: jest.fn((key: string) => {
      const c = h.__mmNudgeCtl!;
      if ((c.failReads[key] ?? 0) > 0) {
        c.failReads[key] -= 1;
        return Promise.reject(new Error("simulated I/O error"));
      }
      return Promise.resolve(c.data.has(key) ? c.data.get(key)! : null);
    }),
    setItem: jest.fn(async (key: string, value: string) => {
      h.__mmNudgeCtl!.data.set(key, value);
    }),
    removeItem: jest.fn(async (key: string) => {
      h.__mmNudgeCtl!.data.delete(key);
    }),
  };
});

const phone = () => holder.__mmPhone!;
// The phone. Stands in for utils/notifications-api, the one place the app
// loads expo-notifications (Jest here cannot run that file's import()).
jest.mock("@/utils/notifications-api", () => {
  const p = () => (globalThis as Holder).__mmPhone!;
  const api = {
    setNotificationHandler: jest.fn(),
    setNotificationChannelAsync: jest.fn().mockResolvedValue(null),
    AndroidImportance: { DEFAULT: 3 },
    getPermissionsAsync: jest.fn(async () => {
      if (p().holdPermission) await p().holdPermission;
      return { granted: p().granted, canAskAgain: p().canAskAgain };
    }),
    requestPermissionsAsync: jest.fn(async () => {
      const ph = p();
      ph.requests += 1;
      if (ph.canAskAgain) {
        ph.prompts += 1;
        ph.granted = ph.answer;
        if (!ph.answer) ph.canAskAgain = false;
      }
      return { granted: ph.granted, canAskAgain: ph.canAskAgain };
    }),
    cancelScheduledNotificationAsync: jest.fn(async (id: string) => {
      p().scheduled.delete(id);
    }),
    scheduleNotificationAsync: jest.fn(async (req: Scheduled) => {
      p().scheduleCalls.push(req.identifier);
      p().scheduled.set(req.identifier, req); // same id replaces, as on a phone
      return req.identifier;
    }),
    SchedulableTriggerInputTypes: { DATE: "date" },
  };
  return { loadNotifications: jest.fn(async () => api) };
});

const OTHER_ID = "not-mess-monster-alarm";

function freshPhone(over: Partial<Phone> = {}): void {
  holder.__mmPhone = {
    granted: true,
    canAskAgain: true,
    answer: true,
    prompts: 0,
    requests: 0,
    scheduled: new Map([
      [
        OTHER_ID,
        {
          identifier: OTHER_ID,
          content: { title: "Someone else's", body: "" },
          trigger: { date: new Date(2099, 0, 1) },
        },
      ],
    ]),
    scheduleCalls: [],
    holdPermission: null,
    ...over,
  };
}

const ours = () =>
  [...phone().scheduled.keys()].filter((id) => NUDGE_IDS.includes(id)).sort();
const othersIntact = () => phone().scheduled.has(OTHER_ID);

/** Let fire-and-forget scheduling from care actions finish. */
async function settle() {
  for (let i = 0; i < 8; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const PLAYER_V6 = (extra: Record<string, unknown> = {}, version = 6) =>
  JSON.stringify({
    state: {
      totalPoints: 300,
      spentPoints: 20,
      streak: 2,
      lastActiveDay: "",
      activeDaysCount: 5,
      isPremium: false,
      selectedMonster: "nilly",
      monsterName: "Pip",
      hasCompletedOnboarding: true,
      ...extra,
    },
    version,
  });

/** Re-read the player save from the fake disk, like a cold start. */
async function reloadPlayer() {
  try {
    await usePlayerStore.persist.rehydrate();
  } catch {
    // An unreadable save: the store records it; tests check the outcome.
  }
  await settle();
}

/**
 * A cold start: a brand-new copy of the app's modules reading the same fake
 * disk. require(), not import(): Jest here cannot run dynamic import().
 */
function loadFreshApp() {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const fresh =
    require("@/store/use-player-store") as typeof import("@/store/use-player-store");
  const nudge =
    require("@/utils/daily-nudge") as typeof import("@/utils/daily-nudge");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return { fresh, nudge };
}

beforeEach(async () => {
  freshPhone();
  holder.__mmNudgeCtl = { data: new Map(), failReads: {} };
  await reloadPlayer();
  usePlayerStore.setState({ remindersOptedIn: false, monsterName: "Pip" });
  await settle();
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("off until the player says yes", () => {
  it("a new install starts with reminders off and schedules nothing", async () => {
    expect(usePlayerStore.getState().remindersOptedIn).toBe(false);
    await rescheduleDailyNudges("Pip", false);
    expect(ours()).toEqual([]);
    expect(phone().scheduleCalls).toEqual([]);
    expect(othersIntact()).toBe(true);
  });

  it("phone permission alone is not a yes: repeated care schedules nothing", async () => {
    // Granted on the phone (e.g. allowed by an older version), no in-app yes.
    expect(phone().granted).toBe(true);
    for (let i = 0; i < 10; i++) {
      usePetStore.getState().care();
      usePetStore.getState().applyPlay("nilly");
      await settle();
    }
    await rescheduleDailyNudges("Pip", true);
    await settle();
    expect(ours()).toEqual([]);
    expect(phone().scheduleCalls).toEqual([]);
    expect(phone().prompts).toBe(0);
  });

  it("an existing save from before reminders needed a yes reads as off", async () => {
    // A player the old version had already asked (and the phone allowed).
    holder.__mmNudgeCtl!.data.set(
      "mm-player",
      PLAYER_V6({ notifPermissionAsked: true }),
    );
    await reloadPlayer();
    expect(usePlayerStore.getState().monsterName).toBe("Pip");
    expect(usePlayerStore.getState().notifPermissionAsked).toBe(true);
    expect(usePlayerStore.getState().remindersOptedIn).toBe(false);

    // An older save version, migrated, is off too.
    holder.__mmNudgeCtl!.data.set("mm-player", PLAYER_V6({}, 3));
    await reloadPlayer();
    expect(usePlayerStore.getState().remindersOptedIn).toBe(false);

    await rescheduleDailyNudges("Pip", false);
    expect(ours()).toEqual([]);
  });

  it("a damaged reminders value in the save counts as off", async () => {
    for (const bad of ["yes", 1, "true", null, {}]) {
      holder.__mmNudgeCtl!.data.set(
        "mm-player",
        PLAYER_V6({ remindersOptedIn: bad }),
      );
      await reloadPlayer();
      expect(usePlayerStore.getState().remindersOptedIn).toBe(false);
    }
  });

  it("clears reminders an older version left behind, and only those", async () => {
    for (const id of NUDGE_IDS) {
      phone().scheduled.set(id, {
        identifier: id,
        content: { title: "old", body: "old" },
        trigger: { date: new Date(2099, 0, 2) },
      });
    }
    await rescheduleDailyNudges("Pip", false);
    expect(ours()).toEqual([]);
    expect(othersIntact()).toBe(true);
  });
});

describe("with the player's yes", () => {
  it("schedules one window of three gentle evening reminders", async () => {
    usePlayerStore.getState().setRemindersOptedIn(true);
    await rescheduleDailyNudges("Pip", true);

    expect(ours()).toEqual([...NUDGE_IDS].sort());
    const dates = NUDGE_IDS.map(
      (id) => phone().scheduled.get(id)!.trigger.date,
    );
    for (const d of dates) {
      expect(d.getHours()).toBe(NUDGE_HOUR);
      expect(d.getMinutes()).toBe(0);
    }
    // Cared today: starts tomorrow, one per day, consecutive.
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const dayIndex = (d: Date) =>
      Math.round(
        (new Date(d).setHours(0, 0, 0, 0) - today.getTime()) / 86_400_000,
      );
    expect(dates.map(dayIndex)).toEqual([1, 2, 3]);
    // Gentle, named, never guilt.
    for (const id of NUDGE_IDS) {
      const { title, body } = phone().scheduled.get(id)!.content;
      expect(`${title} ${body}`).not.toMatch(
        /sad|sick|hungry|miss|lonely|dying|neglect/i,
      );
    }
    expect(
      NUDGE_IDS.some((id) =>
        phone().scheduled.get(id)!.content.title.includes("Pip"),
      ),
    ).toBe(true);
    expect(othersIntact()).toBe(true);
  });

  it("repeated and overlapping care never stacks duplicate reminders", async () => {
    usePlayerStore.getState().setRemindersOptedIn(true);
    for (let i = 0; i < 10; i++) {
      usePetStore.getState().care();
      usePetStore.getState().applyPlay("nilly");
    }
    await Promise.all(
      Array.from({ length: 5 }, () => rescheduleDailyNudges("Pip", true)),
    );
    await settle();

    expect(ours()).toEqual([...NUDGE_IDS].sort());
    expect(phone().scheduled.size).toBe(NUDGE_IDS.length + 1);
    // Every schedule call used one of our three fixed ids.
    expect(phone().scheduleCalls.every((id) => NUDGE_IDS.includes(id))).toBe(
      true,
    );
  });

  it("is kept across a restart", async () => {
    usePlayerStore.getState().setRemindersOptedIn(true);
    await settle();
    expect(holder.__mmNudgeCtl!.data.get("mm-player")).toContain(
      '"remindersOptedIn":true',
    );

    // Cold start: a brand-new copy of the app's modules, same phone disk.
    await jest.isolateModulesAsync(async () => {
      const { fresh, nudge } = loadFreshApp();
      await settle();
      expect(fresh.usePlayerStore.persist.hasHydrated()).toBe(true);
      expect(fresh.usePlayerStore.getState().remindersOptedIn).toBe(true);
      expect(fresh.usePlayerStore.getState().monsterName).toBe("Pip");
      phone().scheduled.clear();
      await nudge.rescheduleDailyNudges("Pip", false);
    });
    expect(ours()).toEqual([...NUDGE_IDS].sort());
  });

  it("stays off across a restart when the player never said yes", async () => {
    usePlayerStore.getState().earnPoints(1); // any write: the save exists
    await settle();
    await jest.isolateModulesAsync(async () => {
      const { fresh, nudge } = loadFreshApp();
      await settle();
      expect(fresh.usePlayerStore.persist.hasHydrated()).toBe(true);
      expect(fresh.usePlayerStore.getState().remindersOptedIn).toBe(false);
      await nudge.rescheduleDailyNudges("Pip", false);
    });
    expect(ours()).toEqual([]);
  });
});

describe("turning reminders off", () => {
  it("removes Mess Monster's reminders, leaves everything else, and stays off", async () => {
    usePlayerStore.getState().setRemindersOptedIn(true);
    await rescheduleDailyNudges("Pip", false);
    expect(ours()).toHaveLength(3);

    usePlayerStore.getState().setRemindersOptedIn(false);
    await cancelDailyNudges();
    expect(ours()).toEqual([]);
    expect(othersIntact()).toBe(true);

    // Later care and launches don't bring them back.
    usePetStore.getState().care();
    await rescheduleDailyNudges("Pip", false);
    await settle();
    expect(ours()).toEqual([]);

    await settle();
    expect(holder.__mmNudgeCtl!.data.get("mm-player")).toContain(
      '"remindersOptedIn":false',
    );
  });

  it("wins over a reschedule that was already on its way", async () => {
    usePlayerStore.getState().setRemindersOptedIn(true);
    // A launch-time reschedule gets as far as asking the phone, and waits.
    let release!: () => void;
    phone().holdPermission = new Promise<void>((r) => (release = r));
    const inFlight = rescheduleDailyNudges("Pip", false);
    await settle();

    // Meanwhile the player switches reminders off.
    usePlayerStore.getState().setRemindersOptedIn(false);
    const off = cancelDailyNudges();

    phone().holdPermission = null;
    release();
    await Promise.all([inFlight, off]);
    await settle();
    expect(ours()).toEqual([]);
    expect(othersIntact()).toBe(true);
  });
});

describe("when the phone says no", () => {
  it("never shows the phone's prompt again once it can't ask", async () => {
    freshPhone({ granted: false, canAskAgain: true, answer: false });
    expect(await requestNudgePermission()).toBe(false);
    expect(phone().prompts).toBe(1);
    expect(await getNudgePermission()).toBe("blocked");

    expect(await requestNudgePermission()).toBe(false);
    expect(await requestNudgePermission()).toBe(false);
    expect(phone().prompts).toBe(1);
    // The app doesn't even ask: it stops once the phone says it can't.
    expect(phone().requests).toBe(1);
  });

  it("doesn't prompt at all when already allowed", async () => {
    expect(await requestNudgePermission()).toBe(true);
    expect(phone().prompts).toBe(0);
    expect(phone().requests).toBe(0);
  });

  it("revoked after opting in: our reminders clear, the player's choice is kept", async () => {
    usePlayerStore.getState().setRemindersOptedIn(true);
    await rescheduleDailyNudges("Pip", false);
    expect(ours()).toHaveLength(3);

    // The player turns notifications off for the app in phone settings.
    phone().granted = false;
    phone().canAskAgain = false;
    usePetStore.getState().care();
    await settle();
    await rescheduleDailyNudges("Pip", true);

    expect(ours()).toEqual([]);
    expect(othersIntact()).toBe(true);
    expect(phone().prompts).toBe(0);
    expect(usePlayerStore.getState().remindersOptedIn).toBe(true);
    expect(await getNudgePermission()).toBe("blocked");

    // Allowed again in phone settings: the next launch picks it back up.
    phone().granted = true;
    await rescheduleDailyNudges("Pip", false);
    expect(ours()).toHaveLength(3);
  });
});

describe("a save that could not be read", () => {
  it("never turns reminders on, even if memory says yes", async () => {
    holder.__mmNudgeCtl!.data.set(
      "mm-player",
      PLAYER_V6({ remindersOptedIn: true }),
    );
    holder.__mmNudgeCtl!.failReads["mm-player"] = 1;
    await reloadPlayer();
    expect(canWriteSave("mm-player")).toBe(false);

    // Even a stray in-memory yes doesn't count while the save is unread.
    usePlayerStore.setState({ remindersOptedIn: true });
    await rescheduleDailyNudges("Pip", false);
    expect(ours()).toEqual([]);
    expect(phone().scheduleCalls).toEqual([]);
    // The unread save on disk was not overwritten.
    expect(holder.__mmNudgeCtl!.data.get("mm-player")).toBe(
      PLAYER_V6({ remindersOptedIn: true }),
    );

    // A retry that reads it restores the player's real yes.
    await reloadPlayer();
    expect(canWriteSave("mm-player")).toBe(true);
    expect(usePlayerStore.getState().remindersOptedIn).toBe(true);
    await rescheduleDailyNudges("Pip", false);
    expect(ours()).toHaveLength(3);
  });
});

describe("reminders are only a courtesy", () => {
  it("care and progression come out the same with reminders on or off", async () => {
    jest.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 5, 15, 12));
    const pet0 = usePetStore.getState();
    const player0 = usePlayerStore.getState();
    const snapshot = () => {
      const p = usePetStore.getState();
      const pl = usePlayerStore.getState();
      return JSON.stringify({
        byMonster: p.byMonster,
        health: p.health,
        happiness: p.happiness,
        evolutionStage: p.evolutionStage,
        points: [pl.totalPoints, pl.spentPoints, pl.streak, pl.activeDaysCount],
      });
    };
    const play = async (remindersOn: boolean) => {
      usePetStore.setState(pet0, true);
      usePlayerStore.setState({ ...player0, remindersOptedIn: remindersOn });
      usePetStore.getState().care();
      usePetStore.getState().applyPlay("nilly");
      usePetStore.getState().addHappiness(5);
      usePlayerStore.getState().earnPoints(25);
      usePlayerStore.getState().recordActivity();
      await settle();
      return snapshot();
    };

    const withReminders = await play(true);
    const without = await play(false);
    expect(withReminders).toEqual(without);
  });
});
