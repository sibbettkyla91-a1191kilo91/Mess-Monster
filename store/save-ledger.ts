/**
 * Which saves have really reached the phone.
 *
 * Every persisted store writes its WHOLE state as one snapshot on every
 * set(), and zustand issues that write synchronously inside set(). So the
 * n-th write of a save contains every change made before it. A change is
 * durable once some write issued at or after it has succeeded — provided no
 * older write is still in flight (an older snapshot landing late would put
 * the save back to a state without the change).
 *
 * The intent-and-receipt pattern relies on this: a reward's intent may only
 * be dropped once the stores holding its effects have durably saved them.
 * Before this ledger, the intent was dropped straight away, and one failed
 * write (a full phone, a disk error) could lose points, pet progress or a
 * gift for good while the intent-clear still landed.
 *
 * Rules (see review package 15 for the proof and the test matrix):
 *   - Each write gets an increasing number per save.
 *   - A write that safe-persist skipped (save not read this session) is NOT
 *     an acknowledgement: nothing reached the phone.
 *   - A failed write is not an acknowledgement. A later successful write of
 *     the same save is, because it is a newer whole snapshot.
 *   - A new read of a save (rehydration) starts a new epoch: memory is about
 *     to be replaced by what is on disk, so every wait on that save is
 *     cancelled rather than acknowledged by a snapshot that may no longer
 *     contain the change. The caller re-applies from its intent.
 *
 * No timers, no polling: waits are re-checked only when a write of the save
 * settles or a read of it starts. No zustand here on purpose: this sits
 * underneath every persisted store, like persist-health.
 */

export type WriteOutcome = "ok" | "failed" | "skipped";

interface SaveLedger {
  /** Number of the most recent write issued (0 = none ever). */
  lastIssued: number;
  /** Highest write number that succeeded. */
  maxOk: number;
  /** Writes issued but not yet settled. */
  pending: Set<number>;
  /** Bumped when a read of this save starts. */
  epoch: number;
  /** lastIssued at the moment the current epoch began. */
  epochStart: number;
}

export interface DurableTarget {
  name: string;
  /** The write that must (or whose successor must) succeed. */
  seq: number;
  epoch: number;
}

export type DurableResult = "durable" | "cancelled";

interface Waiter {
  targets: DurableTarget[];
  done: (result: DurableResult) => void;
}

const ledgers = new Map<string, SaveLedger>();
const waiters = new Set<Waiter>();

function ledger(name: string): SaveLedger {
  let l = ledgers.get(name);
  if (!l) {
    l = {
      lastIssued: 0,
      maxOk: 0,
      pending: new Set(),
      epoch: 0,
      epochStart: 0,
    };
    ledgers.set(name, l);
  }
  return l;
}

/** Called synchronously when a write of `name` is issued. */
export function noteWriteIssued(name: string): number {
  const l = ledger(name);
  l.lastIssued += 1;
  l.pending.add(l.lastIssued);
  return l.lastIssued;
}

/** Called once per issued write, when it is known how it ended. */
export function noteWriteSettled(
  name: string,
  seq: number,
  outcome: WriteOutcome,
): void {
  const l = ledger(name);
  if (!l.pending.delete(seq)) return;
  if (outcome === "ok" && seq > l.maxOk) l.maxOk = seq;
  checkWaiters(name);
}

/** Called when a read of `name` starts (hydration or a retry). */
export function noteSaveReadStarted(name: string): void {
  const l = ledger(name);
  l.epoch += 1;
  l.epochStart = l.lastIssued;
  checkWaiters(name);
}

/**
 * What must succeed for everything currently in memory for `name` to be on
 * disk: the latest write issued this epoch. With no write this epoch yet, the
 * next one (so the caller's retry produces it).
 */
function targetFor(name: string): DurableTarget {
  const l = ledger(name);
  const seq = l.lastIssued > l.epochStart ? l.lastIssued : l.lastIssued + 1;
  return { name, seq, epoch: l.epoch };
}

function hasPendingBelow(l: SaveLedger, seq: number): boolean {
  for (const p of l.pending) if (p < seq) return true;
  return false;
}

function hasPendingAtOrAbove(l: SaveLedger, seq: number): boolean {
  for (const p of l.pending) if (p >= seq) return true;
  return false;
}

function isDurable(t: DurableTarget): boolean {
  const l = ledger(t.name);
  return l.maxOk >= t.seq && !hasPendingBelow(l, t.seq);
}

function isCancelled(t: DurableTarget): boolean {
  return ledger(t.name).epoch !== t.epoch;
}

/**
 * True when no write that could still satisfy `t` is in flight: everything at
 * or after it has settled without success, or nothing was issued yet. The
 * caller may then issue a fresh snapshot.
 */
export function needsRewrite(t: DurableTarget): boolean {
  if (isCancelled(t) || isDurable(t)) return false;
  return !hasPendingAtOrAbove(ledger(t.name), t.seq);
}

function evaluate(w: Waiter): DurableResult | null {
  if (w.targets.some(isCancelled)) return "cancelled";
  if (w.targets.every(isDurable)) return "durable";
  return null;
}

function checkWaiters(name: string): void {
  for (const w of [...waiters]) {
    if (!w.targets.some((t) => t.name === name)) continue;
    const result = evaluate(w);
    if (result == null) continue;
    waiters.delete(w);
    w.done(result);
  }
}

/**
 * Call `done` once, when every save in `names` has durably stored everything
 * that was in memory at the time of this call ("durable"), or when one of
 * them starts a new read first ("cancelled"). Returns the targets (for
 * needsRewrite) and a cancel function that drops the wait without calling
 * `done`. Never calls `done` synchronously.
 */
export function whenDurable(
  names: readonly string[],
  done: (result: DurableResult) => void,
): { targets: DurableTarget[]; cancel: () => void } {
  const targets = names.map(targetFor);
  const waiter: Waiter = { targets, done };
  waiters.add(waiter);
  // Normally the caller's own effect writes are still in flight here. If
  // everything is somehow already settled, answer on the next microtask
  // rather than waiting for an unrelated future write.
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
