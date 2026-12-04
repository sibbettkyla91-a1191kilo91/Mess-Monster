/**
 * Evening reminders when the phone never answers, or answers late
 * (audit C-01 / C-02).
 *
 * The real reminder code runs against a fake phone. Each call can be made to
 * answer at once, fail at once, or HANG: a hung call is held until the test
 * answers it (success or failure), possibly long after the reminder code
 * gave up waiting, or never. Time is fake, so the 15-second limit is crossed
 * on purpose and deterministically.
 *
 * Rules under test:
 *   - a call that never answers can't hold up later reminder work
 *   - a schedule or cancel that lands late can't leave the phone disagreeing
 *     with the player's latest choice: one repair job puts it right
 *   - late answers can't start an endless chain of repairs
 *   - timers are always cleared; late failures never surface as unhandled
 *   - coming back to the app repairs what an earlier job couldn't finish,
 *     and does nothing at all when there is nothing to repair
 */
import { AppState, type AppStateStatus } from "react-native";

type Kind = "permission" | "schedule" | "cancel";
type Behaviour = "ok" | "fail" | "hang";
type Held = { kind: Kind; id: string | null; answer: (ok: boolean) => void };
type Phone = {
  granted: boolean;
  scheduled: Set<string>;
  calls: { kind: Kind; id: string | null }[];
  held: Held[];
  prompts: number;
  /** nth = how many earlier calls of this kind and id there were */
  behave: (kind: Kind, id: string | null, nth: number) => Behaviour;
};
type Ctl = { data: Map<string, string>; failPlayerRead: boolean };
type Holder = typeof globalThis & { __mmToPhone?: Phone; __mmToCtl?: Ctl };
const holder = globalThis as Holder;

jest.mock("@react-native-async-storage/async-storage", () => {
  const h = globalThis as Holder;
  h.__mmToCtl ??= { data: new Map(), failPlayerRead: false };
  return {
    getItem: jest.fn(async (key: string) => {
      if (h.__mmToCtl!.failPlayerRead && key === "mm-player") {
        throw new Error("simulated I/O error");
      }
      return h.__mmToCtl!.data.get(key) ?? null;
    }),
    setItem: jest.fn(async (key: string, value: string) => {
      h.__mmToCtl!.data.set(key, value);
    }),
    removeItem: jest.fn(async (key: string) => {
      h.__mmToCtl!.data.delete(key);
    }),
  };
});

jest.mock("@/utils/notifications-api", () => {
  const p = () => (globalThis as Holder).__mmToPhone!;
  function call<T>(kind: Kind, id: string | null, effect: () => T) {
    const P = p();
    const nth = P.calls.filter((c) => c.kind === kind && c.id === id).length;
    P.calls.push({ kind, id });
    const how = P.behave(kind, id, nth);
    if (how === "fail") {
      return Promise.reject(new Error(`phone refused ${kind} ${id}`));
    }
    if (how === "hang") {
      // What the phone does only happens when (if ever) it answers.
      return new Promise<T>((resolve, reject) => {
        P.held.push({
          kind,
          id,
          answer: (ok) =>
            ok
              ? resolve(effect())
              : reject(new Error(`phone failed late: ${kind} ${id}`)),
        });
      });
    }
    return Promise.resolve().then(effect);
  }
  const api = {
    setNotificationHandler: jest.fn(),
    setNotificationChannelAsync: jest.fn().mockResolvedValue(null),
    AndroidImportance: { DEFAULT: 3 },
    getPermissionsAsync: () =>
      call("permission", null, () => ({
        granted: p().granted,
        canAskAgain: true,
      })),
    requestPermissionsAsync: async () => {
      p().prompts += 1;
      return { granted: p().granted, canAskAgain: true };
    },
    scheduleNotificationAsync: (req: { identifier: string }) =>
      call("schedule", req.identifier, () => {
        p().scheduled.add(req.identifier);
        return req.identifier;
      }),
    cancelScheduledNotificationAsync: (id: string) =>
      call("cancel", id, () => {
        p().scheduled.delete(id);
      }),
    SchedulableTriggerInputTypes: { DATE: "date" },
  };
  return { loadNotifications: jest.fn(async () => api) };
});

jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] });

type Nudge = typeof import("@/utils/daily-nudge");
type PlayerStore = typeof import("@/store/use-player-store");
type Health = typeof import("@/store/persist-health");
let nudge: Nudge;
let player: PlayerStore["usePlayerStore"];
let health: Health;

const OTHER = "not-mess-monster-alarm";
const phone = () => holder.__mmToPhone!;
const ours = () => nudge.NUDGE_IDS.filter((id) => phone().scheduled.has(id));
const callsOf = (kind: Kind) => phone().calls.filter((c) => c.kind === kind);

function freshPhone(behave: Phone["behave"] = () => "ok") {
  holder.__mmToPhone = {
    granted: true,
    scheduled: new Set([OTHER]),
    calls: [],
    held: [],
    prompts: 0,
    behave,
  };
}

/** Let promise chains and setImmediate hops run (no fake time passes). */
async function flush() {
  for (let i = 0; i < 40; i++) {
    await new Promise<void>((r) => setImmediate(r));
  }
}

/**
 * Let queued work reach its next phone call, then let `ms` of fake time pass
 * and run whatever became due.
 */
async function wait(ms: number) {
  await flush();
  jest.advanceTimersByTime(ms);
  await flush();
}

/** Watch a promise without awaiting it (a hung one would never return). */
function watch(p: Promise<unknown>) {
  const state = { done: false };
  void p.then(() => (state.done = true));
  return state;
}

const setOn = (on: boolean) => player.getState().setRemindersOptedIn(on);

let unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

async function load() {
  // A fresh copy of the reminder module (and the save it reads) per test, so
  // no queue, timer or repair state leaks from one test into the next.
  jest.isolateModules(() => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    nudge = require("@/utils/daily-nudge");
    player = require("@/store/use-player-store").usePlayerStore;
    health = require("@/store/persist-health");
    /* eslint-enable @typescript-eslint/no-require-imports */
  });
  await player.persist.rehydrate();
  await flush();
}

beforeEach(async () => {
  holder.__mmToCtl = { data: new Map(), failPlayerRead: false };
  freshPhone();
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
  jest.spyOn(console, "warn").mockImplementation(() => {});
  await load();
});

afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
  jest.restoreAllMocks();
  jest.clearAllTimers();
});

describe("a phone call that never answers can't block later reminder work", () => {
  it("a permission check that never answers", async () => {
    setOn(true);
    phone().behave = (kind) => (kind === "permission" ? "hang" : "ok");

    const run = watch(nudge.rescheduleDailyNudges("Pip", false));
    await flush();
    expect(run.done).toBe(false); // waiting on the phone
    await wait(nudge.PHONE_WAIT_MS);
    expect(run.done).toBe(true); // gave up; nothing scheduled
    expect(callsOf("schedule")).toHaveLength(0);
    expect(ours()).toEqual([]);

    // The next job runs straight away.
    setOn(false);
    const off = watch(nudge.cancelDailyNudges());
    await flush();
    expect(off.done).toBe(true);

    // The settings screen's read-only check gives up too.
    let seen: string | null = null;
    void nudge.getNudgePermission().then((v) => (seen = v));
    await wait(nudge.PHONE_WAIT_MS);
    expect(seen).toBe("unavailable");

    expect(phone().prompts).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("a schedule that never answers", async () => {
    setOn(true);
    phone().behave = (kind, id) =>
      kind === "schedule" && id === nudge.NUDGE_IDS[0] ? "hang" : "ok";

    const run = watch(nudge.rescheduleDailyNudges("Pip", false));
    await flush();
    expect(run.done).toBe(false);
    await wait(nudge.PHONE_WAIT_MS);
    expect(run.done).toBe(true);
    // It stopped at the call that didn't answer; nothing after it was sent.
    expect(callsOf("schedule").map((c) => c.id)).toEqual([nudge.NUDGE_IDS[0]]);

    setOn(false);
    const off = watch(nudge.cancelDailyNudges());
    await flush();
    expect(off.done).toBe(true);
    expect(ours()).toEqual([]);
    expect(phone().scheduled.has(OTHER)).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("a cancel that never answers", async () => {
    setOn(true);
    await nudge.rescheduleDailyNudges("Pip", false);
    expect(ours()).toEqual(nudge.NUDGE_IDS);

    // From now on the phone never answers a cancel of the second reminder.
    phone().behave = (kind, id) =>
      kind === "cancel" && id === nudge.NUDGE_IDS[1] ? "hang" : "ok";
    setOn(false);
    const off = watch(nudge.cancelDailyNudges());
    await flush();
    expect(off.done).toBe(false);
    await wait(nudge.PHONE_WAIT_MS);
    expect(off.done).toBe(true);
    // The other two were still cancelled; the unanswered one is unknown.
    expect(ours()).toEqual([nudge.NUDGE_IDS[1]]);
    expect(nudge.remindersNeedRepair()).toBe(true);

    // Switching back on isn't stuck behind it.
    phone().behave = () => "ok";
    setOn(true);
    const on = watch(nudge.rescheduleDailyNudges("Pip", false));
    await flush();
    expect(on.done).toBe(true);
    expect(ours()).toEqual(nudge.NUDGE_IDS);
    expect(nudge.remindersNeedRepair()).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe("a call that lands after we stopped waiting is put right", () => {
  it("a schedule landing after the player switched off is taken back", async () => {
    setOn(true);
    let first = true;
    phone().behave = (kind, id) => {
      if (kind === "schedule" && id === nudge.NUDGE_IDS[0] && first) {
        first = false;
        return "hang";
      }
      return "ok";
    };
    void nudge.rescheduleDailyNudges("Pip", false);
    await wait(nudge.PHONE_WAIT_MS); // gave up on the first reminder

    setOn(false);
    await nudge.cancelDailyNudges();
    expect(ours()).toEqual([]);

    // Now the phone finally does the old schedule.
    const cancelsBefore = callsOf("cancel").length;
    phone().held[0].answer(true);
    await flush();

    expect(ours()).toEqual([]); // taken back by the repair job
    expect(callsOf("cancel").length).toBe(cancelsBefore + 3);
    expect(callsOf("schedule")).toHaveLength(1); // the repair added nothing
    expect(nudge.remindersNeedRepair()).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("a cancel landing after the player switched back on is put back", async () => {
    setOn(true);
    await nudge.rescheduleDailyNudges("Pip", false);

    let first = true;
    phone().behave = (kind, id) => {
      if (kind === "cancel" && id === nudge.NUDGE_IDS[0] && first) {
        first = false;
        return "hang";
      }
      return "ok";
    };
    setOn(false);
    void nudge.cancelDailyNudges();
    await wait(nudge.PHONE_WAIT_MS);
    expect(ours()).toEqual([nudge.NUDGE_IDS[0]]);

    setOn(true);
    await nudge.rescheduleDailyNudges("Pip", false);
    expect(ours()).toEqual(nudge.NUDGE_IDS);

    // The old cancel finally lands and removes a reminder the player wants.
    phone().held[0].answer(true);
    await flush();

    expect(ours()).toEqual(nudge.NUDGE_IDS); // re-added by the repair job
    expect(phone().scheduled.has(OTHER)).toBe(true);
    expect(nudge.remindersNeedRepair()).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("a late failure is absorbed: no unhandled rejection, and still repaired", async () => {
    setOn(true);
    let first = true;
    phone().behave = (kind) => {
      if (kind === "schedule" && first) {
        first = false;
        return "hang";
      }
      return "ok";
    };
    void nudge.rescheduleDailyNudges("Pip", false);
    await wait(nudge.PHONE_WAIT_MS);
    expect(ours()).toEqual([]);

    phone().held[0].answer(false); // the phone reports failure, late
    await flush();

    expect(unhandled).toEqual([]);
    expect(ours()).toEqual(nudge.NUDGE_IDS); // the repair re-planned
    expect(jest.getTimerCount()).toBe(0);
  });

  it("a late permission answer changes nothing on the phone and starts no repair", async () => {
    setOn(true);
    phone().behave = (kind) => (kind === "permission" ? "hang" : "ok");
    void nudge.rescheduleDailyNudges("Pip", false);
    await wait(nudge.PHONE_WAIT_MS);
    const callsBefore = phone().calls.length;

    phone().held[0].answer(true);
    await flush();
    expect(phone().calls.length).toBe(callsBefore);
  });
});

describe("timers", () => {
  it("are cleared as soon as the phone answers", async () => {
    setOn(true);
    await nudge.rescheduleDailyNudges("Pip", false);
    await nudge.getNudgePermission();
    await nudge.requestNudgePermission();
    setOn(false);
    await nudge.cancelDailyNudges();
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe("repeated failures and rapid changes", () => {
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

  it("ends on the player's latest choice, with bounded phone traffic", async () => {
    let foregroundNeeded = 0;
    for (let seed = 1; seed <= 40; seed++) {
      holder.__mmToCtl = { data: new Map(), failPlayerRead: false };
      freshPhone();
      await load();
      const rnd = seeded(seed);
      phone().behave = () => {
        const x = rnd();
        return x < 0.3 ? "hang" : x < 0.4 ? "fail" : "ok";
      };

      let latest = false;
      for (let step = 0; step < 8; step++) {
        const pick = rnd();
        if (pick < 0.4) {
          latest = true;
          setOn(true);
          void nudge.rescheduleDailyNudges("Pip", false);
        } else if (pick < 0.8) {
          latest = false;
          setOn(false);
          void nudge.cancelDailyNudges();
        } else {
          void nudge.rescheduleDailyNudges("Pip", true);
        }
        // Sometimes time passes; sometimes a held call answers, late.
        if (rnd() < 0.5) await wait(nudge.PHONE_WAIT_MS);
        if (phone().held.length && rnd() < 0.5) {
          const i = Math.floor(rnd() * phone().held.length);
          const [h] = phone().held.splice(i, 1);
          h.answer(rnd() < 0.7);
        }
        await flush();
      }

      // The phone recovers; every held call answers, in a scrambled order.
      phone().behave = () => "ok";
      for (let round = 0; round < 50; round++) {
        await wait(nudge.PHONE_WAIT_MS);
        while (phone().held.length) {
          const i = Math.floor(rnd() * phone().held.length);
          const [h] = phone().held.splice(i, 1);
          h.answer(rnd() < 0.7);
          await flush();
        }
        if (jest.getTimerCount() === 0) break;
      }
      // Coming back to the app finishes anything the bounded repairs left.
      if (nudge.repairRemindersIfNeeded()) foregroundNeeded += 1;
      await wait(nudge.PHONE_WAIT_MS);

      const label = `seed ${seed}`;
      expect({ label, ours: ours() }).toEqual({
        label,
        ours: latest ? [...nudge.NUDGE_IDS] : [],
      });
      expect(phone().scheduled.has(OTHER)).toBe(true);
      expect(phone().held).toEqual([]);
      expect(jest.getTimerCount()).toBe(0);
      expect(phone().calls.length).toBeLessThan(200); // no runaway retries
      expect(phone().prompts).toBe(0);
    }
    expect(unhandled).toEqual([]);
    // Most chaos is repaired by the late-answer repairs alone.
    expect(foregroundNeeded).toBeLessThan(40);
  });

  it("a phone that answers everything late can't start endless repairs", async () => {
    setOn(true);
    phone().behave = () => "hang";
    void nudge.rescheduleDailyNudges("Pip", false);

    const traffic: number[] = [];
    for (let round = 0; round < 40; round++) {
      await wait(nudge.PHONE_WAIT_MS); // we give up on the current call
      for (const h of phone().held.splice(0)) h.answer(true); // it lands late
      await flush();
      traffic.push(phone().calls.length);
    }
    // Traffic stops growing: the late-answer repairs are capped.
    expect(traffic[39]).toBe(traffic[20]);
    expect(traffic[39]).toBeLessThan(30);
    expect(nudge.remindersNeedRepair()).toBe(true);
    expect(jest.getTimerCount()).toBe(0);

    // Once the phone behaves, the next foreground repairs it.
    phone().behave = () => "ok";
    expect(nudge.repairRemindersIfNeeded()).toBe(true);
    await flush();
    expect(ours()).toEqual(nudge.NUDGE_IDS);
    expect(nudge.remindersNeedRepair()).toBe(false);
  });
});

describe("coming back to the app (C-02)", () => {
  async function foregroundListener() {
    // react-native's Jest setup provides AppState.addEventListener as one
    // shared mock, so only count the calls made here.
    const spy = jest.spyOn(AppState, "addEventListener");
    const already = spy.mock.calls.length;
    await nudge.initNotifications();
    await nudge.initNotifications(); // a second call adds no second listener
    const calls = spy.mock.calls
      .slice(already)
      .filter(([event]) => event === "change");
    expect(calls).toHaveLength(1);
    const listener = calls[0][1] as (s: AppStateStatus) => void;
    return () => {
      listener("background");
      listener("active");
    };
  }

  it("repairs what a refused cancel left behind", async () => {
    const comeBack = await foregroundListener();
    setOn(true);
    await nudge.rescheduleDailyNudges("Pip", false);

    let refused = true;
    phone().behave = (kind, id) =>
      kind === "cancel" && id === nudge.NUDGE_IDS[2] && refused ? "fail" : "ok";
    setOn(false);
    await nudge.cancelDailyNudges();
    expect(ours()).toEqual([nudge.NUDGE_IDS[2]]);
    expect(nudge.remindersNeedRepair()).toBe(true);

    refused = false; // the phone cooperates again
    comeBack();
    await flush();
    expect(ours()).toEqual([]);
    expect(nudge.remindersNeedRepair()).toBe(false);
    expect(phone().prompts).toBe(0);
  });

  it("does nothing at all when nothing needs repair", async () => {
    const comeBack = await foregroundListener();
    setOn(true);
    await nudge.rescheduleDailyNudges("Pip", false);
    const before = phone().calls.length;

    comeBack();
    await flush();
    expect(phone().calls.length).toBe(before);
    expect(phone().prompts).toBe(0);
  });

  it("does nothing while the player's save hasn't been read", async () => {
    holder.__mmToCtl!.failPlayerRead = true;
    await load();
    expect(health.canWriteSave("mm-player")).toBe(false);
    const comeBack = await foregroundListener();

    // A job this session hit a refused cancel, so a repair is owed...
    phone().behave = (kind) => (kind === "cancel" ? "fail" : "ok");
    await nudge.cancelDailyNudges();
    expect(nudge.remindersNeedRepair()).toBe(true);
    const before = phone().calls.length;

    // ...but with the save unread, coming back touches nothing.
    comeBack();
    await flush();
    expect(phone().calls.length).toBe(before);
  });
});
