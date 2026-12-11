/**
 * Drop an intent only after its effects are really saved (C1).
 *
 * A reward grant or milestone payout applies its effects to other stores
 * (player, pet, shop), each with a receipt, and then drops its intent. If the
 * intent is dropped while an effect write has failed, the effect is gone for
 * good on the next launch: nothing is left that says it was owed.
 *
 * settleWhenDurable() therefore waits until every store that holds one of the
 * intent's effects has a successful write issued after the effect (see
 * save-ledger.ts), and only then runs the drop.
 *
 *   - Per-intent guard: an intent already waiting is never scheduled twice.
 *   - A wait cancelled by a re-read of a store (memory replaced from disk)
 *     simply ends; the intent is still there, so the next recovery pass
 *     re-applies whatever the receipts say is missing.
 *   - Retry is bounded and event-driven: retryDurableWrites() re-saves a
 *     store only when every write that could have satisfied a wait has
 *     settled without success, at most once per store per call. It is called
 *     from the recovery passes (claim, cold start, return to foreground);
 *     there are no timers and no loops. Any later successful write of the
 *     same store also satisfies the wait on its own.
 *
 * No zustand imports: callers pass each store's name and a way to re-save it.
 */
import { DurableTarget, needsRewrite, whenDurable } from "./save-ledger";

export interface DurableStore {
  /** The persisted save's name, e.g. "mm-player". */
  name: string;
  /** Issue a fresh whole-state write of that store (store.setState({})). */
  rewrite: () => void;
}

interface InFlight {
  stores: readonly DurableStore[];
  targets: DurableTarget[];
}

const inFlight = new Map<string, InFlight>();

export function isAwaitingDurability(key: string): boolean {
  return inFlight.has(key);
}

/**
 * Run `drop` once every store in `stores` has durably saved what is in memory
 * now. With no stores (nothing was written), drop at once.
 */
export function settleWhenDurable(
  key: string,
  stores: readonly DurableStore[],
  drop: () => void,
): void {
  if (inFlight.has(key)) return;
  if (stores.length === 0) {
    drop();
    return;
  }
  const entry: InFlight = { stores, targets: [] };
  inFlight.set(key, entry);
  const wait = whenDurable(
    stores.map((s) => s.name),
    (result) => {
      if (inFlight.get(key) !== entry) return;
      inFlight.delete(key);
      if (result === "durable") drop();
    },
    // The ledger may issue one fresh snapshot of a store whose overlapping
    // older write could have landed last (C1-R01).
    Object.fromEntries(stores.map((s) => [s.name, s.rewrite])),
  );
  entry.targets = wait.targets;
}

/**
 * Re-save each store that an open wait is stuck on (every write that could
 * satisfy it has failed or been skipped). One write per store per call.
 */
export function retryDurableWrites(): void {
  const due = new Map<string, DurableStore>();
  for (const entry of inFlight.values()) {
    for (const target of entry.targets) {
      if (due.has(target.name) || !needsRewrite(target)) continue;
      const store = entry.stores.find((s) => s.name === target.name);
      if (store) due.set(target.name, store);
    }
  }
  for (const store of due.values()) store.rewrite();
}

/** Test-only: how many intents are waiting. */
export function awaitingDurabilityCount(): number {
  return inFlight.size;
}
