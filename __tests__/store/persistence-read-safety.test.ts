/**
 * A save the phone will not hand over this time must never be replaced.
 *
 * Audit P1-1: a rejected AsyncStorage read used to be treated as "nothing
 * saved", so the store hydrated to defaults and its next write replaced months
 * of progress with a fresh egg (or, for mm-player, re-ran onboarding with the
 * other monster on offer). These tests drive the real stores over an
 * in-memory AsyncStorage that can refuse reads or writes per key, and check:
 *
 *   - a normal save and a genuine first install still load as before;
 *   - a failed read leaves the save byte-for-byte untouched, keeps the store
 *     unhydrated, and refuses every write that reaches it — including writes
 *     from other stores' listeners and from recovery passes;
 *   - a retry restores exactly what was saved, and pending reward / purchase
 *     recovery then completes once;
 *   - damaged JSON is copied aside before anything replaces it, and if that
 *     copy cannot be made, the original stays.
 */

type Ctl = {
  data: Map<string, string>;
  /** Reject the next N reads of a key. */
  failReads: Record<string, number>;
  /** Reject every write to these keys. */
  failWrites: Set<string>;
};
type Holder = typeof globalThis & { __mmReadSafety?: Ctl };

const holder = globalThis as Holder;
function freshCtl(): Ctl {
  return { data: new Map(), failReads: {}, failWrites: new Set() };
}
holder.__mmReadSafety = freshCtl();

jest.mock("@react-native-async-storage/async-storage", () => {
  const h = globalThis as Holder;
  const ctl = () => h.__mmReadSafety!;
  return {
    getItem: jest.fn(async (key: string) => {
      const c = ctl();
      if ((c.failReads[key] ?? 0) > 0) {
        c.failReads[key] -= 1;
        throw new Error("simulated I/O error");
      }
      return c.data.has(key) ? c.data.get(key)! : null;
    }),
    setItem: jest.fn(async (key: string, value: string) => {
      const c = ctl();
      if (c.failWrites.has(key)) throw new Error("simulated disk full");
      c.data.set(key, value);
    }),
    removeItem: jest.fn(async (key: string) => {
      ctl().data.delete(key);
    }),
  };
});

jest.mock("@/utils/daily-nudge", () => ({
  rescheduleDailyNudges: jest.fn().mockResolvedValue(undefined),
  requestNudgePermission: jest.fn().mockResolvedValue(false),
  initNotifications: jest.fn().mockResolvedValue(undefined),
}));

const NOW = Date.now();

function slice(overrides: Record<string, unknown> = {}) {
  return {
    health: 90,
    happiness: 85,
    lastCaredAt: NOW,
    lastSessionAt: NOW,
    evolutionStage: "egg",
    totalPointsEarned: 0,
    adultVariant: "base",
    categoryCompletions: {},
    pendingEvolution: null,
    pendingPremiumGate: null,
    premiumGateShownFor: null,
    claimedMilestones: [],
    ...overrides,
  };
}

/** A Luna player well into the game: teen, a balance, owned decor. */
const PLAYER_SAVE = JSON.stringify({
  state: {
    totalPoints: 420,
    spentPoints: 45,
    streak: 3,
    lastActiveDay: "2026-12-02",
    activeDaysCount: 9,
    isPremium: false,
    selectedMonster: "luna",
    monsterName: "Moth",
    hasCompletedOnboarding: true,
    appliedRewardGrants: {},
    appliedPurchases: {},
  },
  version: 6,
});

const PET_SAVE = JSON.stringify({
  state: {
    byMonster: {
      nilly: slice(),
      luna: slice({
        evolutionStage: "teen",
        totalPointsEarned: 380,
        categoryCompletions: { kitchen: 6, bedroom: 3 },
        claimedMilestones: [2, 3],
      }),
    },
    legacySharedPet: null,
    claimedStreakMilestones: [3],
    pendingMilestoneBanner: null,
    appliedRewardGrants: {},
    appliedPurchases: {},
    appliedFeeds: {},
    unsettledMilestones: [],
  },
  version: 4,
});

const STORE_SAVE = JSON.stringify({
  state: {
    byMonster: {
      nilly: { owned: {}, placed: {}, equipped: {} },
      luna: {
        owned: {
          "luna-plant-black-rose": {
            item: { id: "luna-plant-black-rose", name: "Black Rose" },
            quantity: 1,
            purchasedAt: NOW,
          },
        },
        placed: { "luna-plant-black-rose": true },
        equipped: {},
      },
    },
    legacySharedInventory: null,
    unsettledPurchases: [],
    appliedPurchases: {},
    appliedRewardGrants: {},
    unsettledFeeds: [],
    appliedFeeds: {},
  },
  version: 4,
});

const TASKS_SAVE = JSON.stringify({
  state: {
    tasks: [],
    dailyRoll: [],
    dailyRollDate: "",
    taskProgress: {},
    pendingRewards: [],
    unsettledGrants: [],
    appliedRewardGrants: {},
  },
  version: 3,
});

const PHOTOS_SAVE = JSON.stringify({ state: { photos: [] }, version: 0 });

const FULL_SAVE: Record<string, string> = {
  "mm-player": PLAYER_SAVE,
  "mm-pet": PET_SAVE,
  "mm-store-owned": STORE_SAVE,
  "mm-tasks": TASKS_SAVE,
  "mm-photos": PHOTOS_SAVE,
};

/* eslint-disable @typescript-eslint/no-require-imports */
function coldStart(
  saved: Record<string, string>,
  setup: (c: Ctl) => void = () => {},
) {
  jest.resetModules();
  const c = freshCtl();
  for (const [k, v] of Object.entries(saved)) c.data.set(k, v);
  setup(c);
  holder.__mmReadSafety = c;
  const AsyncStorage = require("@react-native-async-storage/async-storage");
  const health = require("@/store/persist-health");
  const { usePlayerStore } = require("@/store/use-player-store");
  const { usePetStore } = require("@/store/use-pet-store");
  const { useStoreStore } = require("@/store/use-store-store");
  const { useTasksStore } = require("@/store/use-tasks-store");
  const { usePhotoStore } = require("@/store/use-photo-store");
  const { PERSISTED_STORES } = require("@/store/persisted-stores");
  const grants = require("@/store/recover-unsettled-grants");
  const purchases = require("@/store/recover-unsettled-purchases");
  return {
    ctl: c,
    AsyncStorage,
    health,
    usePlayerStore,
    usePetStore,
    useStoreStore,
    useTasksStore,
    usePhotoStore,
    PERSISTED_STORES,
    grants,
    purchases,
  };
}
/* eslint-enable @typescript-eslint/no-require-imports */

type App = ReturnType<typeof coldStart>;

/** Let promise chains and the stores' setImmediate follow-ups run out. */
async function settle() {
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j < 10; j++) await Promise.resolve();
    await new Promise((r) => setImmediate(r));
  }
}

function writesTo(app: App, key: string): unknown[][] {
  return app.AsyncStorage.setItem.mock.calls.filter(
    (call: unknown[]) => call[0] === key,
  );
}

async function retryUnloaded(app: App) {
  for (const { store } of app.PERSISTED_STORES) {
    if (!store.persist.hasHydrated()) void store.persist.rehydrate();
  }
  await settle();
}

function allLoaded(app: App): boolean {
  return app.PERSISTED_STORES.every(
    ({ store }: { store: { persist: { hasHydrated: () => boolean } } }) =>
      store.persist.hasHydrated(),
  );
}

beforeEach(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("normal loading is unchanged", () => {
  it("loads an existing save: monster, balance, growth and inventory", async () => {
    const app = coldStart(FULL_SAVE);
    await settle();

    expect(allLoaded(app)).toBe(true);
    const player = app.usePlayerStore.getState();
    expect(player.selectedMonster).toBe("luna");
    expect(player.hasCompletedOnboarding).toBe(true);
    expect(player.totalPoints - player.spentPoints).toBe(375);
    expect(app.usePetStore.getState().byMonster.luna.evolutionStage).toBe(
      "teen",
    );
    expect(
      app.useStoreStore.getState().byMonster.luna.owned["luna-plant-black-rose"]
        .quantity,
    ).toBe(1);
    for (const name of Object.keys(FULL_SAVE)) {
      expect(app.health.saveReadStatus(name)).toBe("ready");
    }
  });

  it("treats a genuine first install as fresh and lets it save", async () => {
    const app = coldStart({});
    await settle();

    expect(allLoaded(app)).toBe(true);
    const player = app.usePlayerStore.getState();
    expect(player.hasCompletedOnboarding).toBe(false);
    expect(player.selectedMonster).toBeNull();
    expect(player.totalPoints).toBe(100);

    player.selectMonster("nilly");
    player.completeOnboarding();
    await settle();

    const saved = JSON.parse(app.ctl.data.get("mm-player")!);
    expect(saved.state.selectedMonster).toBe("nilly");
    expect(saved.state.hasCompletedOnboarding).toBe(true);
  });
});

describe("a rejected read keeps the save untouched", () => {
  it("leaves the player save byte-for-byte as it was and the store unloaded", async () => {
    const app = coldStart(FULL_SAVE, (c) => {
      c.failReads["mm-player"] = 1;
    });
    await settle();

    expect(app.usePlayerStore.persist.hasHydrated()).toBe(false);
    expect(app.health.saveReadStatus("mm-player")).toBe("failed");
    expect(app.ctl.data.get("mm-player")).toBe(PLAYER_SAVE);
    expect(writesTo(app, "mm-player")).toEqual([]);
    expect(app.AsyncStorage.removeItem).not.toHaveBeenCalled();
    // The rest of the house loaded; only the player save is missing.
    expect(app.usePetStore.persist.hasHydrated()).toBe(true);
    expect(allLoaded(app)).toBe(false);
  });

  it("refuses every write to an unread save, whoever makes it", async () => {
    const app = coldStart(FULL_SAVE, (c) => {
      c.failReads["mm-player"] = 1;
    });
    await settle();

    // Memory holds stand-in defaults. Even if something acted on them —
    // a stray onboarding pick, a payout, a purchase charge — none of it
    // may reach the disk.
    const player = app.usePlayerStore.getState();
    player.selectMonster("nilly");
    player.setMonsterName("Pip");
    player.completeOnboarding();
    player.earnPoints(500);
    player.chargePurchase("p-x", "luna-plant-black-rose", 45, false, "luna");
    await settle();

    expect(writesTo(app, "mm-player")).toEqual([]);
    expect(app.ctl.data.get("mm-player")).toBe(PLAYER_SAVE);
  });

  it("does not let a loaded store's listeners overwrite an unread one", async () => {
    // Player loads Luna; the shop store's selected-monster listener then
    // writes the shop store. With the shop save unread, that write would
    // have replaced Luna's inventory with an empty one.
    const app = coldStart(FULL_SAVE, (c) => {
      c.failReads["mm-store-owned"] = 1;
    });
    await settle();

    expect(app.usePlayerStore.persist.hasHydrated()).toBe(true);
    expect(app.useStoreStore.persist.hasHydrated()).toBe(false);
    expect(writesTo(app, "mm-store-owned")).toEqual([]);
    expect(app.ctl.data.get("mm-store-owned")).toBe(STORE_SAVE);

    // Recovery passes are cross-store writers too; they must wait.
    app.purchases.recoverUnsettledPurchases();
    app.grants.recoverUnsettledGrants();
    await settle();
    expect(writesTo(app, "mm-store-owned")).toEqual([]);
  });

  it("does not decay or re-stamp an unread pet save", async () => {
    const app = coldStart(FULL_SAVE, (c) => {
      c.failReads["mm-pet"] = 1;
    });
    await settle();

    app.usePetStore.getState().applyDecay();
    await settle();

    expect(app.usePetStore.persist.hasHydrated()).toBe(false);
    expect(writesTo(app, "mm-pet")).toEqual([]);
    expect(app.ctl.data.get("mm-pet")).toBe(PET_SAVE);
  });

  it("holds the player's other saves still while the player save is unread", async () => {
    // Pet and shop follow-ups that need to know the chosen monster wait for
    // the player save; they must not guess Nilly from the default.
    const app = coldStart(FULL_SAVE, (c) => {
      c.failReads["mm-player"] = 1;
    });
    await settle();

    const pet = JSON.parse(app.ctl.data.get("mm-pet")!);
    expect(pet.state.byMonster.luna.evolutionStage).toBe("teen");
    expect(pet.state.byMonster.luna.totalPointsEarned).toBe(380);
    const shop = JSON.parse(app.ctl.data.get("mm-store-owned")!);
    expect(
      shop.state.byMonster.luna.owned["luna-plant-black-rose"],
    ).toBeTruthy();
  });
});

describe("retry after a temporary failure", () => {
  it("restores exactly what was saved, monster choice included", async () => {
    const app = coldStart(FULL_SAVE, (c) => {
      c.failReads["mm-player"] = 1;
    });
    await settle();
    // Something acted on the stand-in defaults before the retry.
    app.usePlayerStore.getState().selectMonster("nilly");

    await retryUnloaded(app);

    expect(allLoaded(app)).toBe(true);
    expect(app.health.saveReadStatus("mm-player")).toBe("ready");
    const player = app.usePlayerStore.getState();
    expect(player.selectedMonster).toBe("luna");
    expect(player.monsterName).toBe("Moth");
    expect(player.hasCompletedOnboarding).toBe(true);
    expect(player.totalPoints - player.spentPoints).toBe(375);
    expect(player.activeDaysCount).toBe(9);
    expect(app.usePetStore.getState().byMonster.luna.evolutionStage).toBe(
      "teen",
    );
    expect(app.usePetStore.getState().byMonster.luna.totalPointsEarned).toBe(
      380,
    );
    expect(
      app.useStoreStore.getState().byMonster.luna.placed[
        "luna-plant-black-rose"
      ],
    ).toBe(true);
  });

  it("restores the inventory after the shop save fails once", async () => {
    const app = coldStart(FULL_SAVE, (c) => {
      c.failReads["mm-store-owned"] = 1;
    });
    await settle();

    await retryUnloaded(app);

    expect(app.useStoreStore.persist.hasHydrated()).toBe(true);
    const luna = app.useStoreStore.getState().byMonster.luna;
    expect(luna.owned["luna-plant-black-rose"].quantity).toBe(1);
    expect(luna.placed["luna-plant-black-rose"]).toBe(true);
    // And it saves normally again once read.
    const saved = JSON.parse(app.ctl.data.get("mm-store-owned")!);
    expect(
      saved.state.byMonster.luna.owned["luna-plant-black-rose"],
    ).toBeTruthy();
  });

  it("survives repeated failures and still restores on the read that works", async () => {
    const app = coldStart(FULL_SAVE, (c) => {
      c.failReads["mm-player"] = 3;
    });
    await settle();

    await retryUnloaded(app); // 2nd failure
    expect(app.health.saveReadStatus("mm-player")).toBe("failed");
    await retryUnloaded(app); // 3rd failure
    expect(app.health.saveReadStatus("mm-player")).toBe("failed");
    expect(app.usePlayerStore.persist.hasHydrated()).toBe(false);
    expect(app.ctl.data.get("mm-player")).toBe(PLAYER_SAVE);
    expect(writesTo(app, "mm-player")).toEqual([]);

    await retryUnloaded(app); // works
    expect(app.usePlayerStore.persist.hasHydrated()).toBe(true);
    expect(app.usePlayerStore.getState().selectedMonster).toBe("luna");
  });

  it("finishes a reserved reward exactly once after the retry", async () => {
    const GRANT = {
      id: "2026-12-02:wash-dishes",
      taskId: "wash-dishes",
      label: "Wash the dishes",
      category: "kitchen",
      pointValue: 20,
      earnedDate: "2026-12-02",
      hasPhoto: false,
      rewardInfo: { basePoints: 20, pointsMultiplier: 1, finalPoints: 20 },
      claimedAt: NOW,
      countsTowardActivity: true,
    };
    const tasks = JSON.parse(TASKS_SAVE);
    tasks.state.unsettledGrants = [GRANT];
    const app = coldStart(
      { ...FULL_SAVE, "mm-tasks": JSON.stringify(tasks) },
      (c) => {
        c.failReads["mm-player"] = 1;
      },
    );
    app.grants.subscribeUnsettledGrantRecovery();
    await settle();

    // Nothing paid while the player save is unread.
    expect(app.useTasksStore.getState().unsettledGrants).toHaveLength(1);
    expect(writesTo(app, "mm-player")).toEqual([]);

    await retryUnloaded(app);

    const player = app.usePlayerStore.getState();
    expect(player.totalPoints).toBe(440);
    expect(player.appliedRewardGrants[GRANT.id]).toBeTruthy();
    expect(app.useTasksStore.getState().unsettledGrants).toHaveLength(0);

    // A second pass (foreground, next launch) pays nothing more.
    app.grants.recoverUnsettledGrants();
    await settle();
    expect(app.usePlayerStore.getState().totalPoints).toBe(440);
    expect(JSON.parse(app.ctl.data.get("mm-player")!).state.totalPoints).toBe(
      440,
    );
  });

  it("hands over a charged-but-ungranted purchase exactly once after the retry", async () => {
    const player = JSON.parse(PLAYER_SAVE);
    player.state.spentPoints = 65;
    player.state.appliedPurchases = {
      "p-1": {
        charged: true,
        itemId: "luna-food-elderberry-tonic",
        price: 20,
        autoConsume: false,
        monsterId: "luna",
      },
    };
    const app = coldStart(
      { ...FULL_SAVE, "mm-player": JSON.stringify(player) },
      (c) => {
        c.failReads["mm-store-owned"] = 1;
      },
    );
    app.purchases.subscribeUnsettledPurchaseRecovery();
    await settle();

    expect(writesTo(app, "mm-store-owned")).toEqual([]);

    await retryUnloaded(app);

    const luna = app.useStoreStore.getState().byMonster.luna;
    expect(luna.owned["luna-food-elderberry-tonic"].quantity).toBe(1);
    expect(luna.owned["luna-plant-black-rose"].quantity).toBe(1);
    // Recovery never charges again.
    expect(app.usePlayerStore.getState().spentPoints).toBe(65);

    app.purchases.recoverUnsettledPurchases();
    await settle();
    expect(
      app.useStoreStore.getState().byMonster.luna.owned[
        "luna-food-elderberry-tonic"
      ].quantity,
    ).toBe(1);
    expect(app.usePlayerStore.getState().spentPoints).toBe(65);
  });
});

describe("damaged saves", () => {
  const TRUNCATED = '{"state":{"totalPoints":420,"spentPo';

  it("copies damaged JSON aside before anything replaces it", async () => {
    const app = coldStart({ ...FULL_SAVE, "mm-player": TRUNCATED });
    await settle();

    expect(app.ctl.data.get("mm-player:corrupt")).toBe(TRUNCATED);
    const calls: unknown[][] = app.AsyncStorage.setItem.mock.calls;
    const backupAt = calls.findIndex((c) => c[0] === "mm-player:corrupt");
    const firstWrite = calls.findIndex((c) => c[0] === "mm-player");
    expect(backupAt).toBeGreaterThanOrEqual(0);
    if (firstWrite !== -1) expect(backupAt).toBeLessThan(firstWrite);
    // Then it starts fresh, as before.
    expect(app.usePlayerStore.persist.hasHydrated()).toBe(true);
    expect(app.usePlayerStore.getState().hasCompletedOnboarding).toBe(false);
  });

  it("keeps the damaged original when the copy cannot be made, and recovers once it can", async () => {
    const app = coldStart({ ...FULL_SAVE, "mm-player": TRUNCATED }, (c) => {
      c.failWrites.add("mm-player:corrupt");
    });
    await settle();

    expect(app.usePlayerStore.persist.hasHydrated()).toBe(false);
    expect(app.health.saveReadStatus("mm-player")).toBe("failed");
    expect(app.ctl.data.get("mm-player")).toBe(TRUNCATED);
    expect(app.ctl.data.has("mm-player:corrupt")).toBe(false);
    expect(writesTo(app, "mm-player")).toEqual([]);

    app.ctl.failWrites.delete("mm-player:corrupt");
    await retryUnloaded(app);

    expect(app.ctl.data.get("mm-player:corrupt")).toBe(TRUNCATED);
    expect(app.usePlayerStore.persist.hasHydrated()).toBe(true);
  });
});

describe("stale reads", () => {
  it("ignores the answer of an abandoned read once a retry has started", async () => {
    const health = coldStart({}).health;
    const first = health.beginSaveRead("mm-x");
    const second = health.beginSaveRead("mm-x");
    health.settleSaveRead("mm-x", first, "failed");
    expect(health.saveReadStatus("mm-x")).toBe("reading");
    expect(health.canWriteSave("mm-x")).toBe(false);
    health.settleSaveRead("mm-x", second, "ready");
    expect(health.canWriteSave("mm-x")).toBe(true);
  });
});
