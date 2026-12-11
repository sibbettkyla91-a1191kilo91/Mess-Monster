/**
 * Hydration that cannot wedge — and cannot wipe a save.
 *
 * zustand's persist middleware runs getItem → parse → migrate → merge →
 * onRehydrateStorage as one promise chain and only flips hasHydrated() at
 * the end. Any throw along the way lands in a catch that leaves the store
 * unhydrated. It also writes the whole store back to storage on every
 * setState, hydrated or not.
 *
 * Three different things can come back from a read, and they need three
 * different answers:
 *
 *   nothing saved   → a genuine first launch: start fresh.
 *   unreadable JSON → the save is damaged for good. Copy it aside under
 *                     `<name>:corrupt` first; only once that copy is safely
 *                     written, start fresh. If the copy cannot be made, keep
 *                     the original untouched and treat it like a failed read.
 *   failed read     → the phone did not answer this time. The save is
 *                     probably fine. Reject, so the store stays unhydrated
 *                     (screens show the gentle "couldn't open" state and
 *                     offer a retry), and refuse every write to that save
 *                     until a later read succeeds.
 *
 * The write refusal lives in setItem below, keyed off store/persist-health,
 * so it also covers writes that reach a store from outside its own screens
 * (another store's listener, a recovery pass, a background catch-up).
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { PersistStorage, StorageValue } from "zustand/middleware";

import { reportError } from "@/utils/crash-reporting";

import {
  noteLaunchMigration,
  noteLaunchReadOutcome,
  noteLaunchReadStarted,
} from "./launch-view";
import { beginSaveRead, canWriteSave, settleSaveRead } from "./persist-health";
import {
  noteSaveReadStarted,
  noteWriteIssued,
  noteWriteSettled,
} from "./save-ledger";

const SOURCE = "persist";

const OUTCOME: Record<string, string> = {
  read: "keeping the save untouched until it can be read",
  parse: "copying it aside and starting fresh",
  backup: "keeping the damaged save untouched",
  write: "progress stays in memory",
  remove: "nothing removed",
  migrate: "using the stored state as-is",
  afterHydrate: "continuing",
};

function report(
  error: unknown,
  context: { name: string; phase: string; version?: number },
): void {
  if (__DEV__) {
    console.warn(
      `[persist] ${context.name}: ${context.phase} failed, ${
        OUTCOME[context.phase] ?? "continuing"
      } —`,
      error,
    );
  }
  reportError(error, context, SOURCE);
}

/** Where an unreadable save is parked so it can still be inspected. */
export function corruptBackupKey(name: string): string {
  return `${name}:corrupt`;
}

/**
 * Thrown from getItem when a save could not be read (or a damaged save could
 * not be backed up). zustand catches it and leaves the store unhydrated;
 * nothing about the stored save has changed.
 */
export class SaveReadError extends Error {
  readonly saveName: string;
  constructor(saveName: string, cause: unknown) {
    super(
      `Could not read the "${saveName}" save: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = "SaveReadError";
    this.saveName = saveName;
  }
}

/**
 * JSON storage over AsyncStorage. Reads tell "nothing saved", "damaged" and
 * "couldn't read" apart (see top of file). Writes and removals are skipped
 * for any save this session has not successfully read — memory holds only
 * stand-in defaults until then — and a failed write is reported rather than
 * surfacing as an unhandled rejection.
 */
export function createSafeStorage<S>(): PersistStorage<S> {
  return {
    getItem: async (name) => {
      // Memory is about to be replaced by what is on disk: no earlier
      // snapshot may acknowledge a change for this save any more.
      noteSaveReadStarted(name);
      const launchAttempt = noteLaunchReadStarted(name);
      const attempt = beginSaveRead(name);
      let raw: string | null;
      try {
        raw = await AsyncStorage.getItem(name);
      } catch (error) {
        report(error, { name, phase: "read" });
        settleSaveRead(name, attempt, "failed");
        throw new SaveReadError(name, error);
      }
      if (raw == null) {
        noteLaunchReadOutcome(name, launchAttempt, "absent");
        settleSaveRead(name, attempt, "ready");
        return null;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed) || !("state" in parsed)) {
          throw new Error("persisted value is not a { state, version } record");
        }
        noteLaunchReadOutcome(
          name,
          launchAttempt,
          "parsed",
          typeof parsed.version === "number" ? parsed.version : undefined,
          parsed.state,
        );
        settleSaveRead(name, attempt, "ready");
        return parsed as StorageValue<S>;
      } catch (error) {
        report(error, { name, phase: "parse" });
      }
      // Damaged for good. Starting fresh will overwrite it on the next
      // write, so the original must be safely copied aside first.
      try {
        await AsyncStorage.setItem(corruptBackupKey(name), raw);
      } catch (backupError) {
        report(backupError, { name, phase: "backup" });
        settleSaveRead(name, attempt, "failed");
        throw new SaveReadError(name, backupError);
      }
      noteLaunchReadOutcome(name, launchAttempt, "reset-corrupt");
      settleSaveRead(name, attempt, "ready");
      return null;
    },
    setItem: async (name, value) => {
      // Numbered synchronously, in set() order, before the first await; the
      // ledger (save-ledger.ts) uses it to tell an intent when its effects
      // have really reached the phone.
      const seq = noteWriteIssued(name);
      if (!canWriteSave(name)) {
        noteWriteSettled(name, seq, "skipped");
        return;
      }
      try {
        await AsyncStorage.setItem(name, JSON.stringify(value));
      } catch (error) {
        noteWriteSettled(name, seq, "failed");
        report(error, { name, phase: "write" });
        return;
      }
      noteWriteSettled(name, seq, "ok");
    },
    removeItem: async (name) => {
      if (!canWriteSave(name)) return;
      // Nothing in the app removes a save today (zustand only does it from
      // persist.clearStorage). If something ever does, no earlier snapshot
      // can vouch for the save any more: cancel waits, like a new read.
      noteSaveReadStarted(name);
      try {
        await AsyncStorage.removeItem(name);
      } catch (error) {
        report(error, { name, phase: "remove" });
      }
    },
  };
}

/**
 * A migrate that cannot reject hydration. If the real migration throws, the
 * raw persisted state is handed on unchanged and the store's `merge`
 * sanitizer is trusted to give it a usable shape.
 */
export function safeMigrate(
  name: string,
  migrate: (persistedState: any, version: number) => any,
): (persistedState: any, version: number) => any {
  return (persistedState, version) => {
    try {
      const migrated = migrate(persistedState, version);
      noteLaunchMigration(name, persistedState, migrated, false);
      return migrated;
    } catch (error) {
      noteLaunchMigration(name, persistedState, persistedState, true);
      report(error, { name, phase: "migrate", version });
      return persistedState;
    }
  };
}

/**
 * Run one post-hydration step. A throw is reported and swallowed so the
 * chain still reaches hasHydrated(); a deferred step likewise cannot become
 * an uncaught exception on the next tick.
 */
export function guardHydrationStep(name: string, step: () => void): void {
  try {
    step();
  } catch (error) {
    report(error, { name, phase: "afterHydrate" });
  }
}

// ─── Shape helpers for merge sanitizers ─────────────────────────────────────

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function recordOr(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export function arrayOr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function finiteNumberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** A whole number at or above zero; anything else becomes the fallback. */
export function countOr(value: unknown, fallback = 0): number {
  const n = finiteNumberOr(value, fallback);
  return n < 0 ? fallback : Math.floor(n);
}

export function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

export function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return (allowed as readonly unknown[]).includes(value)
    ? (value as T)
    : fallback;
}

export function oneOfOrNull<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | null {
  return (allowed as readonly unknown[]).includes(value) ? (value as T) : null;
}

/** A receipt retention replaced with `{ retired: true }` (C5 writer). */
export function isRetiredStub(receipt: unknown): boolean {
  return isRecord(receipt) && receipt.retired === true;
}

/** Keep only entries whose value is a plain object. */
export function recordOfRecords(
  value: unknown,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [key, entry] of Object.entries(recordOr(value))) {
    if (isRecord(entry)) out[key] = entry;
  }
  return out;
}
