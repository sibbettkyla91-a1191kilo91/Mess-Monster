import { reportError } from "@/utils/crash-reporting";

import { saveReadStatus } from "./persist-health";
import { usePetStore } from "./use-pet-store";
import { usePlayerStore } from "./use-player-store";
import { useStoreStore } from "./use-store-store";
import { useTasksStore } from "./use-tasks-store";

/**
 * Transaction ids for reward grants (g), shop purchases (p) and feeds (f):
 * `${kind}~${seq}~${createdAtMs}`.
 *
 * One sequence for all kinds. On first use in a process it is seeded past
 * the largest seq of any id in this format found anywhere in the four
 * stores that hold intents, receipts and reward sources, so a new
 * transaction can never find receipts (or a retired stub) left under its id
 * by an earlier one. Seeding waits until all four saves have been read this
 * session; until then nothing is allocated and the calling action refuses.
 *
 * `createdAtMs` is informational (retention age) and never part of the
 * uniqueness argument. Legacy ids (`date:taskId`, `ms:seq:item`) contain no
 * `~`, and adopted legacy rewards use `ga~k~X` (see adoptLegacyRewardSources),
 * so the three namespaces are disjoint and neither is parsed here.
 */
export type TransactionKind = "g" | "p" | "f";

const NEW_FORMAT = /^[gpf]~(\d+)~\d+$/;

const SAVES = [
  { name: "mm-tasks", store: () => useTasksStore },
  { name: "mm-player", store: () => usePlayerStore },
  { name: "mm-pet", store: () => usePetStore },
  { name: "mm-store-owned", store: () => useStoreStore },
] as const;

let next: number | null = null;
let exhaustionReported = false;

/** The seq of a well-formed new-format id; null for anything else. */
export function transactionSeq(id: string): number | null {
  const m = NEW_FORMAT.exec(id);
  if (!m) return null;
  const seq = Number(m[1]);
  return Number.isSafeInteger(seq) ? seq : null;
}

function allSavesReady(): boolean {
  return SAVES.every(({ name, store }) => {
    if (!store().persist.hasHydrated()) return false;
    const status = saveReadStatus(name);
    return status === undefined || status === "ready";
  });
}

/** Largest seq in any key or string value of `value`. */
function maxSeqIn(value: unknown, max: number): number {
  if (typeof value === "string") {
    const seq = transactionSeq(value);
    return seq !== null && seq > max ? seq : max;
  }
  if (Array.isArray(value)) {
    for (const item of value) max = maxSeqIn(item, max);
    return max;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      max = maxSeqIn(key, max);
      if (typeof item !== "function") max = maxSeqIn(item, max);
    }
  }
  return max;
}

/**
 * A fresh transaction id, or null when the saves are not all read yet or
 * the sequence is exhausted (the caller refuses the action).
 */
/**
 * True when new transactions may start: every save has been read and the
 * sequence is not exhausted (exhaustion is reported once per process).
 */
export function transactionIdsAvailable(): boolean {
  if (next === null) {
    if (!allSavesReady()) return false;
    let max = 0;
    for (const { store } of SAVES) max = maxSeqIn(store().getState(), max);
    next = max + 1;
  }
  if (Number.isSafeInteger(next)) return true;
  if (!exhaustionReported) {
    exhaustionReported = true;
    const error = new Error("transaction id sequence exhausted");
    if (__DEV__) console.warn("[transaction-id]", error.message);
    reportError(error, { next }, "transaction-id");
  }
  return false;
}

export function allocateTransactionId(
  kind: TransactionKind,
  now: number = Date.now(),
): string | null {
  if (!transactionIdsAvailable() || next === null) return null;
  const id = `${kind}~${next}~${Math.max(0, Math.floor(now))}`;
  next += 1;
  return id;
}

/**
 * True once the sequence is past the largest safe integer: unlike saves not
 * yet read, this does not pass, and every new transaction is refused.
 */
/** The next sequence number, once seeded and not exhausted; else null. */
export function nextTransactionSeq(): number | null {
  return transactionIdsAvailable() ? next : null;
}

export function transactionIdsExhausted(): boolean {
  return next !== null && !Number.isSafeInteger(next);
}

/** Test-only: forget the seed, as a new process would. */
export function resetTransactionIdsForTests(): void {
  next = null;
  exhaustionReported = false;
}
