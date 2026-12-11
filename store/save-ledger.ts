/**
 * Which saves have really reached the phone — without trusting the order in
 * which the phone answers, or in which it physically applies writes.
 *
 * Facts relied on (see package 16 §2 for the source evidence):
 *   F1  Every write is a whole snapshot of the store, taken synchronously at
 *       issue (zustand persist → safe-persist setItem, before any await).
 *   F2  A write's answer arrives only after the phone finished with it:
 *       success = applied; failure = not applied. A skipped write was never
 *       sent.
 * Not relied on: that two overlapping writes are applied in issue order.
 *
 * Proof rule. A successful write S proves the save holds S-or-newer when
 * every write that was still in flight at the moment S was issued (its
 * "overlap") has since answered failure/skipped. Writes that answered before
 * S was issued finished before S was even sent; writes issued after S are
 * newer snapshots. If any overlapping write SUCCEEDED, it may have been
 * applied after S (C1-R01): S proves nothing.
 *
 * A change is durable once a proven write was issued at or after it.
 *
 * When the save goes quiet (nothing in flight) and a wait is still not
 * proven although a successful write at/after its target exists, one fresh
 * snapshot is issued automatically — it overlaps nothing, so its success
 * proves the save. At most once per wait per save; after that (and after
 * plain failures) re-saves come only from the recovery passes. No timers,
 * no loops.
 *
 * A new read of a save (hydration, retry, damaged-save reset) or a remove
 * starts a new epoch and cancels every wait on it: memory is about to be
 * replaced from disk, so no snapshot may vouch for the old memory. A write
 * still in flight from before the read stays in the overlap of later writes,
 * so it can never let a post-read snapshot prove a save it may overwrite.
 *
 * No zustand here on purpose: this sits underneath every persisted store,
 * like persist-health. Design and proof: review packages 15 and 16.
 */

export type WriteOutcome = "ok" | "failed" | "skipped";

interface WriteRecord {
  /** Writes in flight when this one was issued, not yet answered. */
  overlap: Set<number>;
  /** An overlapping write succeeded: this one proves nothing. */
  poisoned: boolean;
  /** This write itself answered success. */
  ok: boolean;
  settled: boolean;
}

interface SaveLedger {
  lastIssued: number;
  /** Highest write number that answered success (proven or not). */
  maxOk: number;
  /** Highest write number that proves the save. */
  maxProven: number;
  /** Writes in flight, and settled-ok writes still waiting on their overlap. */
  records: Map<number, WriteRecord>;
  pending: Set<number>;
  epoch: number;
  epochStart: number;
}

export interface DurableTarget {
  name: string;
  seq: number;
  epoch: number;
}

export type DurableResult = "durable" | "cancelled";

interface Waiter {
  targets: DurableTarget[];
  done: (result: DurableResult) => void;
  rewriters: Record<string, () => void>;
  /** Saves for which this wait already used its one automatic fresh write. */
  autoUsed: Set<string>;
}

const ledgers = new Map<string, SaveLedger>();
const waiters = new Set<Waiter>();

function ledger(name: string): SaveLedger {
  let l = ledgers.get(name);
  if (!l) {
    l = {
      lastIssued: 0,
      maxOk: 0,
      maxProven: 0,
      records: new Map(),
      pending: new Set(),
      epoch: 0,
      epochStart: 0,
    };
    ledgers.set(name, l);
  }
  return l;
}

export function noteWriteIssued(name: string): number {
  const l = ledger(name);
  l.lastIssued += 1;
  const seq = l.lastIssued;
  l.records.set(seq, {
    overlap: new Set(l.pending),
    poisoned: false,
    ok: false,
    settled: false,
  });
  l.pending.add(seq);
  return seq;
}

function prove(l: SaveLedger, seq: number, r: WriteRecord): void {
  if (r.settled && r.ok && !r.poisoned && r.overlap.size === 0) {
    if (seq > l.maxProven) l.maxProven = seq;
    l.records.delete(seq);
  } else if (r.settled && (!r.ok || r.poisoned)) {
    l.records.delete(seq);
  }
}

export function noteWriteSettled(
  name: string,
  seq: number,
  outcome: WriteOutcome,
): void {
  const l = ledger(name);
  if (!l.pending.delete(seq)) return;
  const r = l.records.get(seq);
  if (r) {
    r.settled = true;
    r.ok = outcome === "ok";
  }
  if (outcome === "ok" && seq > l.maxOk) l.maxOk = seq;
  // Every later write that overlapped this one: a success poisons it, a
  // failure or skip releases it.
  for (const [other, rec] of l.records) {
    if (!rec.overlap.delete(seq)) continue;
    if (outcome === "ok") rec.poisoned = true;
    prove(l, other, rec);
  }
  if (r) prove(l, seq, r);
  checkWaiters(name);
}

export function noteSaveReadStarted(name: string): void {
  const l = ledger(name);
  l.epoch += 1;
  l.epochStart = l.lastIssued;
  checkWaiters(name);
}

function targetFor(name: string): DurableTarget {
  const l = ledger(name);
  const seq = l.lastIssued > l.epochStart ? l.lastIssued : l.lastIssued + 1;
  return { name, seq, epoch: l.epoch };
}

function isDurable(t: DurableTarget): boolean {
  return ledger(t.name).maxProven >= t.seq;
}

function isCancelled(t: DurableTarget): boolean {
  return ledger(t.name).epoch !== t.epoch;
}

/**
 * Nothing in flight for this save and the wait is not proven: a fresh
 * snapshot now overlaps nothing, so its success would prove it.
 */
export function needsRewrite(t: DurableTarget): boolean {
  if (isCancelled(t) || isDurable(t)) return false;
  return ledger(t.name).pending.size === 0;
}

function evaluate(w: Waiter): DurableResult | null {
  if (w.targets.some(isCancelled)) return "cancelled";
  if (w.targets.every(isDurable)) return "durable";
  return null;
}

function checkWaiters(name: string): void {
  const fresh = new Map<string, () => void>();
  for (const w of [...waiters]) {
    if (!w.targets.some((t) => t.name === name)) continue;
    const result = evaluate(w);
    if (result != null) {
      waiters.delete(w);
      w.done(result);
      continue;
    }
    // Quiet, a success exists at/after the target, but none proves it: the
    // overlap may have been applied out of order. One fresh snapshot.
    for (const t of w.targets) {
      if (t.name !== name || w.autoUsed.has(name)) continue;
      const rewrite = w.rewriters[name];
      if (!rewrite || !needsRewrite(t)) continue;
      if (ledger(name).maxOk < t.seq) continue; // plain failure: triggers only
      w.autoUsed.add(name);
      fresh.set(name, rewrite);
    }
  }
  for (const rewrite of fresh.values()) rewrite();
}

export function whenDurable(
  names: readonly string[],
  done: (result: DurableResult) => void,
  rewriters: Record<string, () => void> = {},
): { targets: DurableTarget[]; cancel: () => void } {
  const targets = names.map(targetFor);
  const waiter: Waiter = { targets, done, rewriters, autoUsed: new Set() };
  waiters.add(waiter);
  queueMicrotask(() => {
    if (!waiters.has(waiter)) return;
    const result = evaluate(waiter);
    if (result == null) return;
    waiters.delete(waiter);
    done(result);
  });
  return {
    targets,
    cancel: () => {
      waiters.delete(waiter);
    },
  };
}

/** Test-only view of the open waits, for the cleanup assertions. */
export function openWaitCount(): number {
  return waiters.size;
}

/** Test-only: ledger bookkeeping size, for the growth check. */
export function recordCount(name: string): number {
  return ledger(name).records.size;
}
