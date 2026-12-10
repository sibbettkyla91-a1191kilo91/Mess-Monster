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
 * DUR-1..DUR-9 are the review package's C1 matrix (14-…/V2 addendum §8);
 * the V2-01, V2-02 and V2-04 blocks are the reviewer's additional findings.
 */
type Held = {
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
  held: Held[];
};
const mockDisk: Disk = {
  data: new Map(),
  log: [],
  fail: new Set(),
  failNext: new Map(),
  hold: false,
  held: [],
};

jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: jest.fn(async (k: string) => mockDisk.data.get(k) ?? null),
  setItem: jest.fn((k: string, v: string) => {
    mockDisk.log.push([k, v]);
    if (mockDisk.hold) {
      return new Promise<void>((resolve, reject) => {
        mockDisk.held.push({ key: k, value: v, resolve, reject });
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
  mockDisk.held.length = 0;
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
    // Land everything except that older player write; every player write
    // the reward made is rejected.
    mockDisk.held.forEach((h, i) => {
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
    mockDisk.held.length = 0;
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
