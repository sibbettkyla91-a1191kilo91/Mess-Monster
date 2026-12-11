/**
 * Receipt retention, writer side (C5 of the approved design). DISABLED:
 * `RETENTION_PASS_ENABLED` is false and must stay false until every V2-06
 * condition is met and independently reviewed (see receipt-retention.ts).
 * With the flag off, `subscribeRetentionPass` subscribes to nothing and
 * `runRetentionPass` returns before reading anything, so behaviour is
 * identical to C4. Tests enable it through `enableRetentionPassForTests`,
 * which refuses outside Jest.
 *
 * Once per cold start, after every save was read cleanly:
 *   1. run the four recovery passes (idempotent; removes any dependence on
 *      hydration-listener order);
 *   2. for each receipt id of the grant, purchase and feed families, decide
 *      from this launch's disk view (Vₗ) AND live memory:
 *        delete — every present record is a retired stub in both, no intent
 *                 names it, and (grants) no claimable source has the id;
 *        retire — settled in both, old enough, no intent, not quarantined,
 *                 not excluded: every present record becomes `{retired:true}`;
 *   3. apply at most one set() per save.
 * Milestones and permanent-item purchases are never touched. A grant
 * missing an unconditional receipt (tasks history, player points, pet
 * tracked and cared) is quarantined: kept, counted, never retired.
 *
 * Safety does not depend on write order or success (design §7.1, v2 §4.3):
 * a stub never un-retires, deletion waits until every present side is a
 * stub on disk, and the C4 reader treats any stub as settled.
 */
import { localDayString } from "@/utils/local-day";

import { launchRecord } from "./launch-view";
import { recoverUnsettledMilestones } from "./progression-milestones";
import {
  isRetiredStub,
  oldEnoughToRetire,
  RETENTION_PASS_ENABLED,
} from "./receipt-retention";
import {
  isFeedInFlight,
  recoverUnsettledFeeds,
} from "./recover-unsettled-feeds";
import { recoverUnsettledGrants } from "./recover-unsettled-grants";
import {
  isPurchaseInFlight,
  recoverUnsettledPurchases,
} from "./recover-unsettled-purchases";
import { canWriteSave, saveReadStatus } from "./persist-health";
import { isRecord } from "./safe-persist";
import { STORE_ITEMS } from "./store-items";
import { nextTransactionSeq } from "./transaction-id";
import { usePetStore } from "./use-pet-store";
import { usePlayerStore } from "./use-player-store";
import { useStoreStore } from "./use-store-store";
import { useTasksStore } from "./use-tasks-store";

type SaveName = "mm-tasks" | "mm-player" | "mm-pet" | "mm-store-owned";
type Family = "grant" | "purchase" | "feed";
type State = Record<string, unknown>;

interface Save {
  name: SaveName;
  store: () => any;
}

const SAVES: Save[] = [
  { name: "mm-tasks", store: () => useTasksStore },
  { name: "mm-player", store: () => usePlayerStore },
  { name: "mm-pet", store: () => usePetStore },
  { name: "mm-store-owned", store: () => useStoreStore },
];

interface Side {
  save: SaveName;
  key: string;
}

const SIDES: Record<Family, Side[]> = {
  grant: [
    { save: "mm-tasks", key: "appliedRewardGrants" },
    { save: "mm-player", key: "appliedRewardGrants" },
    { save: "mm-pet", key: "appliedRewardGrants" },
    { save: "mm-store-owned", key: "appliedRewardGrants" },
  ],
  purchase: [
    { save: "mm-store-owned", key: "appliedPurchases" },
    { save: "mm-player", key: "appliedPurchases" },
    { save: "mm-pet", key: "appliedPurchases" },
  ],
  feed: [
    { save: "mm-store-owned", key: "appliedFeeds" },
    { save: "mm-pet", key: "appliedFeeds" },
  ],
};

export type RetentionSkipReason =
  | "disabled"
  | "already-ran"
  | "not-hydrated"
  | "save-not-ready"
  | "read-not-clean"
  | "migrated"
  | "no-view"
  | "ids-unavailable"
  | "in-flight";

export interface RetentionResult {
  ran: boolean;
  skipped?: RetentionSkipReason;
  retired: Record<Family, number>;
  deleted: Record<Family, number>;
  /** Grants missing an unconditional receipt: kept as evidence (§2.5). */
  quarantined: number;
  /** Settled but age unknown or too young, or excluded: kept. */
  kept: number;
}

const zero = (): Record<Family, number> => ({ grant: 0, purchase: 0, feed: 0 });

let ran = false;
let testEnabled = false;

function enabled(): boolean {
  return (
    RETENTION_PASS_ENABLED || (testEnabled && process.env.NODE_ENV === "test")
  );
}

/** Jest only: run the pass while the shipped flag stays false. */
export function enableRetentionPassForTests(on: boolean): void {
  if (process.env.NODE_ENV !== "test") return;
  testEnabled = on;
}

export function resetRetentionPassForTests(): void {
  ran = false;
}

// ─── Views ──────────────────────────────────────────────────────────────────

function mapOf(state: State | undefined, key: string): State {
  const value = state?.[key];
  return isRecord(value) ? value : {};
}

function listOf(state: State | undefined, key: string): unknown[] {
  const value = state?.[key];
  return Array.isArray(value) ? value : [];
}

function idsOf(list: unknown[]): string[] {
  const out: string[] = [];
  for (const item of list) {
    if (isRecord(item) && typeof item.id === "string") out.push(item.id);
  }
  return out;
}

function has(map: State, id: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, id) && map[id] != null;
}

/** Ids that intents or claimable sources name, in one state of all saves. */
function guards(states: Record<SaveName, State | undefined>) {
  const tasks = states["mm-tasks"];
  const store = states["mm-store-owned"];
  const pet = states["mm-pet"];
  const grantIntents = new Set([
    ...idsOf(listOf(tasks, "unsettledGrants")),
    ...idsOf(listOf(pet, "unsettledMilestones")),
  ]);
  const claimable = new Set(idsOf(listOf(tasks, "pendingRewards")));
  const rollDate = tasks?.dailyRollDate;
  for (const [taskId, progress] of Object.entries(
    mapOf(tasks, "taskProgress"),
  )) {
    if (!isRecord(progress) || progress.state !== "reward_ready") continue;
    const info = isRecord(progress.rewardInfo) ? progress.rewardInfo : {};
    if (typeof info.earnId === "string") claimable.add(info.earnId);
    // A legacy source is claimed under (or adopted from) this id.
    if (typeof rollDate === "string") claimable.add(`${rollDate}:${taskId}`);
  }
  return {
    grantIntents,
    claimable,
    purchaseIntents: new Set(idsOf(listOf(store, "unsettledPurchases"))),
    feedIntents: new Set(idsOf(listOf(store, "unsettledFeeds"))),
  };
}

type Guards = ReturnType<typeof guards>;

// ─── Classification ─────────────────────────────────────────────────────────

type Verdict = "retire" | "delete" | "quarantine" | "keep";

function records(
  states: Record<SaveName, State | undefined>,
  family: Family,
  id: string,
): { side: Side; value: unknown }[] {
  return SIDES[family]
    .map((side) => ({ side, value: mapOf(states[side.save], side.key)[id] }))
    .filter(
      ({ side, value }) =>
        has(mapOf(states[side.save], side.key), id) && value != null,
    );
}

function sideValue(
  states: Record<SaveName, State | undefined>,
  save: SaveName,
  key: string,
  id: string,
): unknown {
  const map = mapOf(states[save], key);
  return has(map, id) ? map[id] : undefined;
}

/** A flag that is set, or a stub (settled when it was retired, L1). */
function flagged(value: unknown, ...flags: string[]): boolean {
  if (isRetiredStub(value)) return true;
  return isRecord(value) && flags.every((f) => value[f] === true);
}

function named(g: Guards, family: Family, id: string): boolean {
  if (family === "grant") return g.grantIntents.has(id) || g.claimable.has(id);
  if (family === "purchase") return g.purchaseIntents.has(id);
  return g.feedIntents.has(id);
}

function settled(
  states: Record<SaveName, State | undefined>,
  family: Family,
  id: string,
): Verdict {
  const v = (save: SaveName, key: string) => sideValue(states, save, key, id);
  if (family === "grant") {
    // Milestone payouts share these maps; they are never retired.
    if (id.includes(":milestone:")) return "keep";
    const tasks = v("mm-tasks", "appliedRewardGrants");
    if (tasks === undefined) return "keep"; // not known to be a grant
    const ok =
      flagged(tasks, "history") &&
      flagged(v("mm-player", "appliedRewardGrants"), "points") &&
      flagged(v("mm-pet", "appliedRewardGrants"), "tracked", "cared");
    return ok ? "retire" : "quarantine";
  }
  if (family === "purchase") {
    const store = v("mm-store-owned", "appliedPurchases");
    if (!flagged(store, "granted")) return "keep";
    // Only repeatable items: a permanent item's receipt restores ownership
    // after a damaged shop save (D1). Unknown item ⇒ keep. Any stub already
    // proves the item was checked when the id was first retired (L1), so a
    // partly retired purchase finishes even though its itemId is gone.
    const player = v("mm-player", "appliedPurchases");
    const pet = v("mm-pet", "appliedPurchases");
    if (![store, player, pet].some(isRetiredStub)) {
      const itemId = isRecord(player) ? player.itemId : undefined;
      const item = STORE_ITEMS.find((i) => i.id === itemId);
      if (!item?.repeatable) return "keep";
    }
    return "retire";
  }
  const store = v("mm-store-owned", "appliedFeeds");
  const pet = v("mm-pet", "appliedFeeds");
  if (!flagged(store, "consumed")) return "keep";
  if (isRetiredStub(store) || isRetiredStub(pet)) return "retire";
  const itemId =
    (isRecord(store) && store.itemId) || (isRecord(pet) && pet.itemId) || "";
  const monsterId =
    (isRecord(store) && store.monsterId) || (isRecord(pet) && pet.monsterId);
  if (!monsterId) return "keep"; // never settled (design §6.1)
  return flagged(pet, "fed") || !itemId ? "retire" : "keep";
}

function classify(
  view: Record<SaveName, State | undefined>,
  live: Record<SaveName, State | undefined>,
  gView: Guards,
  gLive: Guards,
  family: Family,
  id: string,
  now: number,
  nextSeq: number | null,
): Verdict {
  if (named(gView, family, id) || named(gLive, family, id)) return "keep";
  const inView = records(view, family, id);
  const inLive = records(live, family, id);
  if (inView.length === 0 || inLive.length === 0) return "keep";
  const allStub = (rs: { value: unknown }[]) =>
    rs.every((r) => isRetiredStub(r.value));
  if (allStub(inView) && allStub(inLive)) return "delete";
  // A side gone while another is original cannot follow from this pass
  // (L3); leave such an id alone.
  if (inView.length !== inLive.length) return "keep";
  const v = settled(view, family, id);
  const l = settled(live, family, id);
  if (v === "quarantine" || l === "quarantine") return "quarantine";
  if (v !== "retire" || l !== "retire") return "keep";
  // Partly retired already: it was old enough when first retired.
  if (inView.some((r) => isRetiredStub(r.value))) return "retire";
  const at = sideValue(view, "mm-tasks", "appliedRewardGrants", id);
  return oldEnoughToRetire(family, id, now, {
    grantHistoryAt: isRecord(at) ? at.at : undefined,
    nextSeq,
  })
    ? "retire"
    : "keep";
}

// ─── The pass ───────────────────────────────────────────────────────────────

function preconditions(): RetentionSkipReason | null {
  for (const { name, store } of SAVES) {
    if (!store().persist.hasHydrated()) return "not-hydrated";
    if (saveReadStatus(name) !== "ready" || !canWriteSave(name)) {
      return "save-not-ready";
    }
  }
  for (const { name, store } of SAVES) {
    const record = launchRecord(name);
    if (record?.outcome !== "parsed" && record?.outcome !== "absent") {
      return "read-not-clean";
    }
    if (record.migrated || record.migrationFellBack) return "migrated";
    if (
      record.outcome === "parsed" &&
      record.persistedVersion !== store().persist.getOptions().version
    ) {
      return "migrated";
    }
    if (!record.view) return "no-view";
  }
  if (isFeedInFlight() || isPurchaseInFlight()) return "in-flight";
  if (nextTransactionSeq() === null) return "ids-unavailable";
  return null;
}

export function runRetentionPass(now: number = Date.now()): RetentionResult {
  const result: RetentionResult = {
    ran: false,
    retired: zero(),
    deleted: zero(),
    quarantined: 0,
    kept: 0,
  };
  if (!enabled()) return { ...result, skipped: "disabled" };
  if (ran) return { ...result, skipped: "already-ran" };
  const blocked = preconditions();
  if (blocked) return { ...result, skipped: blocked };
  ran = true;

  recoverUnsettledGrants();
  recoverUnsettledPurchases();
  recoverUnsettledFeeds();
  recoverUnsettledMilestones();

  const view = {} as Record<SaveName, State | undefined>;
  const live = {} as Record<SaveName, State | undefined>;
  for (const { name, store } of SAVES) {
    view[name] = launchRecord(name)?.view as State | undefined;
    live[name] = store().getState() as State;
  }
  const gView = guards(view);
  const gLive = guards(live);
  const nextSeq = nextTransactionSeq();
  // Re-checked after recovery: the preconditions still hold.
  if (preconditions() || nextSeq === null) {
    return { ...result, skipped: preconditions() ?? "ids-unavailable" };
  }

  const changes = new Map<string, Map<string, "retire" | "delete">>();
  for (const family of Object.keys(SIDES) as Family[]) {
    const ids = new Set<string>();
    for (const side of SIDES[family]) {
      for (const id of Object.keys(mapOf(view[side.save], side.key)))
        ids.add(id);
    }
    for (const id of ids) {
      const verdict = classify(
        view,
        live,
        gView,
        gLive,
        family,
        id,
        now,
        nextSeq,
      );
      if (verdict === "quarantine") result.quarantined += 1;
      if (verdict === "keep") result.kept += 1;
      if (verdict !== "retire" && verdict !== "delete") continue;
      if (verdict === "retire") result.retired[family] += 1;
      else result.deleted[family] += 1;
      for (const side of SIDES[family]) {
        const k = `${side.save}\u0000${side.key}`;
        const perMap = changes.get(k) ?? new Map();
        perMap.set(id, verdict);
        changes.set(k, perMap);
      }
    }
  }

  for (const { name, store } of SAVES) {
    const patch: State = {};
    const state = store().getState() as State;
    for (const [k, perMap] of changes) {
      const [save, key] = k.split("\u0000");
      if (save !== name) continue;
      const map = { ...mapOf(state, key) };
      let changed = false;
      for (const [id, verdict] of perMap) {
        if (!has(map, id)) continue;
        if (verdict === "delete") {
          delete map[id];
          changed = true;
        } else if (!isRetiredStub(map[id])) {
          map[id] = { retired: true };
          changed = true;
        }
      }
      if (changed) patch[key] = map;
    }
    if (Object.keys(patch).length > 0) store().setState(patch);
  }

  result.ran = true;
  if (__DEV__) {
    console.info("[retention]", localDayString(), JSON.stringify(result));
  }
  return result;
}

/**
 * Run the pass once, when all four saves have hydrated. With the flag off
 * this subscribes to nothing.
 */
export function subscribeRetentionPass(): () => void {
  if (!enabled()) return () => {};
  const unsubs: (() => void)[] = [];
  let finished = false;
  const onReady = () => {
    if (finished) return;
    if (!SAVES.every(({ store }) => store().persist.hasHydrated())) return;
    finished = true;
    while (unsubs.length > 0) unsubs.pop()?.();
    runRetentionPass();
  };
  for (const { store } of SAVES) {
    if (!store().persist.hasHydrated()) {
      unsubs.push(store().persist.onFinishHydration(onReady));
    }
  }
  onReady();
  return () => {
    finished = true;
    while (unsubs.length > 0) unsubs.pop()?.();
  };
}
