import { localDayString } from "@/utils/local-day";
import {
  DurableStore,
  isAwaitingDurability,
  retryDurableWrites,
  settleWhenDurable,
} from "./durable-intent";
import { settleMilestonesForSelected } from "./progression-milestones";
import {
  hasRetiredGrantStub,
  reportRetentionAnomaly,
} from "./receipt-retention";
import { assignLegacyPetToSelectedMonster, usePetStore } from "./use-pet-store";
import { usePlayerStore } from "./use-player-store";
import {
  assignLegacyInventoryToSelectedMonster,
  useStoreStore,
} from "./use-store-store";
import { UnsettledRewardGrant, useTasksStore } from "./use-tasks-store";

const STREAK_MILESTONE_BONUS = 50;

const PLAYER_SAVE: DurableStore = {
  name: "mm-player",
  rewrite: () => usePlayerStore.setState({}),
};
const PET_SAVE: DurableStore = {
  name: "mm-pet",
  rewrite: () => usePetStore.setState({}),
};
const SHOP_SAVE: DurableStore = {
  name: "mm-store-owned",
  rewrite: () => useStoreStore.setState({}),
};

function grantKey(id: string): string {
  return `grant:${id}`;
}

function storesHydrated(): boolean {
  return (
    useTasksStore.persist.hasHydrated() &&
    usePlayerStore.persist.hasHydrated() &&
    usePetStore.persist.hasHydrated() &&
    useStoreStore.persist.hasHydrated()
  );
}

/**
 * Grant-aware streak bonus. The +50 lives on the player store with a
 * grant-specific receipt; the pet milestone list is updated after, in the
 * same pet set() as a grant-scoped streakMilestone receipt. Recovery must
 * not call checkStreakMilestones(), which awards the bonus with no receipt.
 * A stale countsTowardActivity grant whose earnedDate is not today must not
 * mint a new bonus — unless this grant already has an in-flight pet
 * streakMilestone receipt, in which case the +50 must still be completed.
 */
function applyGrantStreakMilestone(grant: UnsettledRewardGrant): void {
  const player = usePlayerStore.getState();
  const pet = usePetStore.getState();
  const alreadyPaid = !!player.appliedRewardGrants[grant.id]?.streak;
  const petHit = pet.appliedRewardGrants[grant.id]?.streakMilestone;
  const liveHit =
    grant.countsTowardActivity && grant.earnedDate === localDayString()
      ? pet.unclaimedStreakMilestone()
      : undefined;
  const hit = petHit ?? liveHit;

  if (!alreadyPaid) {
    if (hit == null) return;
    player.applyRewardGrantStreakBonus(grant.id, STREAK_MILESTONE_BONUS);
  }

  const toRecord = hit ?? pet.unclaimedStreakMilestone();
  if (toRecord != null) {
    usePetStore.getState().applyRewardGrantStreakMilestone(grant.id, toRecord);
  }
}

function applyOneGrant(grant: UnsettledRewardGrant): void {
  const player = usePlayerStore.getState();
  const pet = usePetStore.getState();
  const tasks = useTasksStore.getState();

  // 1. player points
  player.applyRewardGrantPoints(grant.id, grant.rewardInfo.finalPoints);
  // 2. pet tracking / evolution
  pet.applyRewardGrantTracked(
    grant.id,
    grant.rewardInfo.finalPoints,
    grant.category,
  );
  // 3. task history
  tasks.applyRewardGrantHistory(grant);
  // 4. activity for a claim that still belongs to today
  if (grant.countsTowardActivity) {
    player.applyRewardGrantActivity(grant.id, grant.earnedDate);
  }
  // 5. streak bonus: player +50 + receipt, then pet milestone
  applyGrantStreakMilestone(grant);
  // 6. pet care
  usePetStore.getState().applyRewardGrantCared(grant.id);
  // 7. free snack, only when this roll recorded a catalog id (claim-time grant)
  if (grant.rewardInfo.freeItemId) {
    useStoreStore
      .getState()
      .applyRewardGrantFreeItem(grant.id, grant.rewardInfo.freeItemId);
  }
  // 8. drop the intent only once every store holding one of its effects has
  //    really saved them (C1). Points, activity and the streak bonus live on
  //    player; tracking, care and the streak milestone on pet; the gift on
  //    the shop. History is in the tasks store itself, in the same snapshot
  //    as the intent, so it needs no wait.
  const stores = [PLAYER_SAVE, PET_SAVE];
  if (grant.rewardInfo.freeItemId) stores.push(SHOP_SAVE);
  settleWhenDurable(grantKey(grant.id), stores, () =>
    useTasksStore.getState().clearUnsettledGrant(grant.id),
  );
  // 9. progression: the tracked points above may have crossed a level. The
  //    milestone payout has its own intent + receipts (see
  //    progression-milestones.ts), so it is not part of this grant's
  //    receipt set and re-running it is a no-op.
  settleMilestonesForSelected();
}

/**
 * Finish applying any reserved reward grants. No-op until tasks, player,
 * pet, and store have rehydrated, and no-op per-effect where a receipt
 * already exists.
 * Safe to call from the live claim path and from cold-start recovery.
 */
export function recoverUnsettledGrants(): void {
  if (!storesHydrated()) return;
  assignLegacyPetToSelectedMonster();
  assignLegacyInventoryToSelectedMonster();
  const grants = useTasksStore.getState().unsettledGrants;
  for (const grant of grants) {
    // Already applied this session and waiting for its saves: applying again
    // would be a no-op at best. Its stuck saves are retried below instead.
    if (isAwaitingDurability(grantKey(grant.id))) continue;
    // An intent naming a retired id (receipt retention) is an anomaly:
    // kept, never applied, reported.
    if (hasRetiredGrantStub(grant.id)) {
      reportRetentionAnomaly("grant", grant.id);
      continue;
    }
    applyOneGrant(grant);
  }
  retryDurableWrites();
}

/**
 * Run recoverUnsettledGrants once all four persisted stores have hydrated,
 * regardless of which store finishes first. Cleans up the hydration
 * listeners after the first successful pass.
 */
export function subscribeUnsettledGrantRecovery(): () => void {
  const unsubs: Array<() => void> = [];
  let finished = false;

  const onReady = () => {
    if (finished) return;
    if (!storesHydrated()) return;
    finished = true;
    while (unsubs.length > 0) unsubs.pop()?.();
    recoverUnsettledGrants();
  };

  if (!useTasksStore.persist.hasHydrated()) {
    unsubs.push(useTasksStore.persist.onFinishHydration(onReady));
  }
  if (!usePlayerStore.persist.hasHydrated()) {
    unsubs.push(usePlayerStore.persist.onFinishHydration(onReady));
  }
  if (!usePetStore.persist.hasHydrated()) {
    unsubs.push(usePetStore.persist.onFinishHydration(onReady));
  }
  if (!useStoreStore.persist.hasHydrated()) {
    unsubs.push(useStoreStore.persist.onFinishHydration(onReady));
  }

  onReady();

  return () => {
    finished = true;
    while (unsubs.length > 0) unsubs.pop()?.();
  };
}
