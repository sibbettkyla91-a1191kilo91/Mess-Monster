import { MonsterId, resolveMonsterId } from "./monster-id";
import { levelForXp } from "./progression";
import { StoreItem } from "./store-items";
import {
  assignLegacyInventoryToSelectedMonster,
  UnsettledPurchase,
  useStoreStore,
} from "./use-store-store";
import {
  hasRetiredPurchaseStub,
  isRetiredStub,
  reportRetentionAnomaly,
} from "./receipt-retention";
import { allocateTransactionId } from "./transaction-id";
import { usePlayerStore } from "./use-player-store";
import { useTasksStore } from "./use-tasks-store";
import { assignLegacyPetToSelectedMonster, usePetStore } from "./use-pet-store";

/**
 * Shop purchase durability — separate from reward-grant recovery.
 *
 * A. Paid collectible: grant+intent (store) → charge (player) → clear.
 * B. Paid food: grant+intent → charge → clear. Food stays in the selected
 *    monster's bag. Purchase does NOT consume or care.
 * C. Gifted food: not a purchase. Stashed in the bag; never charged or cared.
 * D. Grant durable / charge missing: keep item, do not charge, clear intent.
 * E. Charge durable / grant missing: grant once to the receipt's monster
 *    (or the selected monster), do not charge again, clear.
 * F. Old autoConsume food mid-recovery: do not consume or care. If the
 *    purchase already charged but the snack is still in the bag, it stays
 *    there. If an older build already consumed the snack before care, that
 *    unit is gone and we do not apply the old purchase-care boost.
 * G. Repeated recovery: receipts make every effect a no-op.
 *
 * Recovery never charges. Player-favoring grant-before-charge is preserved.
 * Non-repeatable items are re-checked at the transaction boundary so a
 * second attempt cannot charge after the first grant.
 */

function storesHydrated(): boolean {
  return (
    useTasksStore.persist.hasHydrated() &&
    useStoreStore.persist.hasHydrated() &&
    usePlayerStore.persist.hasHydrated() &&
    usePetStore.persist.hasHydrated()
  );
}

let purchaseInFlight = false;

/** True only inside a live purchase (retention pass precondition). */
export function isPurchaseInFlight(): boolean {
  return purchaseInFlight;
}

/**
 * True when `monster`'s shop sells this item and its progression level
 * (derived from that monster's lifetime points) has reached the unlock.
 * Legacy items with no `monster` field belong to no shop and cannot be
 * bought — they stay usable from the bag, just not re-purchasable.
 */
export function isItemUnlockedFor(item: StoreItem, monster: MonsterId): boolean {
  if (item.monster !== monster) return false;
  if (!item.unlock) return true;
  const xp = usePetStore.getState().byMonster[monster]?.totalPointsEarned ?? 0;
  return levelForXp(xp) >= item.unlock.level;
}

function applyOnePurchase(purchase: UnsettledPurchase): void {
  const store = useStoreStore.getState();
  store.grantPurchase(purchase);
  // Food is inventory now. Never consume or care at purchase time,
  // including leftover autoConsume intents from older builds.
  useStoreStore.getState().clearUnsettledPurchase(purchase.id);
}

function purchasesToRecover(): UnsettledPurchase[] {
  const store = useStoreStore.getState();
  const player = usePlayerStore.getState();
  const byId = new Map<string, UnsettledPurchase>();

  const byIntent = new Set(
    (store.unsettledPurchases ?? []).map((purchase) => purchase.id),
  );
  for (const purchase of store.unsettledPurchases ?? []) {
    // An intent naming a retired id (receipt retention) is an anomaly:
    // kept, never applied, reported.
    if (hasRetiredPurchaseStub(purchase.id)) {
      reportRetentionAnomaly("purchase", purchase.id);
      continue;
    }
    byId.set(purchase.id, purchase);
  }

  for (const [id, receipt] of Object.entries(player.appliedPurchases ?? {})) {
    // A retired player stub never generates a purchase (it has no charge).
    if (!receipt.charged || isRetiredStub(receipt)) continue;
    // Nor does a charge whose id is retired on any other side: the id is
    // settled. This also keeps an anomalous intent skipped above from
    // being rebuilt here from its player receipt.
    if (hasRetiredPurchaseStub(id)) {
      if (byIntent.has(id)) reportRetentionAnomaly("purchase", id);
      continue;
    }
    // A retired store stub counts as granted.
    const granted =
      !!store.appliedPurchases[id]?.granted ||
      isRetiredStub(store.appliedPurchases[id]);
    if (granted) continue;
    if (byId.has(id)) continue;
    byId.set(id, {
      id,
      itemId: receipt.itemId,
      price: receipt.price,
      autoConsume: false,
      monsterId: resolveMonsterId(receipt.monsterId ?? player.selectedMonster),
    });
  }

  return [...byId.values()];
}

export function recoverUnsettledPurchases(): void {
  if (!storesHydrated()) return;
  assignLegacyPetToSelectedMonster();
  assignLegacyInventoryToSelectedMonster();
  if (purchaseInFlight) return;
  for (const purchase of purchasesToRecover()) {
    applyOnePurchase(purchase);
  }
}

export function executePaidShopPurchase(item: StoreItem): boolean {
  if (!storesHydrated()) return false;
  if (purchaseInFlight) return false;
  purchaseInFlight = true;
  try {
    const monsterId = resolveMonsterId(
      usePlayerStore.getState().selectedMonster,
    );
    // A fresh transaction id (C2); none until every save has been read.
    const id = allocateTransactionId("p");
    if (!id) return false;
    const purchase: UnsettledPurchase = {
      id,
      itemId: item.id,
      price: item.price,
      autoConsume: false,
      monsterId,
    };
    const store = useStoreStore.getState();
    const player = usePlayerStore.getState();

    // Shop eligibility, from live state rather than a render closure: the
    // item must be sold in this monster's shop and its level must be reached.
    // Recovery never re-checks these — a grant that already landed stays.
    if (!isItemUnlockedFor(item, monsterId)) {
      return false;
    }

    // Re-check live ownership here, not from a render closure. A second
    // tap after a non-repeatable grant must not create a new charge.
    if (!item.repeatable && store.isOwned(item.id, monsterId)) {
      return false;
    }

    // Affordability is also re-checked from live state. The grant lands
    // before the charge (crash-safety, see above), and chargePurchase
    // refuses silently when the balance is short — so a stale "can afford"
    // from the screen would otherwise hand out the item for free.
    if (player.totalPoints - player.spentPoints < item.price) {
      return false;
    }

    store.grantPurchase(purchase);
    player.chargePurchase(
      purchase.id,
      purchase.itemId,
      purchase.price,
      false,
      monsterId,
    );
    useStoreStore.getState().clearUnsettledPurchase(purchase.id);
    return true;
  } finally {
    purchaseInFlight = false;
  }
}

export function subscribeUnsettledPurchaseRecovery(): () => void {
  const unsubs: (() => void)[] = [];
  let finished = false;

  const onReady = () => {
    if (finished) return;
    if (!storesHydrated()) return;
    finished = true;
    while (unsubs.length > 0) unsubs.pop()?.();
    recoverUnsettledPurchases();
  };

  // Every save storesHydrated() waits for, tasks included: whichever
  // finishes last must trigger the pass.
  if (!useTasksStore.persist.hasHydrated()) {
    unsubs.push(useTasksStore.persist.onFinishHydration(onReady));
  }
  if (!useStoreStore.persist.hasHydrated()) {
    unsubs.push(useStoreStore.persist.onFinishHydration(onReady));
  }
  if (!usePlayerStore.persist.hasHydrated()) {
    unsubs.push(usePlayerStore.persist.onFinishHydration(onReady));
  }
  if (!usePetStore.persist.hasHydrated()) {
    unsubs.push(usePetStore.persist.onFinishHydration(onReady));
  }

  onReady();

  return () => {
    finished = true;
    while (unsubs.length > 0) unsubs.pop()?.();
  };
}
