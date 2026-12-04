/**
 * Evening reminders under racing and failing operations (F-02 follow-up).
 *
 * The real reminder code runs against a fake phone whose every answer can be
 * delayed, held or made to fail. Rule under test: whatever order things
 * finish in, the reminders left on the phone match the player's latest
 * choice, and switching off never leaves a stale run's reminders behind
 * (except one the phone itself refuses to cancel, which later runs retry).
 *
 * Timing is deterministic: delays are counted in setImmediate ticks from a
 * fixed-seed generator, so every run takes the same interleavings.
 */
import { usePlayerStore } from "@/store/use-player-store";
import {
  cancelDailyNudges,
  NUDGE_IDS,
  rescheduleDailyNudges,
} from "@/utils/daily-nudge";

type Phone = {
  granted: boolean;
  scheduled: Set<string>;
  scheduleCalls: string[];
  failCancel: Set<string>; // ids the phone refuses to cancel
  failScheduleCall: number | null; // the nth schedule call (0-based) throws
  hold: Partial<Record<"permission" | "schedule", Promise<void> | null>>;
  delay: () => number; // ticks to wait inside every phone call
};
type Ctl = { data: Map<string, string> };
type Holder = typeof globalThis & { __mmRacePhone?: Phone; __mmRaceCtl?: Ctl };
const holder = globalThis as Holder;

jest.mock("@react-native-async-storage/async-storage", () => {
  const h = globalThis as Holder;
  h.__mmRaceCtl ??= { data: new Map() };
  return {
    getItem: jest.fn(
      async (key: string) => h.__mmRaceCtl!.data.get(key) ?? null,
    ),
    setItem: jest.fn(async (key: string, value: string) => {
      h.__mmRaceCtl!.data.set(key, value);
    }),
    removeItem: jest.fn(async (key: string) => {
      h.__mmRaceCtl!.data.delete(key);
    }),
  };
});

jest.mock("@/utils/notifications-api", () => {
  const p = () => (globalThis as Holder).__mmRacePhone!;
  const wait = async () => {
    for (let i = p().delay(); i > 0; i--) {
      await new Promise<void>((r) => setImmediate(r));
    }
  };
  const api = {
    setNotificationHandler: jest.fn(),
    setNotificationChannelAsync: jest.fn().mockResolvedValue(null),
    AndroidImportance: { DEFAULT: 3 },
    getPermissionsAsync: jest.fn(async () => {
      await wait();
      if (p().hold.permission) await p().hold.permission;
      return { granted: p().granted, canAskAgain: true };
    }),
    requestPermissionsAsync: jest.fn(async () => ({
      granted: p().granted,
      canAskAgain: true,
    })),
    cancelScheduledNotificationAsync: jest.fn(async (id: string) => {
      await wait();
      if (p().failCancel.has(id)) throw new Error(`phone refused ${id}`);
      p().scheduled.delete(id);
    }),
    scheduleNotificationAsync: jest.fn(async (req: { identifier: string }) => {
      await wait();
      if (p().hold.schedule) await p().hold.schedule;
      const n = p().scheduleCalls.length;
      p().scheduleCalls.push(req.identifier);
      if (p().failScheduleCall === n) throw new Error("phone refused schedule");
      p().scheduled.add(req.identifier);
      return req.identifier;
    }),
    SchedulableTriggerInputTypes: { DATE: "date" },
  };
  return { loadNotifications: jest.fn(async () => api) };
});

const OTHER = "not-mess-monster-alarm";
const phone = () => holder.__mmRacePhone!;
const ours = () =>
  NUDGE_IDS.filter((id) => phone().scheduled.has(id))
    .slice()
    .sort();
const ALL = [...NUDGE_IDS].sort();

/** Small fixed-seed generator (mulberry32). */
function seeded(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

async function ticks(n: number) {
  for (let i = 0; i < n; i++) {
    await new Promise<void>((r) => setImmediate(r));
  }
}

function freshPhone(over: Partial<Phone> = {}) {
  holder.__mmRacePhone = {
    granted: true,
    scheduled: new Set([OTHER]),
    scheduleCalls: [],
    failCancel: new Set(),
    failScheduleCall: null,
    hold: {},
    delay: () => 0,
    ...over,
  };
}

/** What the Care settings switch does once the phone has said yes / on off. */
const switchOn = () => {
  usePlayerStore.getState().setRemindersOptedIn(true);
  return rescheduleDailyNudges("Pip", false);
};
const switchOff = () => {
  usePlayerStore.getState().setRemindersOptedIn(false);
  return cancelDailyNudges();
};
const careAction = () => rescheduleDailyNudges("Pip", true);

beforeAll(async () => {
  holder.__mmRaceCtl = { data: new Map() };
  freshPhone();
  await usePlayerStore.persist.rehydrate();
  await ticks(5);
});

beforeEach(async () => {
  freshPhone();
  usePlayerStore.getState().setRemindersOptedIn(false);
  await cancelDailyNudges(); // let any earlier queue finish
  freshPhone();
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("the player's latest choice always wins", () => {
  it("every sequence of on / off / care (up to 4 steps), under 4 timing patterns", async () => {
    const steps = { on: switchOn, off: switchOff, care: careAction };
    const names = Object.keys(steps) as (keyof typeof steps)[];
    const sequences: (keyof typeof steps)[][] = [];
    const grow = (prefix: (keyof typeof steps)[]) => {
      if (prefix.length) sequences.push(prefix);
      if (prefix.length === 4) return;
      for (const n of names) grow([...prefix, n]);
    };
    grow([]);
    expect(sequences).toHaveLength(3 + 9 + 27 + 81);

    let checked = 0;
    for (const seed of [1, 2, 3, 4]) {
      const rnd = seeded(seed);
      for (const seq of sequences) {
        // start from a known state: off, nothing of ours on the phone
        freshPhone();
        usePlayerStore.getState().setRemindersOptedIn(false);
        await cancelDailyNudges();
        freshPhone({ delay: () => Math.floor(rnd() * 3) });

        const pending: Promise<void>[] = [];
        for (const step of seq) {
          pending.push(steps[step]());
          // the next tap lands while earlier work is still in flight
          await ticks(Math.floor(rnd() * 4));
        }
        await Promise.all(pending);

        const lastChoice = [...seq].reverse().find((s) => s !== "care");
        const want = lastChoice === "on" ? ALL : [];
        const label = `seed ${seed}: ${seq.join(" → ")}`;
        expect({ label, ours: ours() }).toEqual({ label, ours: want });
        expect(phone().scheduled.has(OTHER)).toBe(true);
        expect(
          phone().scheduleCalls.every((id) => NUDGE_IDS.includes(id)),
        ).toBe(true);
        checked += 1;
      }
    }
    expect(checked).toBe(480);
  });
});

describe("switching off while a run is under way", () => {
  it("stops a run that is part-way through scheduling", async () => {
    usePlayerStore.getState().setRemindersOptedIn(true);
    // The phone is slow to accept the first reminder.
    let release!: () => void;
    phone().hold.schedule = new Promise<void>((r) => (release = r));
    const run = rescheduleDailyNudges("Pip", false);
    await ticks(10);
    expect(phone().scheduleCalls).toEqual([]); // waiting on the phone

    // The player switches off right then.
    const off = switchOff();
    phone().hold.schedule = null;
    release();
    await Promise.all([run, off]);

    expect(ours()).toEqual([]);
    // The call already in the phone's hands finished; no further ones were
    // made (before this fix the stale run went on to schedule all three).
    expect(phone().scheduleCalls).toHaveLength(1);
  });

  it("switching off while the run waits on phone permission", async () => {
    usePlayerStore.getState().setRemindersOptedIn(true);
    let release!: () => void;
    phone().hold.permission = new Promise<void>((r) => (release = r));
    const run = rescheduleDailyNudges("Pip", false);
    await ticks(10);
    const off = switchOff();
    phone().hold.permission = null;
    release();
    await Promise.all([run, off]);
    expect(ours()).toEqual([]);
    expect(phone().scheduleCalls).toEqual([]);
  });

  it("a stale run can't leave reminders when the phone refuses one cancel", async () => {
    // Three reminders from earlier are on the phone, which now refuses to
    // cancel the first. Before the fix: the stale run re-added all three and
    // the switch-off's cancel stopped at the refusal, so all three stayed.
    for (const id of NUDGE_IDS) phone().scheduled.add(id);
    phone().failCancel.add(NUDGE_IDS[0]);
    usePlayerStore.getState().setRemindersOptedIn(true);
    let release!: () => void;
    phone().hold.permission = new Promise<void>((r) => (release = r));
    const run = rescheduleDailyNudges("Pip", false);
    await ticks(10);

    const off = switchOff();
    phone().hold.permission = null;
    release();
    await Promise.all([run, off]);

    expect(phone().scheduleCalls).toEqual([]);
    expect(ours()).toEqual([NUDGE_IDS[0]]); // only the one the phone refused
    expect(phone().scheduled.has(OTHER)).toBe(true);

    // Once the phone cooperates, the next launch or care action clears it.
    phone().failCancel.clear();
    await careAction();
    expect(ours()).toEqual([]);
  });
});

describe("failures from the phone", () => {
  it("one refused cancel doesn't stop the others", async () => {
    usePlayerStore.getState().setRemindersOptedIn(true);
    await careAction();
    expect(ours()).toEqual(ALL);

    phone().failCancel.add(NUDGE_IDS[1]);
    await switchOff();
    expect(ours()).toEqual([NUDGE_IDS[1]]);
    expect(phone().scheduled.has(OTHER)).toBe(true);

    phone().failCancel.clear();
    await careAction(); // next launch / care: consent is off, so it clears
    expect(ours()).toEqual([]);
  });

  it("a failed schedule leaves no duplicates and the next run repairs it", async () => {
    usePlayerStore.getState().setRemindersOptedIn(true);
    phone().failScheduleCall = 1; // the second reminder fails
    await careAction();
    expect(ours()).toEqual([NUDGE_IDS[0]]);

    phone().failScheduleCall = null;
    await careAction();
    expect(ours()).toEqual(ALL);
    await switchOff();
    expect(ours()).toEqual([]);
  });

  it("permission revoked between runs: ours are cleared, nothing new is added", async () => {
    usePlayerStore.getState().setRemindersOptedIn(true);
    await careAction();
    expect(ours()).toEqual(ALL);
    phone().granted = false;
    await careAction();
    expect(ours()).toEqual([]);
    expect(usePlayerStore.getState().remindersOptedIn).toBe(true);
  });
});

describe("reminder ids", () => {
  it("are the same three fixed ids every version has used", () => {
    // Changing these would strand reminders an older version scheduled.
    expect(NUDGE_IDS).toEqual([
      "daily-nudge-0",
      "daily-nudge-1",
      "daily-nudge-2",
    ]);
  });
});
