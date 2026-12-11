/**
 * What each save looked like when this launch read it (receipt retention,
 * C4 reader). The retention pass (C5, not enabled) may only act on what the
 * phone actually held, never on what recovery or play did afterwards, so it
 * needs, per save:
 *
 *   outcome   — parsed (a save was there), absent (first install), or
 *               reset-corrupt (unreadable, copied aside, started fresh);
 *   version   — the persisted version, to tell when a migration ran;
 *   migrationFellBack — the migration threw and the raw state was used;
 *   view      — the state as merged from disk (migrated and sanitized),
 *               captured inside `merge`, before onRehydrateStorage, any
 *               recovery or any listener runs.
 *
 * A new read of a save (a retry) starts its record again. No zustand here:
 * this sits underneath every persisted store.
 */

export type ReadOutcome = "parsed" | "absent" | "reset-corrupt";

export interface LaunchRecord {
  outcome?: ReadOutcome;
  persistedVersion?: number;
  migrated: boolean;
  migrationFellBack: boolean;
  /** A deep copy; never the live state. Absent save: empty (disk held nothing). */
  view?: Readonly<Record<string, unknown>>;
}

/**
 * Superseded reads (C5). A read can be retried while an older read is
 * still in flight, and zustand runs migrate → merge for each read that
 * returns. Only the newest read may fill the record:
 *   - each read gets an attempt number; an outcome from an older attempt
 *     is ignored;
 *   - the outcome names the exact object handed to zustand; migrate and
 *     merge are matched to it by identity (zustand passes it through
 *     unchanged), so an older read's migrate or merge, even one that runs
 *     after the newest read's outcome, is never recorded;
 *   - a view is captured once per accepted outcome.
 */
interface Entry extends LaunchRecord {
  attempt: number;
  /** The object the accepted outcome handed on, as migrate may replace it. */
  expected?: unknown;
  awaitingMerge: boolean;
}

const records = new Map<string, Entry>();
let attempts = 0;

/** A read of `name` started: forget what an earlier read recorded. */
export function noteLaunchReadStarted(name: string): number {
  attempts += 1;
  records.set(name, {
    attempt: attempts,
    migrated: false,
    migrationFellBack: false,
    awaitingMerge: false,
  });
  return attempts;
}

function current(name: string, attempt: number): Entry | undefined {
  const entry = records.get(name);
  return entry && entry.attempt === attempt ? entry : undefined;
}

export function noteLaunchReadOutcome(
  name: string,
  attempt: number,
  outcome: ReadOutcome,
  persistedVersion?: number,
  persistedState?: unknown,
): void {
  const entry = current(name, attempt);
  if (!entry || entry.outcome) return; // superseded, or already settled
  entry.outcome = outcome;
  entry.persistedVersion = persistedVersion;
  if (outcome === "parsed") {
    entry.expected = persistedState;
    entry.awaitingMerge = true;
  } else if (outcome === "absent") {
    entry.view = {};
  }
}

/** migrate ran on `input` and produced `output` (or fell back). */
export function noteLaunchMigration(
  name: string,
  input: unknown,
  output: unknown,
  fellBack: boolean,
): void {
  const entry = records.get(name);
  if (!entry?.awaitingMerge || input !== entry.expected) return;
  entry.migrated = true;
  entry.migrationFellBack = entry.migrationFellBack || fellBack;
  entry.expected = output;
}

function deepCopy(state: unknown): Record<string, unknown> | undefined {
  try {
    const copy: unknown = JSON.parse(JSON.stringify(state));
    return typeof copy === "object" && copy !== null && !Array.isArray(copy)
      ? (copy as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined; // no view: the pass treats the save as not captured
  }
}

/**
 * Wrap a store's `merge` so the merged result of the newest read (what
 * came from disk, in the shape memory will hold) becomes this launch's view.
 */
export function captureLaunchView<P, S>(
  name: string,
  merge: (persisted: P, current: S) => S,
): (persisted: P, current: S) => S {
  return (persisted, currentState) => {
    const merged = merge(persisted, currentState);
    const entry = records.get(name);
    if (entry?.awaitingMerge && persisted === entry.expected) {
      entry.awaitingMerge = false;
      entry.expected = undefined;
      entry.view = deepCopy(merged);
    }
    return merged;
  };
}

/** This launch's record for `name`, or undefined if it was never read. */
export function launchRecord(name: string): Readonly<LaunchRecord> | undefined {
  const entry = records.get(name);
  if (!entry) return undefined;
  const { outcome, persistedVersion, migrated, migrationFellBack, view } =
    entry;
  return { outcome, persistedVersion, migrated, migrationFellBack, view };
}

export function resetLaunchViewsForTests(): void {
  records.clear();
}
