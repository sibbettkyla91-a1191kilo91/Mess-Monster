/**
 * C1 — a reward's intent is dropped only after its effects are really saved.
 *
 * Governing invariant: every durably earned reward stays recoverable until
 * all of its intended effects are durably recorded, and each effect is
 * applied exactly once.
 *
 * Storage model: an in-memory AsyncStorage with
 *   - `fail`      — every write of a key rejects (full phone, disk error);
 *   - `failNext`  — only the next N writes of a key reject;
 *   - `hold`      — writes wait until the test lands or rejects them, in any
 *                   order (late and out-of-order answers);
 *   - `log`       — every attempted write, in issue order.
 * A "launch" rebuilds every store from what reached the disk
 * (jest.resetModules) and runs exactly the recovery passes app/_layout.tsx
 * runs on a cold start.
 *
 *   - `applyOnIssue`  — with `hold`, data reaches disk at issue and only the
 *                   answer is held (late answer, no physical overwrite);
 * DUR-1..DUR-9 are the review package's C1 matrix (14-…/V2 addendum §8);
 * the V2-01, V2-02 and V2-04 blocks are the reviewer's additional findings;
 * R1–R7 and P1–P5 cover C1-R01 (an older write applied after a newer one)
 * and the cost and bounds of the fresh-snapshot fix (package 16).
 */
type Held = {
  /** Settled by the test (landed, rejected or answered). */
  done?: boolean;
  /** Already reached disk at issue (applyOnIssue). */
  applied?: boolean;
  key: string;
  value: string;
  resolve: () => void;
  reject: (e: Error) => void;
};
type Disk = {
  data: Map<string, string>;
  log: [string, string][];
  fail: Set<string>;
  failNext: Map<string, number>;
  hold: boolean;
  /** With hold: data reaches disk at issue; only the answer is held. */
  applyOnIssue: boolean;
  held: Held[];
  /** Reads of these keys wait until `open` is called (slow hydration). */
  readGate: { keys: Set<string>; wait: Promise<void>; open: () => void } | null;
};
const mockDisk: Disk = {
  data: new Map(),
  log: [],
  fail: new Set(),
  failNext: new Map(),
  hold: false,
  applyOnIssue: false,
  held: [],
  readGate: null,
};

jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: jest.fn(async (k: string) => {
    const gate = mockDisk.readGate;
    if (gate?.keys.has(k)) await gate.wait;
    return mockDisk.data.get(k) ?? null;
  }),
  setItem: jest.fn((k: string, v: string) => {
    mockDisk.log.push([k, v]);
    if (mockDisk.hold) {
      const applied = mockDisk.applyOnIssue;
      if (applied) mockDisk.data.set(k, v);
      return new Promise<void>((resolve, reject) => {
        mockDisk.held.push({ key: k, value: v, resolve, reject, applied });
      });
    }
    const n = mockDisk.failNext.get(k) ?? 0;
    if (n > 0) {
      mockDisk.failNext.set(k, n - 1);
      return Promise.reject(new Error(`simulated one-off failure: ${k}`));
    }
    if (mockDisk.fail.has(k)) {
      return Promise.reject(new Error(`simulated write failure: ${k}`));
    }
    mockDisk.data.set(k, v);
    return Promise.resolve();
  }),
  removeItem: jest.fn(async (k: string) => {
    mockDisk.data.delete(k);
  }),
}));

jest.mock("@/utils/daily-nudge", () => ({
  rescheduleDailyNudges: jest.fn().mockResolvedValue(undefined),
  initNotifications: jest.fn().mockResolvedValue(undefined),
}));

// Failed writes are reported; keep the run quiet.
jest.mock("@/utils/crash-reporting", () => ({
  reportError: jest.fn(),
}));

/* eslint-disable @typescript-eslint/no-require-imports */
function coldStart() {
  jest.resetModules();
  return {
    tasks: require("@/store/use-tasks-store").useTasksStore,
    player: require("@/store/use-player-store").usePlayerStore,
    pet: require("@/store/use-pet-store").usePetStore,
    store: require("@/store/use-store-store").useStoreStore,
    grants: require("@/store/recover-unsettled-grants"),
    purchases: require("@/store/recover-unsettled-purchases"),
    feeds: require("@/store/recover-unsettled-feeds"),
    milestones: require("@/store/progression-milestones"),
    progression: require("@/store/progression"),
    items: require("@/store/store-items"),
    health: require("@/store/persist-health"),
    ledger: require("@/store/save-ledger"),
    durable: require("@/store/durable-intent"),
  };
}
/* eslint-enable @typescript-eslint/no-require-imports */
type App = ReturnType<typeof coldStart>;

async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function launch(): Promise<App> {
  const app = coldStart();
  await settle();
  for (const s of [app.tasks, app.player, app.pet, app.store]) {
    if (!s.persist.hasHydrated()) throw new Error("store did not hydrate");
  }
  // Exactly what _layout.tsx subscribes on a cold start.
  app.grants.recoverUnsettledGrants();
  app.purchases.recoverUnsettledPurchases();
  app.feeds.recoverUnsettledFeeds();
  app.milestones.recoverUnsettledMilestones();
  await settle();
  return app;
}

/** What _layout.tsx does on return to the foreground (for C1). */
function foreground(app: App) {
  app.grants.recoverUnsettledGrants();
  app.milestones.recoverUnsettledMilestones();
}

function snap(app: App) {
  const p = app.player.getState();
  const pet = app.pet.getState().byMonster.nilly;
  const bag = app.store.getState().byMonster.nilly.owned;
  return {
    totalPoints: p.totalPoints as number,
    spentPoints: p.spentPoints as number,
    activeDaysCount: p.activeDaysCount as number,
    petXp: pet.totalPointsEarned as number,
    kitchen: (pet.categoryCompletions?.kitchen ?? 0) as number,
    health: pet.health as number,
    happiness: pet.happiness as number,
    claimedMilestones: [...pet.claimedMilestones] as number[],
    bag: Object.fromEntries(
      Object.entries(bag).map(([k, v]) => [
        k,
        (v as { quantity: number }).quantity,
      ]),
    ) as Record<string, number>,
    intents: app.tasks.getState().unsettledGrants.length as number,
    milestoneIntents: (app.pet.getState().unsettledMilestones ?? [])
      .length as number,
    history: app.tasks.getState().tasks.length as number,
  };
}
type Snap = ReturnType<typeof snap>;

function diskState(key: string): Record<string, any> {
  const raw = mockDisk.data.get(key);
  return raw ? JSON.parse(raw).state : {};
}

function writesTo(key: string): number {
  return mockDisk.log.filter(([k]) => k === key).length;
}

function resetDisk() {
  mockDisk.data.clear();
  mockDisk.log.length = 0;
  mockDisk.fail.clear();
  mockDisk.failNext.clear();
  mockDisk.hold = false;
  mockDisk.applyOnIssue = false;
  mockDisk.held.length = 0;
  mockDisk.readGate = null;
}

/** Fresh install with every store written once, and a sub-max pet. */
async function freshInstall(): Promise<App> {
  resetDisk();
  const app = await launch();
  app.player.setState({ totalPoints: 500, selectedMonster: "nilly" });
  const pet = app.pet.getState();
  app.pet.setState({
    byMonster: {
      ...pet.byMonster,
      nilly: { ...pet.byMonster.nilly, health: 50, happiness: 50 },
    },
  });
  app.tasks.setState({});
  app.store.setState({});
  await settle();
  return app;
}

const REWARD = { basePoints: 20, pointsMultiplier: 1, finalPoints: 20 };
const TASK = "wash-dishes"; // kitchen
const TASK2 = "wipe-counters";

async function earn(app: App, taskId = TASK, rewardInfo: object = REWARD) {
  app.tasks.getState().setTaskProgress(taskId, {
    state: "reward_ready",
    hasPhoto: false,
    rewardInfo,
  });
  await settle(); // the earn itself reached the disk
}

/** What settleAndDescribe does on a claim from today's list. */
function claimToday(app: App, taskId = TASK): boolean {
  const got = app.tasks.getState().claimTaskReward(taskId);
  app.grants.recoverUnsettledGrants();
  return got != null;
}

function claimPending(app: App): boolean {
  const pending = app.tasks.getState().pendingRewards[0];
  if (!pending) return false;
  const got = app.tasks.getState().claimPendingReward(pending.id);
  app.grants.recoverUnsettledGrants();
  return got != null;
}

/** Whatever the UI still offers for TASK: ready today, or carried. */
function claimIfOffered(app: App): boolean {
  const p = app.tasks.getState().taskProgress[TASK];
  if (p?.state === "reward_ready") return claimToday(app);
  return claimPending(app);
}

async function carryToPending(app: App) {
  app.tasks.setState({ dailyRollDate: "2000-01-01" });
  app.tasks.getState().refreshDailyRoll();
  await settle();
  expect(app.tasks.getState().pendingRewards).toHaveLength(1);
}

function foodGift(app: App): string {
  return app.items.STORE_ITEMS.find(
    (i: { monster: string }) =>
      i.monster === "nilly" && app.items.getItemType(i) === "food",
  ).id;
}

function expectGrantOnce(before: Snap, after: Snap, gift?: string) {
  expect(after.totalPoints).toBe(before.totalPoints + 20);
  expect(after.petXp).toBe(before.petXp + 20);
  expect(after.kitchen).toBe(before.kitchen + 1);
  expect(after.history).toBe(before.history + 1);
  expect(after.intents).toBe(0);
  if (gift) expect(after.bag[gift] ?? 0).toBe((before.bag[gift] ?? 0) + 1);
}

async function atPointsMilestone(app: App) {
  const ms = app.progression.MILESTONES.find(
    (m: { points?: number }) => m.points,
  );
  const pet = app.pet.getState();
  app.pet.setState({
    byMonster: {
      ...pet.byMonster,
      nilly: {
        ...pet.byMonster.nilly,
        totalPointsEarned: app.progression.xpForLevel(ms.level),
        claimedMilestones: app.progression.MILESTONES.filter(
          (m: { level: number }) => m.level < ms.level,
        ).map((m: { level: number }) => m.level),
      },
    },
  });
  await settle();
  return ms as { level: number; points: number };
}

function expectNothingWaiting(app: App) {
  expect(app.durable.awaitingDurabilityCount()).toBe(0);
  expect(app.ledger.openWaitCount()).toBe(0);
}

// ─── DUR-1..4: the R-02 gaps, now closed ────────────────────────────────────

describe("DUR-1..4: an effect save fails while the intent's own save lands", () => {
  it("DUR-1 (G1): player writes fail → points and the active day still arrive, once", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.fail.add("mm-player");
    claimToday(app);
    await settle();
    // The intent is kept, in memory and on disk, while player cannot save.
    expect(snap(app).intents).toBe(1);
    expect(diskState("mm-tasks").unsettledGrants).toHaveLength(1);
    mockDisk.fail.clear(); // the phone recovers
    const after1 = snap(await launch());
    const after2 = snap(await launch());
    expectGrantOnce(before, after1);
    expect(after1.activeDaysCount).toBe(before.activeDaysCount + 1);
    expect(after2).toEqual(after1);
  });

  it("DUR-2 (G2): pet writes fail → XP, kitchen count and care still arrive, once", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.fail.add("mm-pet");
    claimToday(app);
    await settle();
    expect(diskState("mm-tasks").unsettledGrants).toHaveLength(1);
    mockDisk.fail.clear();
    const after = snap(await launch());
    expectGrantOnce(before, after);
    expect(after.health).toBeGreaterThan(before.health);
    expect(snap(await launch())).toEqual(after);
  });

  it("DUR-3 (G3): shop writes fail → the claim-time gift still arrives, once", async () => {
    const app = await freshInstall();
    const gift = foodGift(app);
    await earn(app, TASK, { ...REWARD, freeItemId: gift });
    const before = snap(app);
    mockDisk.fail.add("mm-store-owned");
    claimToday(app);
    await settle();
    expect(diskState("mm-tasks").unsettledGrants).toHaveLength(1);
    mockDisk.fail.clear();
    const after = snap(await launch());
    expectGrantOnce(before, after, gift);
    expect(snap(await launch())).toEqual(after);
  });

  it("DUR-4 (M1): milestone payout's player writes fail → the payout still arrives, once", async () => {
    const app = await freshInstall();
    const ms = await atPointsMilestone(app);
    const before = snap(app);
    mockDisk.fail.add("mm-player");
    app.milestones.settleMilestonesFor("nilly");
    await settle();
    expect(diskState("mm-pet").unsettledMilestones).toHaveLength(1);
    mockDisk.fail.clear();
    const after = snap(await launch());
    expect(after.totalPoints).toBe(before.totalPoints + ms.points);
    expect(after.claimedMilestones).toContain(ms.level);
    expect(after.milestoneIntents).toBe(0);
    expect(snap(await launch())).toEqual(after);
  });
});

// ─── DUR-5: interruption at every prefix ────────────────────────────────────

describe("DUR-5 (G4): process interruption at any point never loses or doubles", () => {
  it("every prefix of the claim's writes", async () => {
    const app = await freshInstall();
    await earn(app);
    const base = new Map(mockDisk.data);
    const before = snap(app);
    mockDisk.log.length = 0;
    claimToday(app);
    await settle();
    const writes = [...mockDisk.log];
    // The intent-clear is now issued only after the effect saves answered,
    // so it is the last tasks write in the log.
    expect(writes.length).toBeGreaterThanOrEqual(7);
    for (let k = 0; k <= writes.length; k++) {
      mockDisk.data = new Map(base);
      for (const [key, value] of writes.slice(0, k)) {
        mockDisk.data.set(key, value);
      }
      const a = await launch();
      const s = snap(a);
      const claimable =
        a.tasks.getState().taskProgress[TASK]?.state === "reward_ready";
      if (claimable) {
        expect(s.totalPoints).toBe(before.totalPoints);
        expect(s.petXp).toBe(before.petXp);
      } else {
        expectGrantOnce(before, s);
      }
    }
  });
});

// ─── DUR-6: receipt-derived families keep their rules ───────────────────────

describe("DUR-6: purchases and feeds are unchanged", () => {
  async function buyFood(app: App) {
    const food = app.items.STORE_ITEMS.find(
      (i: { monster: string; unlock?: unknown }) =>
        i.monster === "nilly" &&
        !i.unlock &&
        app.items.getItemType(i) === "food",
    );
    expect(app.purchases.executePaidShopPurchase(food)).toBe(true);
    await settle();
    return food;
  }

  it("P1: player write fails → item kept, charge lost (player-favoring rule)", async () => {
    const app = await freshInstall();
    const before = snap(app);
    mockDisk.fail.add("mm-player");
    const food = await buyFood(app);
    mockDisk.fail.clear();
    const after = snap(await launch());
    expect(after.bag[food.id]).toBe((before.bag[food.id] ?? 0) + 1);
    expect(after.spentPoints).toBe(before.spentPoints);
  });

  it("P2: shop writes fail, charge lands → next launch grants exactly once", async () => {
    const app = await freshInstall();
    const before = snap(app);
    mockDisk.fail.add("mm-store-owned");
    const food = await buyFood(app);
    mockDisk.fail.clear();
    const after = snap(await launch());
    const again = snap(await launch());
    expect(after.spentPoints).toBe(before.spentPoints + food.price);
    expect(after.bag[food.id]).toBe((before.bag[food.id] ?? 0) + 1);
    expect(again.bag[food.id]).toBe(after.bag[food.id]);
  });

  it("F1/F2: either side of a feed failing is repaired exactly once", async () => {
    for (const failing of ["mm-pet", "mm-store-owned"]) {
      const app = await freshInstall();
      const food = await buyFood(app);
      const before = snap(app);
      mockDisk.fail.add(failing);
      expect(app.feeds.executeFeed(food.id, "nilly")).toBe(true);
      await settle();
      mockDisk.fail.clear();
      const after = snap(await launch());
      const again = snap(await launch());
      expect(after.health).toBe(Math.min(100, before.health + 8));
      expect(after.bag[food.id]).toBe(before.bag[food.id] - 1);
      expect(again).toEqual(after);
    }
  });
});

// ─── DUR-7..9 ───────────────────────────────────────────────────────────────

describe("DUR-7: a failed save that later succeeds clears the intent without a restart", () => {
  it("via any later write of that store (no retry needed)", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.fail.add("mm-player"); // every player write of the claim fails
    claimToday(app);
    await settle();
    expect(snap(app).intents).toBe(1);
    mockDisk.fail.clear();
    app.player.getState().toggleStatPanel(); // an unrelated player write
    await settle();
    expect(snap(app).intents).toBe(0);
    expect(diskState("mm-tasks").unsettledGrants).toHaveLength(0);
    expectNothingWaiting(app);
    expectGrantOnce(before, snap(await launch()));
  });

  it("via the retry on return to the foreground", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.fail.add("mm-player");
    claimToday(app);
    await settle();
    mockDisk.fail.clear();
    const playerWrites = writesTo("mm-player");
    foreground(app);
    await settle();
    expect(writesTo("mm-player")).toBe(playerWrites + 1); // one re-save
    expect(snap(app).intents).toBe(0);
    expectNothingWaiting(app);
    expectGrantOnce(before, snap(await launch()));
  });

  it("via the next claim", async () => {
    const app = await freshInstall();
    await earn(app);
    await earn(app, TASK2);
    const before = snap(app);
    mockDisk.fail.add("mm-player");
    claimToday(app);
    await settle();
    mockDisk.fail.clear();
    claimToday(app, TASK2);
    await settle();
    const s = snap(app);
    expect(s.intents).toBe(0);
    expect(s.totalPoints).toBe(before.totalPoints + 40);
    const after = snap(await launch());
    expect(after.totalPoints).toBe(before.totalPoints + 40);
    expect(after.history).toBe(before.history + 2);
  });
});

describe("DUR-8: a skipped write (save not read this session) is not an acknowledgement", () => {
  it("keeps the intent until a real write of that save succeeds", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    // The player save stops being writable (as after a failed re-read).
    const attempt = app.health.beginSaveRead("mm-player");
    app.health.settleSaveRead("mm-player", attempt, "failed");
    claimToday(app);
    await settle();
    expect(snap(app).intents).toBe(1);
    expect(diskState("mm-tasks").unsettledGrants).toHaveLength(1);
    foreground(app); // retries are skipped too: still waiting
    await settle();
    expect(snap(app).intents).toBe(1);
    // The save becomes writable again.
    const again = app.health.beginSaveRead("mm-player");
    app.health.settleSaveRead("mm-player", again, "ready");
    foreground(app);
    await settle();
    expect(snap(app).intents).toBe(0);
    expectGrantOnce(before, snap(await launch()));
  });
});

describe("DUR-9: a save that keeps failing across 3 launches", () => {
  it("never loses, never doubles on disk; the intent survives until it lands", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.fail.add("mm-player");
    claimToday(app);
    await settle();
    for (let i = 0; i < 3; i++) {
      const a = await launch();
      foreground(a);
      await settle();
      // Memory shows the reward (re-applied from the intent) …
      expect(snap(a).totalPoints).toBe(before.totalPoints + 20);
      expect(snap(a).intents).toBe(1);
      // … the disk never has it twice, and still has the intent.
      expect(diskState("mm-player").totalPoints).toBe(before.totalPoints);
      expect(diskState("mm-tasks").unsettledGrants).toHaveLength(1);
    }
    mockDisk.fail.clear();
    const after = snap(await launch());
    expectGrantOnce(before, after);
    expect(snap(await launch())).toEqual(after);
  });
});

// ─── V2-01: the reservation write itself fails ──────────────────────────────

describe("V2-01: the reservation write fails independently", () => {
  it("A: today's claim, reservation write fails once, later writes land", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.failNext.set("mm-tasks", 1);
    expect(claimToday(app)).toBe(true);
    await settle();
    const a1 = await launch();
    expect(claimIfOffered(a1)).toBe(false); // nothing left to claim
    await settle();
    expectGrantOnce(before, snap(await launch()));
  });

  it("B: every tasks write fails; effects land; repeated restarts and repeated claims", async () => {
    const app = await freshInstall();
    const gift = foodGift(app);
    await earn(app, TASK, { ...REWARD, freeItemId: gift });
    const before = snap(app);
    mockDisk.fail.add("mm-tasks");
    claimToday(app);
    await settle();
    for (let i = 0; i < 3; i++) {
      const a = await launch();
      // The reward is still offered (its claim never saved); claiming it
      // again must not pay twice.
      expect(claimIfOffered(a)).toBe(true);
      await settle();
      expect(snap(a).totalPoints).toBe(before.totalPoints + 20);
    }
    mockDisk.fail.clear();
    const a = await launch();
    claimIfOffered(a);
    await settle();
    const after = snap(await launch());
    expectGrantOnce(before, after, gift);
    expect(after.activeDaysCount).toBe(before.activeDaysCount + 1);
  });

  it("C: carried pending reward, reservation write fails once", async () => {
    const app = await freshInstall();
    await earn(app);
    await carryToPending(app);
    const before = snap(app);
    mockDisk.failNext.set("mm-tasks", 1);
    expect(claimPending(app)).toBe(true);
    await settle();
    const a1 = await launch();
    claimIfOffered(a1);
    await settle();
    expectGrantOnce(before, snap(await launch()));
  });

  it("D: carried pending reward, tasks fails persistently, then recovers", async () => {
    const app = await freshInstall();
    await earn(app);
    await carryToPending(app);
    const before = snap(app);
    mockDisk.fail.add("mm-tasks");
    claimPending(app);
    await settle();
    await launch();
    mockDisk.fail.clear();
    const a = await launch();
    expect(claimIfOffered(a)).toBe(true);
    await settle();
    expectGrantOnce(before, snap(await launch()));
  });

  it("E: reservation fails once AND player fails (the R-02 gap seen from the reservation side)", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.failNext.set("mm-tasks", 1);
    mockDisk.fail.add("mm-player");
    claimToday(app);
    await settle();
    // A later tasks write may land; it must still carry the intent.
    app.tasks.setState({});
    await settle();
    expect(diskState("mm-tasks").unsettledGrants).toHaveLength(1);
    mockDisk.fail.clear();
    const a = await launch();
    claimIfOffered(a);
    await settle();
    expectGrantOnce(before, snap(await launch()));
  });

  it("F: partial — tasks and pet fail, player lands; restart; claim again", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.fail.add("mm-tasks");
    mockDisk.fail.add("mm-pet");
    claimToday(app);
    await settle();
    mockDisk.fail.clear();
    const a = await launch();
    expect(claimIfOffered(a)).toBe(true);
    await settle();
    expectGrantOnce(before, snap(await launch()));
  });

  it("M-A: milestone reservation (pet) fails once, player lands", async () => {
    const app = await freshInstall();
    const ms = await atPointsMilestone(app);
    const before = snap(app);
    mockDisk.failNext.set("mm-pet", 1);
    app.milestones.settleMilestonesFor("nilly");
    await settle();
    const after = snap(await launch());
    expect(after.totalPoints).toBe(before.totalPoints + ms.points);
    expect(after.claimedMilestones).toContain(ms.level);
    expect(after.milestoneIntents).toBe(0);
    expect(snap(await launch())).toEqual(after);
  });

  it("M-B: pet fails over 3 launches, then recovers", async () => {
    const app = await freshInstall();
    const ms = await atPointsMilestone(app);
    const before = snap(app);
    mockDisk.fail.add("mm-pet");
    app.milestones.settleMilestonesFor("nilly");
    await settle();
    for (let i = 0; i < 3; i++) await launch();
    mockDisk.fail.clear();
    await launch();
    const after = snap(await launch());
    expect(after.totalPoints).toBe(before.totalPoints + ms.points);
    expect(after.claimedMilestones).toContain(ms.level);
    expect(after.milestoneIntents).toBe(0);
  });

  it("M-C: milestone reservation fails once AND player fails, then recovers", async () => {
    const app = await freshInstall();
    const ms = await atPointsMilestone(app);
    const before = snap(app);
    mockDisk.failNext.set("mm-pet", 1);
    mockDisk.fail.add("mm-player");
    app.milestones.settleMilestonesFor("nilly");
    await settle();
    mockDisk.fail.clear();
    await launch();
    const after = snap(await launch());
    expect(after.totalPoints).toBe(before.totalPoints + ms.points);
    expect(after.milestoneIntents).toBe(0);
  });
});

// ─── V2-02: the acknowledgement is for the snapshot holding the effect ──────

describe("V2-02: acknowledgement ordering", () => {
  it("does not clear on a write issued before the effect, even if it answers after", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.hold = true;
    app.player.setState({}); // an older player snapshot, without the reward
    const olderIdx = mockDisk.held.length - 1;
    claimToday(app);
    await settle();
    const firstBatchEnd = mockDisk.held.length;
    // Land everything except that older player write; every player write
    // the reward made is rejected.
    mockDisk.held.slice(0, firstBatchEnd).forEach((h, i) => {
      if (i === olderIdx) return;
      if (h.key === "mm-player") return h.reject(new Error("simulated"));
      mockDisk.data.set(h.key, h.value);
      h.resolve();
    });
    await settle();
    expect(snap(app).intents).toBe(1);
    // The older one answers late and lands: still not the reward's snapshot.
    mockDisk.data.set("mm-player", mockDisk.held[olderIdx].value);
    mockDisk.held[olderIdx].resolve();
    await settle();
    expect(snap(app).intents).toBe(1);
    mockDisk.hold = false;
    // Writes issued after the first batch (e.g. a fresh snapshot) are still
    // held: answer them (land them) rather than dropping them unanswered,
    // which would model a phone that never replies.
    for (const h of mockDisk.held.splice(firstBatchEnd)) {
      mockDisk.data.set(h.key, h.value);
      h.resolve();
    }
    mockDisk.held.length = 0;
    await settle();
    foreground(app); // re-save player
    await settle();
    expect(snap(app).intents).toBe(0);
    expectGrantOnce(before, snap(await launch()));
  });

  it("waits for an older write still in flight even when the newer one succeeded", async () => {
    const app = await freshInstall();
    await earn(app);
    mockDisk.hold = true;
    app.player.setState({}); // older, without the reward
    const olderIdx = mockDisk.held.length - 1;
    claimToday(app);
    await settle();
    mockDisk.held.forEach((h, i) => {
      if (i === olderIdx) return;
      mockDisk.data.set(h.key, h.value);
      h.resolve();
    });
    await settle();
    // The older snapshot could still land on top: no clear yet.
    expect(snap(app).intents).toBe(1);
    mockDisk.held[olderIdx].reject(new Error("simulated"));
    await settle();
    // Release the clear write that followed.
    mockDisk.hold = false;
    for (const h of mockDisk.held.splice(0)) {
      mockDisk.data.set(h.key, h.value);
      h.resolve();
    }
    await settle();
    expect(snap(app).intents).toBe(0);
  });

  it("several grants and a milestone unsettled at once each settle once", async () => {
    const app = await freshInstall();
    const target = app.progression.xpForLevel(
      app.progression.MILESTONES.find((m: { points?: number }) => m.points)
        .level,
    );
    const pet = app.pet.getState();
    app.pet.setState({
      byMonster: {
        ...pet.byMonster,
        nilly: {
          ...pet.byMonster.nilly,
          totalPointsEarned: target - 30,
          claimedMilestones: app.progression.MILESTONES.filter(
            (m: { level: number; points?: number }) =>
              app.progression.xpForLevel(m.level) <= target - 30,
          ).map((m: { level: number }) => m.level),
        },
      },
    });
    await earn(app);
    await earn(app, TASK2);
    const before = snap(app);
    mockDisk.fail.add("mm-player");
    claimToday(app);
    claimToday(app, TASK2); // crosses the milestone
    await settle();
    expect(snap(app).intents).toBe(2);
    expect(snap(app).milestoneIntents).toBe(1);
    // Repeated passes while failing: nothing applied twice in memory.
    const mem = snap(app).totalPoints;
    foreground(app);
    foreground(app);
    await settle();
    expect(snap(app).totalPoints).toBe(mem);
    mockDisk.fail.clear();
    foreground(app);
    await settle();
    expect(snap(app).intents).toBe(0);
    expect(snap(app).milestoneIntents).toBe(0);
    expectNothingWaiting(app);
    const after = snap(await launch());
    expect(after.totalPoints).toBe(mem);
    expect(after.totalPoints).toBeGreaterThan(before.totalPoints + 40);
    expect(after.history).toBe(before.history + 2);
  });

  it("spending points after the claim keeps the reward's receipt in later snapshots", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.failNext.set("mm-player", 1);
    claimToday(app);
    await settle();
    // A purchase writes a newer player snapshot: it acknowledges the reward.
    const food = app.items.STORE_ITEMS.find(
      (i: { monster: string; unlock?: unknown }) =>
        i.monster === "nilly" &&
        !i.unlock &&
        app.items.getItemType(i) === "food",
    );
    expect(app.purchases.executePaidShopPurchase(food)).toBe(true);
    await settle();
    expect(snap(app).intents).toBe(0);
    const after = snap(await launch());
    expect(after.totalPoints).toBe(before.totalPoints + 20);
    expect(after.spentPoints).toBe(before.spentPoints + food.price);
  });

  it("a re-read of an effect save cancels the wait; the intent re-applies from disk, once", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.fail.add("mm-player");
    claimToday(app);
    await settle();
    expect(snap(app).totalPoints).toBe(before.totalPoints + 20);
    // Player memory is replaced from disk (no reward there).
    await app.player.persist.rehydrate();
    await settle();
    expect(snap(app).totalPoints).toBe(before.totalPoints);
    expect(snap(app).intents).toBe(1);
    expect(app.durable.awaitingDurabilityCount()).toBe(0);
    mockDisk.fail.clear();
    foreground(app);
    await settle();
    expect(snap(app).intents).toBe(0);
    expectGrantOnce(before, snap(app));
    expectGrantOnce(before, snap(await launch()));
  });
});

// ─── V2-04: bounded retry, no loops, no timers ──────────────────────────────

describe("V2-04: retry scheduling", () => {
  it("issues no writes on its own while a save keeps failing (no loop, no timer)", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "queueMicrotask"] });
    try {
      const app = await freshInstall();
      await earn(app);
      mockDisk.fail.add("mm-player");
      claimToday(app);
      await settle();
      const writes = mockDisk.log.length;
      jest.advanceTimersByTime(60 * 60 * 1000);
      await settle();
      expect(mockDisk.log.length).toBe(writes);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("each retry pass re-saves a stuck store at most once, however many intents wait on it", async () => {
    const app = await freshInstall();
    await earn(app);
    await earn(app, TASK2);
    mockDisk.fail.add("mm-player");
    claimToday(app);
    claimToday(app, TASK2);
    await settle();
    for (let i = 0; i < 5; i++) {
      const w = writesTo("mm-player");
      foreground(app);
      await settle();
      expect(writesTo("mm-player") - w).toBeLessThanOrEqual(1);
    }
  });

  it("the claim path's own recovery pass retries a stuck save (no foreground needed)", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.fail.add("mm-pet");
    claimToday(app);
    await settle();
    mockDisk.fail.clear();
    const petWrites = writesTo("mm-pet");
    app.grants.recoverUnsettledGrants(); // what the next claim runs first
    await settle();
    expect(writesTo("mm-pet")).toBe(petWrites + 1);
    expect(snap(app).intents).toBe(0);
    expectGrantOnce(before, snap(await launch()));
  });

  it("the milestone recovery pass retries a stuck payout save on its own", async () => {
    const app = await freshInstall();
    const ms = await atPointsMilestone(app);
    const before = snap(app);
    mockDisk.fail.add("mm-player");
    app.milestones.settleMilestonesFor("nilly");
    await settle();
    mockDisk.fail.clear();
    app.milestones.recoverUnsettledMilestones();
    await settle();
    expect(snap(app).milestoneIntents).toBe(0);
    expect(snap(await launch()).totalPoints).toBe(
      before.totalPoints + ms.points,
    );
  });

  it("does not re-save while a write that could still succeed is in flight", async () => {
    const app = await freshInstall();
    await earn(app);
    mockDisk.hold = true;
    claimToday(app);
    await settle();
    const w = writesTo("mm-player");
    foreground(app);
    foreground(app);
    await settle();
    expect(writesTo("mm-player")).toBe(w);
    mockDisk.hold = false;
    for (const h of mockDisk.held.splice(0)) {
      mockDisk.data.set(h.key, h.value);
      h.resolve();
    }
    await settle();
    expect(snap(app).intents).toBe(0);
  });

  it("an intent waiting on its saves is not applied twice by repeated passes", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.fail.add("mm-pet");
    claimToday(app);
    for (let i = 0; i < 4; i++) app.grants.recoverUnsettledGrants();
    await settle();
    for (let i = 0; i < 4; i++) foreground(app);
    await settle();
    const s = snap(app);
    expect(s.totalPoints).toBe(before.totalPoints + 20);
    expect(s.petXp).toBe(before.petXp + 20);
    expect(s.history).toBe(before.history + 1);
    mockDisk.fail.clear();
    foreground(app);
    await settle();
    expectNothingWaiting(app);
    expectGrantOnce(before, snap(await launch()));
  });
});

// ─── C1-R01: physical order vs answer order (package 16) ────────────────────

/** The write physically reaches the disk now, and answers success. */
function land(i: number) {
  const h = mockDisk.held[i];
  if (h.done) throw new Error(`write ${i} already settled`);
  h.done = true;
  mockDisk.data.set(h.key, h.value);
  h.resolve();
}
function reject(i: number) {
  mockDisk.held[i].done = true;
  mockDisk.held[i].reject(new Error("simulated"));
}
/** Answer success only (the data already reached disk at issue). */
function ack(i: number) {
  mockDisk.held[i].done = true;
  mockDisk.held[i].resolve();
}
/**
 * Stop holding; land every write still held, in issue order, except the
 * indices in `except` (they stay held for the test to settle later).
 * Writes issued from now on land immediately.
 */
async function releaseAll(except: number[] = []) {
  mockDisk.hold = false;
  mockDisk.applyOnIssue = false;
  for (let i = 0; i < mockDisk.held.length; i++) {
    const h = mockDisk.held[i];
    if (h.done || except.includes(i)) continue;
    h.done = true;
    if (!h.applied) mockDisk.data.set(h.key, h.value);
    h.resolve();
  }
  await settle();
}
/** Indices of held writes issued at or after `from`, excluding `except`. */
function heldSince(from: number, except: number[] = []): number[] {
  const out: number[] = [];
  for (let i = from; i < mockDisk.held.length; i++) {
    if (!except.includes(i) && !mockDisk.held[i].done) out.push(i);
  }
  return out;
}

describe("C1-R01: an older write applied after a newer one", () => {
  it("R1: older player write succeeds LAST and overwrites the reward snapshot", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.hold = true;
    app.player.setState({}); // W_old: 500 points, no receipt
    const old = mockDisk.held.length - 1;
    claimToday(app);
    await settle();
    for (const i of heldSince(0, [old])) land(i); // newer snapshots land first
    await settle();
    expect(snap(app).intents).toBe(1); // the older write is still in flight
    land(old); // the stale snapshot lands last and reports success
    await settle();
    // The disk now holds the stale snapshot: the intent must stay, and one
    // fresh player snapshot is issued instead.
    expect(diskState("mm-player").totalPoints).toBe(before.totalPoints);
    expect(snap(app).intents).toBe(1);
    await releaseAll(); // the fresh snapshot (and then the clear) land
    expect(snap(app).intents).toBe(0);
    expectGrantOnce(before, snap(await launch()));
  });

  it("R2: older write REJECTS after the newer success", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.hold = true;
    app.player.setState({});
    const old = mockDisk.held.length - 1;
    claimToday(app);
    await settle();
    for (const i of heldSince(0, [old])) land(i);
    await settle();
    reject(old);
    await settle();
    await releaseAll();
    const after = snap(await launch());
    expectGrantOnce(before, after);
  });

  it("R3: older answer arrives late, but the disk applied it in order (no overwrite)", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.hold = true;
    mockDisk.applyOnIssue = true; // physical order = issue order
    app.player.setState({});
    const old = mockDisk.held.length - 1;
    claimToday(app);
    await settle();
    for (const i of heldSince(0, [old])) ack(i); // newer answers first
    await settle();
    ack(old); // older answer late
    await settle();
    await releaseAll();
    expect(snap(app).intents).toBe(0); // the intent still clears this session
    const after = snap(await launch());
    expectGrantOnce(before, after);
  });

  it("R4: several targets at once (two grants + milestone) with a stale player overwrite", async () => {
    const app = await freshInstall();
    const ms = app.progression.MILESTONES.find(
      (m: { points?: number }) => m.points,
    );
    const target = app.progression.xpForLevel(ms.level);
    const pet = app.pet.getState();
    app.pet.setState({
      byMonster: {
        ...pet.byMonster,
        nilly: {
          ...pet.byMonster.nilly,
          totalPointsEarned: target - 30,
          claimedMilestones: app.progression.MILESTONES.filter(
            (m: { level: number }) =>
              app.progression.xpForLevel(m.level) <= target - 30,
          ).map((m: { level: number }) => m.level),
        },
      },
    });
    await earn(app);
    await earn(app, TASK2);
    const before = snap(app);
    mockDisk.hold = true;
    app.player.setState({});
    const old = mockDisk.held.length - 1;
    claimToday(app);
    claimToday(app, TASK2);
    await settle();
    const expected = snap(app).totalPoints;
    for (const i of heldSince(0, [old])) land(i);
    await settle();
    land(old);
    await settle();
    await releaseAll();
    const after = snap(await launch());
    expect(expected).toBe(before.totalPoints + 40 + ms.points);
    expect(after.totalPoints).toBe(expected);
    expect(after.intents).toBe(0);
    expect(after.milestoneIntents).toBe(0);
  });

  it("R5: epoch change (player re-read) with outstanding writes, stale one lands last", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.hold = true;
    app.player.setState({});
    const old = mockDisk.held.length - 1;
    claimToday(app);
    await settle();
    const firstBatch = heldSince(0, [old]);
    await app.player.persist.rehydrate(); // memory replaced from disk (no reward)
    await settle();
    foreground(app); // re-applies from the intent in the new epoch
    await settle();
    const secondBatch = heldSince(firstBatch[firstBatch.length - 1] + 1);
    for (const i of secondBatch) land(i);
    for (const i of firstBatch) land(i);
    await settle();
    land(old);
    await settle();
    await releaseAll();
    const after = snap(await launch());
    expectGrantOnce(before, after);
  });

  it("R6: the intent-owning store (tasks) is re-read while effect acknowledgements are outstanding", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.hold = true;
    claimToday(app);
    await settle();
    await app.tasks.persist.rehydrate(); // tasks memory back to disk: reward ready, no intent
    await settle();
    await releaseAll();
    const a = await launch();
    claimIfOffered(a); // still offered: must not pay twice
    await settle();
    const after = snap(await launch());
    expectGrantOnce(before, after);
  });

  it("R7a: tasks out of order — the pre-claim tasks snapshot lands after the clear", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.hold = true;
    app.tasks.setState({}); // T_old: reward ready, no intent
    const old = mockDisk.held.length - 1;
    claimToday(app);
    await settle();
    for (const i of heldSince(0, [old])) land(i);
    await settle();
    await releaseAll([old]); // the clear lands …
    land(old); // … then the stale pre-claim tasks snapshot
    await settle();
    const a = await launch();
    claimIfOffered(a);
    await settle();
    const after = snap(await launch());
    expectGrantOnce(before, after);
  });

  it("R7b: tasks out of order — the reservation snapshot (with intent) lands after the clear", async () => {
    const app = await freshInstall();
    await earn(app);
    const before = snap(app);
    mockDisk.hold = true;
    claimToday(app);
    await settle();
    const reservation = mockDisk.held.findIndex((h) => h.key === "mm-tasks");
    for (const i of heldSince(0, [reservation])) land(i);
    await settle();
    await releaseAll([reservation]);
    land(reservation);
    await settle();
    const after = snap(await launch());
    expectGrantOnce(before, after);
  });
});

describe("C1-R01 fix: cost and bounds", () => {
  it("P1: writes per ordinary claim (all saves succeed)", async () => {
    const app = await freshInstall();
    await earn(app);
    const n0 = mockDisk.log.length;
    claimToday(app);
    await settle();
    const keys = mockDisk.log.slice(n0).map(([k]) => k);
    const count = (k: string) => keys.filter((x) => x === k).length;
    // 7 before the fix; +1 fresh player and +1 fresh pet snapshot, because
    // each store's last effect write overlapped an earlier successful one.
    expect(keys.length).toBe(9);
    expect(count("mm-player")).toBe(3);
    expect(count("mm-pet")).toBe(3);
    expect(count("mm-store-owned")).toBe(0);
    expect(count("mm-tasks")).toBe(3);
    expect(snap(app).intents).toBe(0);
  });

  it("P1b: writes per claim with a gift", async () => {
    const app = await freshInstall();
    await earn(app, TASK, { ...REWARD, freeItemId: foodGift(app) });
    const n0 = mockDisk.log.length;
    claimToday(app);
    await settle();
    const keys = mockDisk.log.slice(n0).map(([k]) => k);
    expect(keys.length).toBe(10); // 8 before the fix
    expect(keys.filter((k) => k === "mm-store-owned")).toHaveLength(1);
    expect(snap(app).intents).toBe(0);
  });

  it("P2: an automatic fresh write that keeps failing does not loop", async () => {
    const app = await freshInstall();
    await earn(app);
    mockDisk.hold = true;
    app.player.setState({}); // overlapping older write
    const old = mockDisk.held.length - 1;
    claimToday(app);
    await settle();
    for (const i of heldSince(0, [old])) land(i);
    await settle();
    land(old); // poisons the reward's player writes
    mockDisk.fail.add("mm-player"); // and from now on player cannot save
    await releaseAll();
    const w = writesTo("mm-player");
    for (let i = 0; i < 5; i++) await settle();
    expect(writesTo("mm-player")).toBe(w); // nothing on its own
    expect(snap(app).intents).toBe(1);
    for (let i = 0; i < 3; i++) {
      const before = writesTo("mm-player");
      foreground(app);
      await settle();
      expect(writesTo("mm-player") - before).toBeLessThanOrEqual(1);
    }
    mockDisk.fail.clear();
    foreground(app);
    await settle();
    expect(snap(app).intents).toBe(0);
    expect(snap(await launch()).totalPoints).toBe(520);
  });

  it("P3: ledger bookkeeping does not grow (100 rapid overlapping writes)", async () => {
    const app = await freshInstall();
    await earn(app);
    claimToday(app);
    for (let i = 0; i < 100; i++) app.player.setState({});
    await settle();
    expect(app.ledger.recordCount("mm-player")).toBe(0);
    expect(app.ledger.openWaitCount()).toBe(0);
    expect(snap(app).intents).toBe(0);
  });

  it("P4: skipped writes never trigger an automatic fresh write", async () => {
    const app = await freshInstall();
    await earn(app);
    const a = app.health.beginSaveRead("mm-player");
    app.health.settleSaveRead("mm-player", a, "failed");
    claimToday(app);
    await settle();
    const w = writesTo("mm-player");
    for (let i = 0; i < 3; i++) await settle();
    expect(writesTo("mm-player")).toBe(w);
    expect(snap(app).intents).toBe(1);
  });
  it("P5: a plain failure gets no automatic re-save (retries only from recovery passes)", async () => {
    const app = await freshInstall();
    await earn(app);
    mockDisk.fail.add("mm-player");
    const n0 = writesTo("mm-player");
    claimToday(app);
    await settle();
    const claimWrites = writesTo("mm-player") - n0;
    mockDisk.fail.clear();
    for (let i = 0; i < 3; i++) await settle();
    // The claim's own player writes (points + activity) and nothing more.
    expect(claimWrites).toBe(2);
    expect(snap(app).intents).toBe(1);
    foreground(app);
    await settle();
    expect(snap(app).intents).toBe(0);
  });
});

// ─── C2: transaction identity and legacy adoption ───────────────────────────

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function seqOf(id: string | undefined): number {
  const m = /^[gpf]~(\d+)~\d+$/.exec(id ?? "");
  if (!m) throw new Error(`not a new-format id: ${id}`);
  return Number(m[1]);
}

function earnIdOf(app: App, taskId = TASK): string | undefined {
  return app.tasks.getState().taskProgress[taskId]?.rewardInfo?.earnId;
}

function legacyPending(id: string, taskId = TASK) {
  return {
    id,
    taskId,
    label: "Wash dishes",
    category: "kitchen",
    pointValue: 20,
    earnedDate: id.split(":")[0],
    hasPhoto: false,
    rewardInfo: REWARD,
  };
}

/** A save written by a pre-C2 build: patch mm-tasks on disk, then relaunch. */
async function legacyLaunch(
  patch: (today: string) => Record<string, unknown>,
  disk: Record<string, (s: Record<string, any>) => object> = {},
): Promise<{ app: App; today: string; before: Snap }> {
  const first = await freshInstall();
  const today = first.tasks.getState().dailyRollDate as string;
  const before = snap(first);
  const tasks = { ...diskState("mm-tasks"), ...patch(today) };
  mockDisk.data.set("mm-tasks", JSON.stringify({ state: tasks, version: 3 }));
  for (const [key, edit] of Object.entries(disk)) {
    mockDisk.data.set(
      key,
      JSON.stringify({
        ...JSON.parse(mockDisk.data.get(key)!),
        state: edit(diskState(key)),
      }),
    );
  }
  return { app: await launch(), today, before };
}

function claimPendingId(app: App, id: string): boolean {
  const got = app.tasks.getState().claimPendingReward(id);
  app.grants.recoverUnsettledGrants();
  return got != null;
}

function pendingIds(app: App): string[] {
  return app.tasks.getState().pendingRewards.map((r: { id: string }) => r.id);
}

describe("C2 ID-1..9: transaction identity", () => {
  it("ID-1: seeds past every id in every store (intents, receipts, stubs, sources)", async () => {
    type Edit = (s: any) => object;
    const cases: [string, Edit, number][] = [
      [
        "mm-tasks",
        (s) => ({ ...s, appliedRewardGrants: { "g~40~1": { history: true } } }),
        40,
      ],
      [
        "mm-player",
        (s) => ({ ...s, appliedRewardGrants: { "g~41~1": { points: true } } }),
        41,
      ],
      [
        "mm-pet",
        (s) => ({ ...s, appliedFeeds: { "f~42~1": { retired: true } } }),
        42,
      ],
      [
        "mm-store-owned",
        (s) => ({ ...s, appliedPurchases: { "p~43~1": { retired: true } } }),
        43,
      ],
      [
        "mm-tasks",
        (s) => ({
          ...s,
          pendingRewards: [{ ...legacyPending("x"), id: "g~44~1" }],
        }),
        44,
      ],
    ];
    for (const [key, edit, seq] of cases) {
      const { app } = await legacyLaunch(() => ({}), { [key]: edit });
      await earn(app);
      expect([key, seqOf(earnIdOf(app))]).toEqual([key, seq + 1]);
    }
  });

  it("ID-2: ids are strictly increasing within a session, across kinds", async () => {
    const app = await freshInstall();
    await earn(app);
    await earn(app, TASK2);
    const food = app.items.STORE_ITEMS.find(
      (i: { monster: string; unlock?: unknown }) =>
        i.monster === "nilly" &&
        !i.unlock &&
        app.items.getItemType(i) === "food",
    );
    expect(app.purchases.executePaidShopPurchase(food)).toBe(true);
    const purchaseId = Object.keys(app.store.getState().appliedPurchases)[0];
    const seqs = [earnIdOf(app), earnIdOf(app, TASK2), purchaseId].map(seqOf);
    expect(seqs[1]).toBeGreaterThan(seqs[0]);
    expect(seqs[2]).toBeGreaterThan(seqs[1]);
  });

  it("ID-3: after a restart with partial-deletion leftovers, no new id equals a leftover", async () => {
    const { app } = await legacyLaunch(() => ({}), {
      "mm-player": (s) => ({
        ...s,
        appliedRewardGrants: { "g~70~1": { points: true } },
      }),
      "mm-pet": (s) => ({
        ...s,
        appliedRewardGrants: { "g~69~1": { care: true } },
      }),
    });
    await earn(app);
    expect(seqOf(earnIdOf(app))).toBe(71);
  });

  it("ID-4: a date rollback re-earns the same task: a distinct id, paid exactly once each", async () => {
    const app = await freshInstall();
    const before = snap(app);
    await earn(app);
    const first = earnIdOf(app);
    claimToday(app);
    await settle();
    // The clock goes back: the same roll offers the same task again.
    app.tasks
      .getState()
      .setTaskProgress(TASK, { state: "idle", hasPhoto: false });
    await earn(app);
    expect(earnIdOf(app)).not.toBe(first);
    claimToday(app);
    await settle();
    const after = snap(await launch());
    expect(after.totalPoints).toBe(before.totalPoints + 40);
    expect(after.history).toBe(before.history + 2);
  });

  it("ID-5 / AD-5: sources sharing a legacy id get distinct ids, each paid once", async () => {
    const { app, today, before } = await legacyLaunch((d) => ({
      pendingRewards: [
        legacyPending(`${d}:${TASK}`),
        legacyPending(`${d}:${TASK}`),
      ],
      taskProgress: {
        [TASK]: { state: "reward_ready", hasPhoto: false, rewardInfo: REWARD },
      },
    }));
    const x = `${today}:${TASK}`;
    expect(pendingIds(app)).toEqual([x, `ga~1~${x}`]);
    expect(earnIdOf(app)).toBe(`ga~2~${x}`);
    claimPendingId(app, x);
    claimPendingId(app, `ga~1~${x}`);
    claimToday(app);
    await settle();
    const after = snap(await launch());
    expect(after.totalPoints).toBe(before.totalPoints + 60);
    expect(after.history).toBe(before.history + 3);
    expect(after.intents).toBe(0);
  });

  it("ID-6: same-millisecond purchases and feeds after a clock rollback get distinct ids", async () => {
    const app = await freshInstall();
    const food = app.items.STORE_ITEMS.find(
      (i: { monster: string; unlock?: unknown }) =>
        i.monster === "nilly" &&
        !i.unlock &&
        app.items.getItemType(i) === "food",
    );
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000); // years in the past
    try {
      expect(app.purchases.executePaidShopPurchase(food)).toBe(true);
      expect(app.purchases.executePaidShopPurchase(food)).toBe(true);
      expect(app.feeds.executeFeed(food.id, "nilly")).toBe(true);
      expect(app.feeds.executeFeed(food.id, "nilly")).toBe(true);
    } finally {
      now.mockRestore();
    }
    await settle();
    const s = app.store.getState();
    expect(Object.keys(s.appliedPurchases)).toHaveLength(2);
    expect(Object.keys(app.pet.getState().appliedFeeds)).toHaveLength(2);
    const after = snap(await launch());
    expect(after.health).toBe(50 + 16);
    expect(after.bag[food.id] ?? 0).toBe(0);
  });

  it("ID-7 / AD-6: legacy adoption — history means a fresh id that pays; an orphan keeps its id and completes", async () => {
    // (a) The legacy id already has history: an earlier, different earn.
    {
      const { app, today, before } = await legacyLaunch((d) => ({
        pendingRewards: [legacyPending(`${d}:${TASK}`)],
        appliedRewardGrants: { [`${d}:${TASK}`]: { history: true } },
      }));
      const x = `${today}:${TASK}`;
      expect(pendingIds(app)).toEqual([`ga~1~${x}`]);
      claimPending(app);
      await settle();
      expect(snap(await launch()).totalPoints).toBe(before.totalPoints + 20);
    }
    // (b) No history, but an orphan points receipt from this same earn
    // (its claim landed on the player only). The first source keeps the id:
    // points are not paid twice; the second source pays in full.
    {
      const { app, today, before } = await legacyLaunch(
        (d) => ({
          pendingRewards: [
            legacyPending(`${d}:${TASK}`),
            legacyPending(`${d}:${TASK}`),
          ],
        }),
        {
          "mm-player": (s) => ({
            ...s,
            totalPoints: s.totalPoints + 20,
            appliedRewardGrants: {
              [`${localDay()}:${TASK}`]: { points: true },
            },
          }),
        },
      );
      const x = `${today}:${TASK}`;
      expect(pendingIds(app)).toEqual([x, `ga~1~${x}`]);
      claimPendingId(app, x);
      claimPendingId(app, `ga~1~${x}`);
      await settle();
      const after = snap(await launch());
      // 20 from the orphan already on disk + 20 for the second source.
      expect(after.totalPoints).toBe(before.totalPoints + 40);
      expect(after.history).toBe(before.history + 2);
    }
  });

  it("ID-8: the earn id survives rollover, claim, restart and recovery unchanged", async () => {
    const app = await freshInstall();
    await earn(app);
    const id = earnIdOf(app)!;
    await carryToPending(app);
    expect(pendingIds(app)).toEqual([id]);
    const again = await launch();
    expect(pendingIds(again)).toEqual([id]);
    mockDisk.fail.add("mm-player");
    claimPending(again);
    await settle();
    expect(again.tasks.getState().unsettledGrants[0].id).toBe(id);
    mockDisk.fail.clear();
    const after = await launch(); // recovery completes the intent
    expect(after.player.getState().appliedRewardGrants[id]).toBeDefined();
    expect(after.tasks.getState().appliedRewardGrants[id]?.history).toBe(true);
  });

  it("ID-9: the allocator refuses until all four saves are read", async () => {
    resetDisk();
    const app = coldStart();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ids = require("@/store/transaction-id");
    expect(ids.allocateTransactionId("g")).toBeNull();
    await settle();
    expect(seqOf(ids.allocateTransactionId("g"))).toBe(1);
    void app;
  });
});

function localDay(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("@/utils/local-day").localDayString();
}

describe("C2 AD-1..9: legacy adoption durability", () => {
  const collision = (d: string) => ({
    pendingRewards: [legacyPending(`${d}:${TASK}`)],
    appliedRewardGrants: { [`${d}:${TASK}`]: { history: true } },
  });

  it("AD-1: the adoption write fails, then a claim's write carries it: paid once", async () => {
    const first = await freshInstall();
    const before = snap(first);
    const d = first.tasks.getState().dailyRollDate;
    mockDisk.data.set(
      "mm-tasks",
      JSON.stringify({
        state: { ...diskState("mm-tasks"), ...collision(d) },
        version: 3,
      }),
    );
    mockDisk.fail.add("mm-tasks");
    const app = await launch(); // adoption is in memory only
    expect(diskState("mm-tasks").pendingRewards[0].id).toBe(`${d}:${TASK}`);
    mockDisk.fail.clear();
    claimPending(app);
    await settle();
    expect(diskState("mm-tasks").pendingRewards).toEqual([]);
    const after = snap(await launch());
    expect(after.totalPoints).toBe(before.totalPoints + 20);
    expect(after.intents).toBe(0);
  });

  it("AD-2: every tasks write fails while the claim's points land: the next launch re-derives the same id, no second payment", async () => {
    const first = await freshInstall();
    const before = snap(first);
    const d = first.tasks.getState().dailyRollDate;
    mockDisk.data.set(
      "mm-tasks",
      JSON.stringify({
        state: { ...diskState("mm-tasks"), ...collision(d) },
        version: 3,
      }),
    );
    mockDisk.fail.add("mm-tasks");
    const app = await launch();
    claimPending(app);
    await settle();
    const used = `ga~1~${d}:${TASK}`;
    expect(diskState("mm-player").appliedRewardGrants[used]?.points).toBe(true);
    mockDisk.fail.clear();
    // Tasks on disk is still the pre-C2 save: the reward is offered again.
    const next = await launch();
    expect(pendingIds(next)).toEqual([used]);
    claimPending(next);
    await settle();
    const after = snap(await launch());
    expect(after.totalPoints).toBe(before.totalPoints + 20);
    expect(after.history).toBe(before.history + 1);
    expect(after.intents).toBe(0);
  });

  it("AD-3: a restart right after adoption is a no-op", async () => {
    const { app } = await legacyLaunch(collision);
    await settle();
    const ids = pendingIds(app);
    const raw = mockDisk.data.get("mm-tasks");
    const again = await launch();
    expect(pendingIds(again)).toEqual(ids);
    expect(mockDisk.data.get("mm-tasks")).toBe(raw);
  });

  it("AD-4: a legacy intent and a source sharing its id: recovery and adoption in either order pay each once", async () => {
    const { app, before, today } = await legacyLaunch((d) => ({
      pendingRewards: [legacyPending(`${d}:${TASK}`)],
      unsettledGrants: [
        {
          ...legacyPending(`${d}:${TASK}`),
          claimedAt: Date.now(),
          countsTowardActivity: false,
        },
      ],
    }));
    expect(pendingIds(app)).toEqual([`ga~1~${today}:${TASK}`]);
    expect(snap(app).intents).toBe(0); // recovery completed the legacy intent
    const restarted = await launch(); // restart between migration and the claim
    claimPending(restarted);
    await settle();
    const after = snap(await launch());
    expect(after.totalPoints).toBe(before.totalPoints + 40);
    expect(after.history).toBe(before.history + 2);
  });

  it("AD-7: a failed adoption write leaves the disk wholly legacy (no partial migration)", async () => {
    const first = await freshInstall();
    const d = first.tasks.getState().dailyRollDate;
    const legacy = {
      ...diskState("mm-tasks"),
      ...collision(d),
      taskProgress: {
        [TASK2]: { state: "reward_ready", hasPhoto: false, rewardInfo: REWARD },
      },
    };
    mockDisk.data.set(
      "mm-tasks",
      JSON.stringify({ state: legacy, version: 3 }),
    );
    mockDisk.fail.add("mm-tasks");
    const app = await launch();
    expect(pendingIds(app)[0]).toMatch(/^ga~/);
    expect(earnIdOf(app, TASK2)).toBe(`${d}:${TASK2}`);
    expect(diskState("mm-tasks")).toEqual(legacy);
    mockDisk.fail.clear();
  });

  it("AD-8: a tasks reset with surviving receipts: new ids skip them, nothing is inherited", async () => {
    const first = await freshInstall();
    const before = snap(first);
    void first;
    mockDisk.data.set("mm-tasks", "{not json");
    const p = diskState("mm-player");
    mockDisk.data.set(
      "mm-player",
      JSON.stringify({
        ...JSON.parse(mockDisk.data.get("mm-player")!),
        state: {
          ...p,
          appliedRewardGrants: {
            "g~30~1": { points: true },
            "ga~1~2026-01-01:x": { points: true },
          },
        },
      }),
    );
    const app = await launch();
    await earn(app);
    expect(seqOf(earnIdOf(app))).toBe(31);
    claimToday(app);
    await settle();
    expect(snap(await launch()).totalPoints).toBe(before.totalPoints + 20);
  });

  it("AD-9: malformed seqs are ignored for seeding", async () => {
    {
      const { app } = await legacyLaunch(() => ({}), {
        "mm-player": (s) => ({
          ...s,
          appliedRewardGrants: {
            "g~abc~1": { points: true },
            "g~99999999999999999999~1": { points: true },
            "g~-5~1": { points: true },
            "g~7~1": { points: true },
          },
        }),
      });
      await earn(app);
      expect(seqOf(earnIdOf(app))).toBe(8);
    }
  });

  it("AD-9: on exhaustion new earns never take a legacy id; claims, purchases and feeds are refused; progress is kept", async () => {
    const first = await freshInstall();
    const food = first.items.STORE_ITEMS.find(
      (i: { monster: string; unlock?: unknown }) =>
        i.monster === "nilly" &&
        !i.unlock &&
        first.items.getItemType(i) === "food",
    );
    expect(first.purchases.executePaidShopPurchase(food)).toBe(true);
    await settle();
    const today = first.tasks.getState().dailyRollDate as string;
    const legacyX = `${today}:${TASK}`;
    // A surviving pre-C2 receipt under the id a legacy fallback would use,
    // and a seq at the very end of the range.
    const p = diskState("mm-player");
    mockDisk.data.set(
      "mm-player",
      JSON.stringify({
        ...JSON.parse(mockDisk.data.get("mm-player")!),
        state: {
          ...p,
          appliedRewardGrants: {
            [legacyX]: { points: true },
            [`g~${MAX_SAFE}~1`]: { points: true },
          },
        },
      }),
    );
    const app = await launch();
    const before = snap(app);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ids = require("@/store/transaction-id");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const crash = require("@/utils/crash-reporting");
    const reported = jest.spyOn(crash, "reportError");

    await earn(app);
    const info = app.tasks.getState().taskProgress[TASK].rewardInfo;
    const earnId = info.earnId;
    expect(earnId).toMatch(/^gp~/); // fixed at earn, never a legacy id
    expect(earnId).not.toBe(legacyX);
    expect(info.idPending).toBe(true);
    expect(ids.transactionIdsExhausted()).toBe(true);
    expect(reported).toHaveBeenCalledTimes(1);

    expect(claimToday(app)).toBe(false);
    expect(app.purchases.executePaidShopPurchase(food)).toBe(false);
    expect(app.feeds.executeFeed(food.id, "nilly")).toBe(false);
    await settle();
    expect(snap(app)).toEqual(before);
    expect(app.tasks.getState().taskProgress[TASK].state).toBe("reward_ready");
    expect(app.tasks.getState().appliedRewardGrants[legacyX]).toBeUndefined();

    // Kept across a restart and a rollover, still never under the legacy id.
    reported.mockRestore();
    const again = await launch();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const crashAgain = require("@/utils/crash-reporting");
    const reportedAgain = jest.spyOn(crashAgain, "reportError");
    expect(again.tasks.getState().taskProgress[TASK].rewardInfo.idPending).toBe(
      true,
    );
    await carryToPending(again);
    const [carried] = again.tasks.getState().pendingRewards;
    expect(carried.id).toBe(earnId); // same identity after rollover
    expect(carried.rewardInfo.idPending).toBe(true);
    expect(claimPending(again)).toBe(false); // still held, still kept
    expect(again.tasks.getState().pendingRewards).toHaveLength(1);
    expect(reportedAgain).toHaveBeenCalledTimes(1); // once per process
    reportedAgain.mockRestore();
    expect(snap(await launch())).toEqual(before);
  });

  it("an earn while a save is not read yet keeps the id fixed at earn when claimed", async () => {
    const app = await freshInstall();
    const before = snap(app);
    const read = jest
      .spyOn(app.health, "saveReadStatus")
      .mockImplementation((name: unknown) =>
        name === "mm-pet" ? "reading" : "ready",
      );
    await earn(app);
    const earnId = earnIdOf(app);
    expect(app.tasks.getState().taskProgress[TASK].rewardInfo.idPending).toBe(
      true,
    );
    expect(claimToday(app)).toBe(false); // still not read: refused, kept
    read.mockRestore();
    expect(claimToday(app)).toBe(true);
    await settle();
    const grantIds = Object.keys(app.tasks.getState().appliedRewardGrants);
    expect(grantIds).toEqual([earnId]);
    expect(snap(await launch()).totalPoints).toBe(before.totalPoints + 20);
  });

  it("a reward earned while ids were unavailable is carried and claimed under its earn-time id", async () => {
    const app = await freshInstall();
    const read = jest
      .spyOn(app.health, "saveReadStatus")
      .mockImplementation((name: unknown) =>
        name === "mm-pet" ? "reading" : "ready",
      );
    await earn(app);
    const earnId = earnIdOf(app);
    await carryToPending(app); // still unavailable: carried, id unchanged
    expect(pendingIds(app)).toEqual([earnId]);
    expect(claimPending(app)).toBe(false);
    read.mockRestore();
    expect(claimPending(app)).toBe(true);
    await settle();
    expect(Object.keys(app.tasks.getState().appliedRewardGrants)).toEqual([
      earnId,
    ]);
  });

  it("adoption runs before the day rollover moves legacy sources", async () => {
    const { app, before } = await legacyLaunch(() => ({
      dailyRollDate: "2000-01-01",
      pendingRewards: [legacyPending(`2000-01-01:${TASK}`)],
      taskProgress: {
        [TASK]: { state: "reward_ready", hasPhoto: false, rewardInfo: REWARD },
      },
      appliedRewardGrants: { [`2000-01-01:${TASK}`]: { history: true } },
    }));
    const x = `2000-01-01:${TASK}`;
    // Both were adopted under the roll date they were earned on, pending
    // first, before rollover carried today's entry into the queue.
    expect(pendingIds(app)).toEqual([`ga~1~${x}`, `ga~2~${x}`]);
    claimPending(app);
    claimPending(app);
    await settle();
    expect(snap(await launch()).totalPoints).toBe(before.totalPoints + 40);
  });
});

describe("C2: an idPending reward never gets two usable ids across a crash", () => {
  it("a failed claim, then a restart on another day with rollover before the other saves are read, pays once under the earn-time id", async () => {
    const before = await persistPendingEarn();
    const earnId = diskState("mm-tasks").taskProgress[TASK].rewardInfo.earnId;
    const app = await launch();
    mockDisk.fail.add("mm-tasks"); // the claim's tasks writes all fail
    expect(claimToday(app)).toBe(true);
    await settle();
    mockDisk.fail.clear();
    expect(diskState("mm-tasks").taskProgress[TASK].state).toBe("reward_ready");

    jest.useFakeTimers({ doNotFake: ["setImmediate", "queueMicrotask"] });
    try {
      jest.setSystemTime(Date.now() + 2 * 24 * 60 * 60 * 1000); // two days on
      let open = () => {};
      const wait = new Promise<void>((r) => (open = r));
      mockDisk.readGate = {
        keys: new Set(["mm-player", "mm-pet", "mm-store-owned"]),
        wait,
        open,
      };
      const next = coldStart();
      await settle();
      // Tasks hydrated and rolled over; the other saves are not read yet.
      expect(next.tasks.persist.hasHydrated()).toBe(true);
      expect(next.player.persist.hasHydrated()).toBe(false);
      expect(
        next.tasks.getState().pendingRewards.map((r: { id: string }) => r.id),
      ).toEqual([earnId]);
      expect(claimPending(next)).toBe(false); // held until all saves are read
      mockDisk.readGate.open();
      mockDisk.readGate = null;
      await settle();
      next.grants.recoverUnsettledGrants();
      next.purchases.recoverUnsettledPurchases();
      next.feeds.recoverUnsettledFeeds();
      next.milestones.recoverUnsettledMilestones();
      await settle();
      expect(pendingIds(next)).toEqual([earnId]);
      expect(claimPending(next)).toBe(true);
      await settle();
      const after = snap(await launch());
      expect(after.totalPoints).toBe(before.totalPoints + 20);
      expect(after.history).toBe(before.history + 1);
      expect(after.intents).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  async function persistPendingEarn(): Promise<Snap> {
    const app = await freshInstall();
    const before = snap(app);
    const read = jest
      .spyOn(app.health, "saveReadStatus")
      .mockImplementation((name: unknown) =>
        name === "mm-pet" ? "reading" : "ready",
      );
    await earn(app); // reaches disk as idPending
    read.mockRestore();
    expect(diskState("mm-tasks").taskProgress[TASK].rewardInfo.idPending).toBe(
      true,
    );
    return before;
  }

  it("claim-time id: every tasks write fails while the points land; restart and reclaim pays once", async () => {
    const before = await persistPendingEarn();
    const app = await launch(); // ids available again
    mockDisk.fail.add("mm-tasks");
    expect(claimToday(app)).toBe(true);
    await settle();
    mockDisk.fail.clear();
    const next = await launch();
    expect(next.tasks.getState().taskProgress[TASK].state).toBe("reward_ready");
    claimToday(next);
    await settle();
    const after = snap(await launch());
    expect(after.totalPoints).toBe(before.totalPoints + 20);
    expect(after.history).toBe(before.history + 1);
    expect(after.intents).toBe(0);
  });

  it("rollover-time id: every tasks write fails while the points land; restart, roll over and reclaim pays once", async () => {
    const before = await persistPendingEarn();
    const app = await launch();
    mockDisk.fail.add("mm-tasks");
    app.tasks.setState({ dailyRollDate: "2000-01-01" });
    app.tasks.getState().refreshDailyRoll();
    expect(claimPending(app)).toBe(true);
    await settle();
    mockDisk.fail.clear();
    const next = await launch();
    next.tasks.setState({ dailyRollDate: "2000-01-01" });
    next.tasks.getState().refreshDailyRoll();
    expect(claimPending(next)).toBe(true);
    await settle();
    const after = snap(await launch());
    expect(after.totalPoints).toBe(before.totalPoints + 20);
    expect(after.history).toBe(before.history + 1);
    expect(after.intents).toBe(0);
  });
});

// ─── C4: retention reader (stubs, anomaly guard, launch view, ages) ─────────

/* eslint-disable @typescript-eslint/no-require-imports */
const retention = () => require("@/store/receipt-retention");
const launchViews = () => require("@/store/launch-view");
const anomalyReports = (): unknown[][] =>
  require("@/utils/crash-reporting").reportError.mock.calls.filter(
    (c: unknown[]) => c[2] === "receipt-retention",
  );
/* eslint-enable @typescript-eslint/no-require-imports */

type Side = "orig" | "stub" | "gone";
const STUB = { retired: true };

function editDisk(key: string, edit: (s: Record<string, any>) => void) {
  const raw = JSON.parse(mockDisk.data.get(key)!);
  edit(raw.state);
  mockDisk.data.set(key, JSON.stringify(raw));
}

function setSide(key: string, map: string, id: string, side: Side) {
  editDisk(key, (s) => {
    if (side === "stub") s[map][id] = STUB;
    if (side === "gone") delete s[map][id];
  });
}

/** Every per-store state C5 can leave behind (L3: once any side is gone, no side is original). */
function c5States(n: number): Side[][] {
  let out: Side[][] = [[]];
  for (let i = 0; i < n; i++) {
    out = out.flatMap((c) =>
      (["orig", "stub", "gone"] as Side[]).map((s) => [...c, s]),
    );
  }
  return out.filter(
    (c) =>
      !(c.includes("gone") && c.includes("orig")) &&
      c.some((s) => s !== "orig"),
  );
}

function restoreDisk(saved: Map<string, string>) {
  mockDisk.data.clear();
  for (const [k, v] of saved) mockDisk.data.set(k, v);
}

async function firstFood(app: App) {
  const food = app.items.STORE_ITEMS.find(
    (i: { monster: string; unlock?: unknown }) =>
      i.monster === "nilly" && !i.unlock && app.items.getItemType(i) === "food",
  );
  expect(app.purchases.executePaidShopPurchase(food)).toBe(true);
  await settle();
  return food;
}

describe("C4 reader: every C5 save state selects no work", () => {
  it("feeds: store and pet receipts in every original/retired/deleted mix", async () => {
    const app = await freshInstall();
    const food = await firstFood(app);
    await firstFood(app);
    expect(app.feeds.executeFeed(food.id, "nilly")).toBe(true);
    await settle();
    const [id] = Object.keys(diskState("mm-store-owned").appliedFeeds);
    const saved = new Map(mockDisk.data);
    const baseline = snap(await launch());
    for (const [store, pet] of c5States(2)) {
      restoreDisk(saved);
      setSide("mm-store-owned", "appliedFeeds", id, store);
      setSide("mm-pet", "appliedFeeds", id, pet);
      const next = await launch();
      expect([store, pet, snap(next)]).toEqual([store, pet, baseline]);
      expect(next.store.getState().unsettledFeeds).toEqual([]);
      const expectSide = (side: Side, got: unknown) =>
        side === "stub"
          ? expect(got).toEqual(STUB)
          : side === "gone" && expect(got).toBeUndefined();
      expectSide(store, next.store.getState().appliedFeeds[id]);
      expectSide(pet, next.pet.getState().appliedFeeds[id]);
      expect(anomalyReports()).toEqual([]);
    }
  });

  it("purchases: player and store receipts in every original/retired/deleted mix", async () => {
    const app = await freshInstall();
    await firstFood(app);
    const [id] = Object.keys(diskState("mm-player").appliedPurchases);
    const saved = new Map(mockDisk.data);
    const baseline = snap(await launch());
    for (const [player, store] of c5States(2)) {
      restoreDisk(saved);
      setSide("mm-player", "appliedPurchases", id, player);
      setSide("mm-store-owned", "appliedPurchases", id, store);
      const next = await launch();
      expect([player, store, snap(next)]).toEqual([player, store, baseline]);
      expect(next.store.getState().unsettledPurchases).toEqual([]);
      expect(anomalyReports()).toEqual([]);
    }
  });

  it("grants: tasks, player and pet receipts in every original/retired/deleted mix", async () => {
    const app = await freshInstall();
    await earn(app);
    expect(claimToday(app)).toBe(true);
    await settle();
    const id = Object.keys(diskState("mm-tasks").appliedRewardGrants)[0];
    const saved = new Map(mockDisk.data);
    const baseline = snap(await launch());
    for (const [tasks, player, pet] of c5States(3)) {
      restoreDisk(saved);
      setSide("mm-tasks", "appliedRewardGrants", id, tasks);
      setSide("mm-player", "appliedRewardGrants", id, player);
      setSide("mm-pet", "appliedRewardGrants", id, pet);
      const next = await launch();
      foreground(next);
      await settle();
      expect([tasks, player, pet, snap(next)]).toEqual([
        tasks,
        player,
        pet,
        baseline,
      ]);
      expect(anomalyReports()).toEqual([]);
    }
  });
});

describe("C4 anomaly guard: an intent alongside a retired stub is kept, never applied", () => {
  it("grant", async () => {
    const app = await freshInstall();
    const before = snap(app);
    await earn(app);
    mockDisk.fail.add("mm-player"); // the intent stays on disk (C1)
    claimToday(app);
    await settle();
    mockDisk.fail.clear();
    const [intent] = diskState("mm-tasks").unsettledGrants;
    expect(intent).toBeDefined();
    setSide("mm-player", "appliedRewardGrants", intent.id, "stub");
    editDisk("mm-player", (s) => {
      s.appliedRewardGrants[intent.id] = STUB;
    });
    const next = await launch();
    foreground(next);
    await settle();
    expect(
      next.tasks.getState().unsettledGrants.map((g: { id: string }) => g.id),
    ).toEqual([intent.id]);
    expect(snap(next).totalPoints).toBe(before.totalPoints);
    expect(next.player.getState().appliedRewardGrants[intent.id]).toEqual(STUB);
    expect(anomalyReports()).toHaveLength(1); // once, though recovery ran twice
  });

  it("purchase", async () => {
    const app = await freshInstall();
    const food = await firstFood(app);
    const id = "p~999999~1765000000000";
    editDisk("mm-store-owned", (s) => {
      s.unsettledPurchases = [
        {
          id,
          itemId: food.id,
          price: food.price,
          autoConsume: false,
          monsterId: "nilly",
        },
      ];
      s.appliedPurchases[id] = STUB;
    });
    const baseline = snap(app);
    const next = await launch();
    expect(snap(next)).toEqual({ ...baseline, intents: 0 });
    expect(
      next.store.getState().unsettledPurchases.map((p: { id: string }) => p.id),
    ).toEqual([id]);
    expect(anomalyReports()).toHaveLength(1);
  });

  it("feed", async () => {
    const app = await freshInstall();
    const food = await firstFood(app);
    const id = "f~999999~1765000000000";
    editDisk("mm-store-owned", (s) => {
      s.unsettledFeeds = [{ id, itemId: food.id, monsterId: "nilly" }];
    });
    editDisk("mm-pet", (s) => {
      s.appliedFeeds[id] = STUB;
    });
    const baseline = snap(app);
    const next = await launch();
    expect(snap(next)).toEqual(baseline); // no stats, snack still in the bag
    expect(
      next.store.getState().unsettledFeeds.map((f: { id: string }) => f.id),
    ).toEqual([id]);
    expect(anomalyReports()).toHaveLength(1);
  });

  it("milestone", async () => {
    const app = await freshInstall();
    const id = "milestone-anomaly";
    editDisk("mm-pet", (s) => {
      s.unsettledMilestones = [{ id, monster: "nilly", level: 2 }];
    });
    editDisk("mm-player", (s) => {
      s.appliedRewardGrants[id] = STUB;
    });
    const baseline = snap(app);
    const next = await launch();
    expect(snap(next).totalPoints).toBe(baseline.totalPoints);
    expect(
      (next.pet.getState().unsettledMilestones ?? []).map(
        (m: { id: string }) => m.id,
      ),
    ).toEqual([id]);
    expect(anomalyReports()).toHaveLength(1);
  });
});

describe("C4 review: no path around the stub guards", () => {
  it("a purchase intent skipped for a stub is not rebuilt from its player charge", async () => {
    const app = await freshInstall();
    const food = await firstFood(app);
    const id = "p~999998~1765000000000";
    const price = food.price;
    editDisk("mm-store-owned", (s) => {
      s.unsettledPurchases = [
        { id, itemId: food.id, price, autoConsume: false, monsterId: "nilly" },
      ];
    });
    editDisk("mm-player", (s) => {
      s.appliedPurchases[id] = {
        charged: true,
        itemId: food.id,
        price,
        monsterId: "nilly",
      };
    });
    editDisk("mm-pet", (s) => {
      s.appliedPurchases[id] = STUB;
    });
    const baseline = snap(app);
    const next = await launch();
    next.purchases.recoverUnsettledPurchases();
    await settle();
    expect(snap(next).bag).toEqual(baseline.bag); // nothing granted
    expect(next.store.getState().appliedPurchases[id]).toBeUndefined();
    expect(
      next.store.getState().unsettledPurchases.map((p: { id: string }) => p.id),
    ).toEqual([id]);
    expect(anomalyReports()).toHaveLength(1);
  });

  it("a player charge whose id is retired elsewhere never generates a purchase", async () => {
    const app = await freshInstall();
    const food = await firstFood(app);
    const id = "p~999997~1765000000000";
    editDisk("mm-player", (s) => {
      s.appliedPurchases[id] = {
        charged: true,
        itemId: food.id,
        price: food.price,
        monsterId: "nilly",
      };
    });
    editDisk("mm-pet", (s) => {
      s.appliedPurchases[id] = STUB;
    });
    const baseline = snap(app);
    const next = await launch();
    expect(snap(next).bag).toEqual(baseline.bag);
    expect(next.store.getState().appliedPurchases[id]).toBeUndefined();
    expect(anomalyReports()).toEqual([]); // settled, not an anomaly
  });

  it("a newly reserved milestone whose id is retired is not paid; kept and reported", async () => {
    const app = await freshInstall();
    const before = snap(app);
    const id = "nilly:milestone:3";
    editDisk("mm-pet", (s) => {
      s.byMonster.nilly.totalPointsEarned = 150; // level 3: pays 40
      s.byMonster.nilly.claimedMilestones = [2];
    });
    editDisk("mm-player", (s) => {
      s.appliedRewardGrants[id] = STUB;
    });
    const next = await launch();
    foreground(next);
    await settle();
    expect(snap(next).totalPoints).toBe(before.totalPoints);
    expect(next.player.getState().appliedRewardGrants[id]).toEqual(STUB);
    expect(
      (next.pet.getState().unsettledMilestones ?? []).map(
        (m: { id: string }) => m.id,
      ),
    ).toEqual([id]);
    expect(anomalyReports()).toHaveLength(1);
  });
});

describe("C4: legacy adoption treats a retired stub as a trace", () => {
  it("a legacy source whose id is retired in tasks is adopted, never claimed under the retired id", async () => {
    const { app } = await legacyLaunch((d) => ({
      pendingRewards: [legacyPending(`${d}:${TASK}`)],
      appliedRewardGrants: { [`${d}:${TASK}`]: STUB },
    }));
    const today = app.tasks.getState().dailyRollDate;
    expect(pendingIds(app)).toEqual([`ga~1~${today}:${TASK}`]);
  });
});

describe("C4 launch view and read signals", () => {
  it("captures each save as read, before recovery changes it", async () => {
    const app = await freshInstall();
    await earn(app);
    mockDisk.fail.add("mm-player");
    claimToday(app);
    await settle();
    mockDisk.fail.clear();
    const next = await launch();
    foreground(next);
    await settle();
    expect(next.tasks.getState().unsettledGrants).toEqual([]); // recovered
    const record = launchViews().launchRecord("mm-tasks");
    expect(record.outcome).toBe("parsed");
    expect(record.persistedVersion).toBe(3);
    expect((record.view.unsettledGrants as unknown[]).length).toBe(1);
    for (const name of ["mm-player", "mm-pet", "mm-store-owned"]) {
      expect(launchViews().launchRecord(name).view).toBeDefined();
    }
  });

  it("tells absent, damaged and migrated saves apart", async () => {
    await freshInstall();
    mockDisk.data.delete("mm-pet");
    mockDisk.data.set("mm-store-owned", "{not json");
    editDisk("mm-player", () => {});
    const raw = JSON.parse(mockDisk.data.get("mm-player")!);
    mockDisk.data.set("mm-player", JSON.stringify({ ...raw, version: 5 }));
    await launch();
    const lv = launchViews();
    expect(lv.launchRecord("mm-pet").outcome).toBe("absent");
    expect(lv.launchRecord("mm-store-owned").outcome).toBe("reset-corrupt");
    expect(lv.launchRecord("mm-player")).toMatchObject({
      outcome: "parsed",
      persistedVersion: 5,
      migrated: true,
      migrationFellBack: false,
    });
    expect(lv.launchRecord("mm-tasks").migrated).toBe(false);
  });

  it("records a migration that fell back", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { safeMigrate } = require("@/store/safe-persist");
    const migrate = safeMigrate("mm-test", () => {
      throw new Error("boom");
    });
    const state = { a: 1 };
    const attempt = launchViews().noteLaunchReadStarted("mm-test");
    launchViews().noteLaunchReadOutcome("mm-test", attempt, "parsed", 0, state);
    expect(migrate(state, 0)).toEqual({ a: 1 });
    expect(launchViews().launchRecord("mm-test")).toMatchObject({
      migrated: true,
      migrationFellBack: true,
    });
  });
});

describe("C4: claims record when they settled; the pass is off", () => {
  it("a claim stamps its tasks receipt with the claim time; no play ever writes a stub", async () => {
    const app = await freshInstall();
    await earn(app);
    const t0 = Date.now();
    expect(claimToday(app)).toBe(true);
    await settle();
    const food = await firstFood(app);
    expect(app.feeds.executeFeed(food.id, "nilly")).toBe(true);
    await settle();
    const receipts = diskState("mm-tasks").appliedRewardGrants;
    const [receipt] = Object.values(receipts) as { at: number }[];
    expect(receipt.at).toBeGreaterThanOrEqual(t0);
    expect(retention().RETENTION_PASS_ENABLED).toBe(false);
    expect(mockDisk.log.some(([, v]) => v.includes('"retired"'))).toBe(false);
  });
});

describe("C4: feed and purchase recovery run when tasks hydrates last", () => {
  it("both passes fire on the tasks save finishing", async () => {
    const app = await freshInstall();
    const food = await firstFood(app);
    const baseline = snap(app);
    editDisk("mm-store-owned", (s) => {
      s.unsettledPurchases = [
        {
          id: "p~900001~1765000000000",
          itemId: food.id,
          price: food.price,
          autoConsume: false,
          monsterId: "nilly",
        },
      ];
      s.unsettledFeeds = [
        { id: "f~900002~1765000000000", itemId: food.id, monsterId: "nilly" },
      ];
    });
    let open = () => {};
    const wait = new Promise<void>((r) => (open = r));
    mockDisk.readGate = { keys: new Set(["mm-tasks"]), wait, open };
    const next = coldStart();
    next.feeds.subscribeUnsettledFeedRecovery();
    next.purchases.subscribeUnsettledPurchaseRecovery();
    await settle();
    expect(next.tasks.persist.hasHydrated()).toBe(false);
    expect(next.store.getState().unsettledFeeds).toHaveLength(1);
    mockDisk.readGate.open();
    mockDisk.readGate = null;
    await settle();
    expect(next.tasks.persist.hasHydrated()).toBe(true);
    expect(next.store.getState().unsettledFeeds).toEqual([]);
    expect(next.store.getState().unsettledPurchases).toEqual([]);
    const after = snap(next);
    expect(after.health).toBeGreaterThan(baseline.health); // fed
    expect(after.bag[food.id]).toBe(baseline.bag[food.id]); // +1 bought, −1 eaten
  });
});

describe("C4: retirement ages are never guessed", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2027, 5, 1);
  const old = now - 31 * DAY_MS;
  const t36 = (ms: number) => ms.toString(36);

  it("parses every id format the app has written, and nothing else", () => {
    const { parseTransactionId: parse } = retention();
    expect(parse(`p~7~${old}`)).toEqual({
      format: "sequence",
      kind: "p",
      seq: 7,
      timeMs: old,
    });
    expect(parse(`ga~2~2026-01-05:${TASK}`)).toEqual({
      format: "adopted",
      date: "2026-01-05",
    });
    expect(
      parse(`gp~2026-01-05:${TASK}~${t36(Date.UTC(2026, 0, 5, 9))}abc12345`),
    ).toEqual({
      format: "fallback",
      date: "2026-01-05",
      timeMs: Date.UTC(2026, 0, 5, 9),
    });
    // A fallback whose time digits contradict its roll date: time unknown.
    expect(
      parse(`gp~2026-01-05:${TASK}~${t36(Date.UTC(2025, 0, 1))}zz`),
    ).toEqual({
      format: "fallback",
      date: "2026-01-05",
      timeMs: undefined,
    });
    expect(parse(`2026-01-05:${TASK}`)).toEqual({
      format: "legacy-grant",
      date: "2026-01-05",
    });
    expect(parse(`${old}:3:feed:`)).toEqual({
      format: "legacy-feed",
      timeMs: old,
    });
    expect(parse(`${old}:3:nilly-food-x`)).toEqual({
      format: "legacy-purchase",
      timeMs: old,
    });
    for (const junk of [
      "",
      "x",
      "p~1~5",
      "q~1~1765000000000",
      "2026-13-40:t",
      "gp~bad",
      "ga~1~nodate",
      `p~${"9".repeat(20)}~${old}`,
    ]) {
      expect([junk, parse(junk)]).toEqual([junk, null]);
    }
  });

  it("purchases and feeds age by their own time; uncertain or future ages never qualify", () => {
    const { oldEnoughToRetire: ok } = retention();
    expect(ok("purchase", `p~7~${old}`, now)).toBe(true);
    expect(ok("feed", `f~7~${old}`, now)).toBe(true);
    expect(ok("feed", `${old}:3:feed:x`, now)).toBe(true);
    expect(ok("purchase", `${old}:3:item`, now)).toBe(true);
    expect(ok("purchase", `p~7~${now - 29 * DAY_MS}`, now)).toBe(false);
    expect(ok("purchase", `f~7~${old}`, now)).toBe(false); // wrong kind
    expect(ok("feed", `p~7~${old}`, now)).toBe(false);
    expect(ok("purchase", `p~7~${now + DAY_MS}`, now)).toBe(false); // clock moved back
    expect(ok("purchase", "fed-unknown", now)).toBe(false);
    expect(ok("feed", `gp~2026-01-05:${TASK}~${t36(old)}ab`, now)).toBe(false);
    expect(ok("milestone", `p~7~${old}`, now)).toBe(false);
    expect(ok("purchase", `p~7~${old}`, NaN)).toBe(false);
  });

  it("grants age only by a recorded claim time, never by the earn in their id", () => {
    const { oldEnoughToRetire: ok } = retention();
    const ancient = [
      `g~1~${old}`,
      `ga~1~2020-01-05:${TASK}`,
      `2020-01-05:${TASK}`,
      `gp~2020-01-05:${TASK}~${t36(Date.UTC(2020, 0, 5))}ab`,
    ];
    for (const id of ancient) {
      // Earned long ago, but when it was claimed is unknown (pre-C4 save)
      // or recent (a carried reward claimed today): not old.
      expect([id, ok("grant", id, now)]).toEqual([id, false]);
      expect([
        id,
        ok("grant", id, now, { grantHistoryAt: now - DAY_MS }),
      ]).toEqual([id, false]);
      expect([id, ok("grant", id, now, { grantHistoryAt: "x" })]).toEqual([
        id,
        false,
      ]);
      expect([id, ok("grant", id, now, { grantHistoryAt: old })]).toEqual([
        id,
        true,
      ]);
      // The sequence cap never applies to grants (their seq is the earn's).
      expect([id, ok("grant", id, now, { nextSeq: 1e6 })]).toEqual([id, false]);
    }
  });

  it("C5 review: an unknown or inconsistent grant id never retires, whatever its claim time", () => {
    const { oldEnoughToRetire: ok } = retention();
    for (const id of [
      "grant-unknown",
      `p~1~${old}`, // a purchase id in a grant map
      `f~1~${old}`,
      `${old}:3:feed:x`,
      `${old}:3:item`,
      "2020-13-01:task",
      "nilly:milestone:3",
      "",
    ]) {
      expect([id, ok("grant", id, now, { grantHistoryAt: old })]).toEqual([
        id,
        false,
      ]);
    }
    // A claim time before the earn its id records is not a real claim time.
    const earned = now - 5 * DAY_MS;
    expect(ok("grant", `g~1~${earned}`, now, { grantHistoryAt: old })).toBe(
      false,
    );
    expect(
      ok("grant", `2027-05-28:${TASK}`, now, { grantHistoryAt: old }),
    ).toBe(false);
    expect(
      ok("grant", `g~1~${old - DAY_MS}`, now, { grantHistoryAt: old }),
    ).toBe(true);
  });

  it("C5 review: a future-dated purchase or feed never retires through the sequence cap", () => {
    const { oldEnoughToRetire: ok, RETENTION_SEQUENCE_CAP: M } = retention();
    const future = now + DAY_MS;
    expect(ok("purchase", `p~10~${future}`, now, { nextSeq: 10 + M })).toBe(
      false,
    );
    expect(ok("feed", `f~10~${future}`, now, { nextSeq: 10 + M })).toBe(false);
    expect(ok("purchase", `p~10~${now}`, now, { nextSeq: 10 + M })).toBe(true);
    expect(ok("purchase", `p~10~${now}`, NaN, { nextSeq: 10 + M })).toBe(false);
  });

  it("the sequence cap applies only to purchase and feed allocator ids", () => {
    const { oldEnoughToRetire: ok, RETENTION_SEQUENCE_CAP: M } = retention();
    const recent = now - DAY_MS;
    expect(ok("purchase", `p~10~${recent}`, now, { nextSeq: 10 + M })).toBe(
      true,
    );
    expect(ok("feed", `f~10~${recent}`, now, { nextSeq: 10 + M })).toBe(true);
    expect(ok("purchase", `p~10~${recent}`, now, { nextSeq: 9 + M })).toBe(
      false,
    );
    expect(ok("purchase", `p~10~${recent}`, now, { nextSeq: null })).toBe(
      false,
    );
    expect(ok("purchase", `p~10~${recent}`, now, { nextSeq: 5 })).toBe(false);
    expect(ok("purchase", `${recent}:10:item`, now, { nextSeq: 1e9 })).toBe(
      false,
    );
  });
});

// ─── C5: retention writer (disabled; enabled here for tests only) ───────────

describe("C5: launch views reject superseded reads", () => {
  const merge = (p: object | undefined, c: object) => ({ ...c, ...p });

  it("an older read's outcome, migrate and merge never fill the record", () => {
    const lv = launchViews();
    const capture = lv.captureLaunchView("mm-x", merge);
    const older = { v: "older" };
    const newer = { v: "newer" };
    const a1 = lv.noteLaunchReadStarted("mm-x");
    const a2 = lv.noteLaunchReadStarted("mm-x"); // a retry
    lv.noteLaunchReadOutcome("mm-x", a2, "parsed", 1, newer);
    lv.noteLaunchReadOutcome("mm-x", a1, "parsed", 0, older); // late, ignored
    lv.noteLaunchMigration("mm-x", older, { v: "older-migrated" }, true);
    capture(older, {}); // the older read's merge runs first
    expect(lv.launchRecord("mm-x")).toMatchObject({
      persistedVersion: 1,
      migrated: false,
      migrationFellBack: false,
      view: undefined,
    });
    capture(newer, {});
    expect(lv.launchRecord("mm-x").view).toEqual({ v: "newer" });
    capture(older, {}); // and once more, late
    expect(lv.launchRecord("mm-x").view).toEqual({ v: "newer" });
  });

  it("an older read answering first, after a retry started, is ignored", () => {
    const lv = launchViews();
    const capture = lv.captureLaunchView("mm-w", merge);
    const older = { v: "older" };
    const newer = { v: "newer" };
    const a1 = lv.noteLaunchReadStarted("mm-w");
    const a2 = lv.noteLaunchReadStarted("mm-w");
    lv.noteLaunchReadOutcome("mm-w", a1, "parsed", 0, older); // stale, first
    capture(older, {});
    expect(lv.launchRecord("mm-w").view).toBeUndefined();
    lv.noteLaunchReadOutcome("mm-w", a2, "parsed", 1, newer);
    capture(newer, {});
    expect(lv.launchRecord("mm-w")).toMatchObject({
      persistedVersion: 1,
      view: { v: "newer" },
    });
  });

  it("a merge from before a retry is not captured for the retry", () => {
    const lv = launchViews();
    const capture = lv.captureLaunchView("mm-y", merge);
    const first = { v: 1 };
    const a1 = lv.noteLaunchReadStarted("mm-y");
    lv.noteLaunchReadOutcome("mm-y", a1, "parsed", 1, first);
    lv.noteLaunchReadStarted("mm-y"); // retried before the merge ran
    capture(first, {});
    expect(lv.launchRecord("mm-y").view).toBeUndefined();
    expect(lv.launchRecord("mm-y").outcome).toBeUndefined();
  });

  it("a migrated read is matched through its migration", () => {
    const lv = launchViews();
    const capture = lv.captureLaunchView("mm-z", merge);
    const raw = { v: 1 };
    const migrated = { v: 2 };
    const a = lv.noteLaunchReadStarted("mm-z");
    lv.noteLaunchReadOutcome("mm-z", a, "parsed", 0, raw);
    lv.noteLaunchMigration("mm-z", raw, migrated, false);
    capture(raw, {}); // not what zustand merges after a migration
    expect(lv.launchRecord("mm-z").view).toBeUndefined();
    capture(migrated, {});
    expect(lv.launchRecord("mm-z")).toMatchObject({
      migrated: true,
      view: { v: 2 },
    });
  });
});

const DAY_MS = 24 * 60 * 60 * 1000;
const LATER = () => Date.now() + 31 * DAY_MS;

/* eslint-disable @typescript-eslint/no-require-imports */
const passModule = () => require("@/store/retention-pass");
/* eslint-enable @typescript-eslint/no-require-imports */

/** A cold start that also runs the pass (enabled for this test only). */
async function launchWithPass(now = LATER()) {
  const app = await launch();
  passModule().enableRetentionPassForTests(true);
  const result = passModule().runRetentionPass(now);
  await settle();
  return { app, result };
}

/** Everything a player can see, and no transaction left unfinished. */
async function expectUnchanged(expected: Snap) {
  const app = await launch();
  foreground(app);
  await settle();
  expect(snap(app)).toEqual(expected);
  expect(app.store.getState().unsettledPurchases).toEqual([]);
  expect(app.store.getState().unsettledFeeds).toEqual([]);
  expect(anomalyReports()).toEqual([]);
}

/** A grant, a food purchase and a feed, all settled. */
async function playedSave(): Promise<{
  app: App;
  ids: Record<string, string>;
}> {
  const app = await freshInstall();
  await earn(app);
  expect(claimToday(app)).toBe(true);
  await settle();
  const food = await firstFood(app);
  await firstFood(app);
  expect(app.feeds.executeFeed(food.id, "nilly")).toBe(true);
  await settle();
  const grant = Object.keys(diskState("mm-tasks").appliedRewardGrants)[0];
  const purchases = Object.keys(diskState("mm-player").appliedPurchases);
  const feed = Object.keys(diskState("mm-store-owned").appliedFeeds)[0];
  return { app, ids: { grant, purchase: purchases[0], feed } };
}

function receiptKeys(): string[] {
  const out: string[] = [];
  for (const [key, maps] of Object.entries({
    "mm-tasks": ["appliedRewardGrants"],
    "mm-player": ["appliedRewardGrants", "appliedPurchases"],
    "mm-pet": ["appliedRewardGrants", "appliedPurchases", "appliedFeeds"],
    "mm-store-owned": [
      "appliedRewardGrants",
      "appliedPurchases",
      "appliedFeeds",
    ],
  })) {
    for (const map of maps) {
      for (const [id, value] of Object.entries(diskState(key)[map] ?? {})) {
        out.push(
          `${key}.${map}.${id}=${JSON.stringify(value) === JSON.stringify(STUB) ? "stub" : "orig"}`,
        );
      }
    }
  }
  return out.sort();
}

describe("C5: the pass is off", () => {
  it("ships disabled: no run, no subscription, no stub", async () => {
    await playedSave();
    const app = await launch();
    expect(retention().RETENTION_PASS_ENABLED).toBe(false);
    expect(passModule().runRetentionPass(LATER())).toMatchObject({
      ran: false,
      skipped: "disabled",
    });
    const unsubscribe = passModule().subscribeRetentionPass();
    unsubscribe();
    await settle();
    expect(mockDisk.log.some(([, v]) => v.includes('"retired"'))).toBe(false);
    void app;
  });

  it("the test switch refuses outside Jest", () => {
    const env = process.env.NODE_ENV;
    try {
      (process.env as Record<string, string>).NODE_ENV = "production";
      passModule().enableRetentionPassForTests(true);
    } finally {
      (process.env as Record<string, string>).NODE_ENV = env!;
    }
    expect(passModule().runRetentionPass(LATER()).skipped).toBe("disabled");
  });
});

describe("C5: retire, then delete, with nothing lost or repeated", () => {
  it("settled old receipts are retired on one launch and deleted on the next", async () => {
    const { app, ids } = await playedSave();
    const before = snap(app);
    const { result: first } = await launchWithPass();
    expect(first.ran).toBe(true);
    expect(first.retired).toEqual({ grant: 1, purchase: 2, feed: 1 });
    expect(diskState("mm-tasks").appliedRewardGrants[ids.grant]).toEqual(STUB);
    expect(diskState("mm-player").appliedRewardGrants[ids.grant]).toEqual(STUB);
    expect(diskState("mm-store-owned").appliedFeeds[ids.feed]).toEqual(STUB);
    await expectUnchanged(before);

    const { result: second } = await launchWithPass();
    expect(second.deleted).toEqual({ grant: 1, purchase: 2, feed: 1 });
    expect(
      receiptKeys().filter(
        (k) =>
          k.includes(ids.grant) ||
          k.includes(ids.feed) ||
          k.includes(ids.purchase),
      ),
    ).toEqual([]);
    await expectUnchanged(before);

    const { result: third } = await launchWithPass();
    expect(third.retired).toEqual({ grant: 0, purchase: 0, feed: 0 });
    expect(third.deleted).toEqual({ grant: 0, purchase: 0, feed: 0 });
    await expectUnchanged(before);
  });

  it("young receipts, and a clock moved back, retire nothing", async () => {
    await playedSave();
    const keys = receiptKeys();
    const { result: now } = await launchWithPass(Date.now());
    expect(now.retired).toEqual({ grant: 0, purchase: 0, feed: 0 });
    const { result: past } = await launchWithPass(Date.now() - 400 * DAY_MS);
    expect(past.retired).toEqual({ grant: 0, purchase: 0, feed: 0 });
    expect(receiptKeys()).toEqual(keys);
  });

  it("runs once per cold start, and never on an unclean read or a migration", async () => {
    await playedSave();
    const saved = new Map(mockDisk.data);
    const { app } = await launchWithPass();
    expect(passModule().runRetentionPass(LATER()).skipped).toBe("already-ran");
    void app;

    restoreDisk(saved);
    mockDisk.data.set("mm-store-owned", "{damaged");
    expect((await launchWithPass()).result.skipped).toBe("read-not-clean");

    restoreDisk(saved);
    mockDisk.data.delete("mm-pet"); // absent is clean: nothing on disk
    expect((await launchWithPass()).result.ran).toBe(true);

    restoreDisk(saved);
    const raw = JSON.parse(mockDisk.data.get("mm-player")!);
    mockDisk.data.set("mm-player", JSON.stringify({ ...raw, version: 5 }));
    const keys = receiptKeys();
    expect((await launchWithPass()).result.skipped).toBe("migrated");
    mockDisk.data.set("mm-player", JSON.stringify({ ...raw, version: 5 }));
    expect(receiptKeys()).toEqual(keys);
  });
});

describe("C5: what is never retired", () => {
  it("a grant missing an unconditional receipt is quarantined and kept", async () => {
    const { app, ids } = await playedSave();
    const before = snap(app);
    editDisk("mm-pet", (s) => {
      delete s.appliedRewardGrants[ids.grant].cared;
    });
    const { result } = await launchWithPass();
    expect(result.quarantined).toBe(1);
    expect(result.retired.grant).toBe(0);
    expect(diskState("mm-tasks").appliedRewardGrants[ids.grant]).not.toEqual(
      STUB,
    );
    void before;
  });

  it("an id a claimable reward or an intent names is kept", async () => {
    const { ids } = await playedSave();
    const today = diskState("mm-tasks").dailyRollDate;
    const legacy = `${today}:${TASK}`;
    // A fully settled grant receipt under a legacy id that a pending
    // reward still carries, and an intent naming the purchase.
    for (const [key, value] of [
      ["mm-tasks", { history: true, at: Date.now() - 40 * DAY_MS }],
      ["mm-player", { points: true }],
      ["mm-pet", { tracked: true, cared: true }],
    ] as const) {
      editDisk(key, (s) => {
        s.appliedRewardGrants[legacy] = value;
      });
    }
    editDisk("mm-tasks", (s) => {
      s.pendingRewards = [legacyPending(legacy)];
    });
    const intent = JSON.parse(mockDisk.data.get("mm-player")!).state
      .appliedPurchases[ids.purchase];
    editDisk("mm-store-owned", (s) => {
      s.unsettledPurchases = [
        { id: ids.purchase, ...intent, autoConsume: false },
      ];
    });
    await launchWithPass();
    expect(diskState("mm-tasks").appliedRewardGrants[legacy]).not.toEqual(STUB);
    expect(diskState("mm-player").appliedPurchases[ids.purchase]).not.toEqual(
      STUB,
    );
  });

  it("permanent-item purchases and milestone receipts are kept", async () => {
    const app = await freshInstall();
    app.player.setState({ totalPoints: 5000 });
    await settle();
    const permanent = app.items.STORE_ITEMS.find(
      (i: { monster: string; unlock?: unknown; repeatable: boolean }) =>
        i.monster === "nilly" && !i.unlock && !i.repeatable,
    );
    expect(app.purchases.executePaidShopPurchase(permanent)).toBe(true);
    await settle();
    const [id] = Object.keys(diskState("mm-player").appliedPurchases);
    editDisk("mm-player", (s) => {
      s.appliedRewardGrants["nilly:milestone:3"] = { points: true };
    });
    await launchWithPass();
    await launchWithPass();
    expect(diskState("mm-player").appliedPurchases[id]).toBeDefined();
    expect(diskState("mm-player").appliedPurchases[id]).not.toEqual(STUB);
    expect(
      diskState("mm-player").appliedRewardGrants["nilly:milestone:3"],
    ).toEqual({ points: true });
  });
});

describe("C5: every transaction id format", () => {
  it("retires by a certain age only, whatever the format", async () => {
    const app = await freshInstall();
    const food = app.items.STORE_ITEMS.find(
      (i: { monster: string; unlock?: unknown }) =>
        i.monster === "nilly" &&
        !i.unlock &&
        app.items.getItemType(i) === "food",
    );
    const old = Date.now() - 40 * DAY_MS;
    const t36 = old.toString(36);
    const grants = {
      [`g~5~${old}`]: true,
      [`ga~1~2020-01-05:${TASK}`]: true,
      [`gp~2020-01-05:${TASK}~${t36}abcd1234`]: true,
      [`2020-01-05:${TASK}`]: true,
      ["2020-01-06:no-claim-time"]: false, // no `at`: age unknown
      ["grant-unknown"]: false, // not a grant id format, even with `at`
    };
    for (const [id, aged] of Object.entries(grants)) {
      editDisk("mm-tasks", (s) => {
        s.appliedRewardGrants[id] =
          aged || id === "grant-unknown"
            ? { history: true, at: old }
            : { history: true };
      });
      editDisk("mm-player", (s) => {
        s.appliedRewardGrants[id] = { points: true };
      });
      editDisk("mm-pet", (s) => {
        s.appliedRewardGrants[id] = { tracked: true, cared: true };
      });
    }
    const purchases = {
      [`p~6~${old}`]: true,
      [`${old}:3:${food.id}`]: true,
      [`p~7~${Date.now()}`]: false, // young
      ["purchase-unknown"]: false,
    };
    for (const id of Object.keys(purchases)) {
      editDisk("mm-store-owned", (s) => {
        s.appliedPurchases[id] = { granted: true };
      });
      editDisk("mm-player", (s) => {
        s.appliedPurchases[id] = {
          charged: true,
          itemId: food.id,
          price: food.price,
          autoConsume: false,
          monsterId: "nilly",
        };
      });
    }
    const feeds = {
      [`f~8~${old}`]: true,
      [`${old}:4:feed:${food.id}`]: true,
      [`${old}:5:feed:`]: true, // unknown item, settled
      [`gp~2020-01-05:${TASK}~${t36}zz`]: false, // not a feed format
      ["feed-unknown"]: false,
    };
    for (const id of Object.keys(feeds)) {
      const unknownItem = id.endsWith(":feed:");
      editDisk("mm-store-owned", (s) => {
        s.appliedFeeds[id] = {
          consumed: true,
          itemId: unknownItem ? "" : food.id,
          monsterId: "nilly",
        };
      });
      if (!unknownItem) {
        editDisk("mm-pet", (s) => {
          s.appliedFeeds[id] = {
            fed: true,
            itemId: food.id,
            monsterId: "nilly",
          };
        });
      }
    }
    const before = snap(await launch());
    await launchWithPass(Date.now());
    const retiredNow = (key: string, map: string, id: string) =>
      JSON.stringify(diskState(key)[map][id]) === JSON.stringify(STUB);
    for (const [id, aged] of Object.entries(grants)) {
      expect([id, retiredNow("mm-tasks", "appliedRewardGrants", id)]).toEqual([
        id,
        aged,
      ]);
    }
    for (const [id, aged] of Object.entries(purchases)) {
      expect([
        id,
        retiredNow("mm-store-owned", "appliedPurchases", id),
      ]).toEqual([id, aged]);
    }
    for (const [id, aged] of Object.entries(feeds)) {
      expect([id, retiredNow("mm-store-owned", "appliedFeeds", id)]).toEqual([
        id,
        aged,
      ]);
    }
    await expectUnchanged(before);
  });
});

describe("C5: independent write failures, interrupted passes and restarts", () => {
  const SAVE_NAMES = ["mm-tasks", "mm-player", "mm-pet", "mm-store-owned"];
  const subsets = Array.from({ length: 16 }, (_, m) =>
    SAVE_NAMES.filter((_, i) => m & (1 << i)),
  );

  async function passWithFailures(failing: string[]) {
    for (const k of failing) mockDisk.fail.add(k);
    await launchWithPass();
    mockDisk.fail.clear();
  }

  it.each(subsets.map((s) => [s.join("+") || "none", s]))(
    "retire launch with %s failing: no loss, no repeat, converges",
    async (_label, failing) => {
      const { app } = await playedSave();
      const before = snap(app);
      await passWithFailures(failing as string[]);
      await expectUnchanged(before);
      await launchWithPass(); // finishes retiring (or starts deleting)
      await expectUnchanged(before);
      await launchWithPass();
      await launchWithPass();
      await expectUnchanged(before);
      expect(receiptKeys().filter((k) => k.endsWith("=stub"))).toEqual([]);
    },
  );

  it.each(subsets.map((s) => [s.join("+") || "none", s]))(
    "retire with %s failing, then every failure mix on the next pass: no loss, no repeat, converges",
    async (_label, firstFailing) => {
      const { app } = await playedSave();
      const before = snap(app);
      const saved = new Map(mockDisk.data);
      for (const secondFailing of subsets) {
        restoreDisk(saved);
        await passWithFailures(firstFailing as string[]);
        await passWithFailures(secondFailing);
        await expectUnchanged(before);
        await launchWithPass();
        await launchWithPass();
        await expectUnchanged(before);
        expect([
          secondFailing,
          receiptKeys().filter((k) => k.endsWith("=stub")),
        ]).toEqual([secondFailing, []]);
      }
    },
    60000,
  );

  it.each(subsets.map((s) => [s.join("+") || "none", s]))(
    "delete launch with %s failing: no loss, no repeat, converges",
    async (_label, failing) => {
      const { app } = await playedSave();
      const before = snap(app);
      await launchWithPass(); // retire, cleanly
      await passWithFailures(failing as string[]); // delete, interrupted
      await expectUnchanged(before);
      await launchWithPass();
      await expectUnchanged(before);
      expect(receiptKeys().filter((k) => k.endsWith("=stub"))).toEqual([]);
    },
  );
});
