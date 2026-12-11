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
  /** A deep copy; never the live state. */
  view?: Readonly<Record<string, unknown>>;
}

const records = new Map<string, LaunchRecord>();

function fresh(): LaunchRecord {
  return { migrated: false, migrationFellBack: false };
}

/** A read of `name` started: forget what an earlier read recorded. */
export function noteLaunchReadStarted(name: string): void {
  records.set(name, fresh());
}

export function noteLaunchReadOutcome(
  name: string,
  outcome: ReadOutcome,
  persistedVersion?: number,
): void {
  const record = records.get(name) ?? fresh();
  records.set(name, { ...record, outcome, persistedVersion });
}

export function noteLaunchMigration(name: string, fellBack: boolean): void {
  const record = records.get(name) ?? fresh();
  records.set(name, {
    ...record,
    migrated: true,
    migrationFellBack: record.migrationFellBack || fellBack,
  });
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
 * Wrap a store's `merge` so the merged result (what came from disk, in the
 * shape memory will hold) is captured as this launch's view of `name`.
 */
export function captureLaunchView<P, S>(
  name: string,
  merge: (persisted: P, current: S) => S,
): (persisted: P, current: S) => S {
  return (persisted, current) => {
    const merged = merge(persisted, current);
    const record = records.get(name) ?? fresh();
    records.set(name, { ...record, view: deepCopy(merged) });
    return merged;
  };
}

/** This launch's record for `name`, or undefined if it was never read. */
export function launchRecord(name: string): Readonly<LaunchRecord> | undefined {
  return records.get(name);
}

export function resetLaunchViewsForTests(): void {
  records.clear();
}
