import { useCallback, useEffect, useState } from "react";

import { saveReadStatus, subscribeSaveReads } from "@/store/persist-health";
import {
  PERSISTED_STORES,
  type PersistedStoreHandle,
} from "@/store/persisted-stores";

/** After this long still loading, offer a retry instead of a spinner. */
export const SAVE_GATE_SLOW_MS = 8000;

export type SaveGateStatus = "loading" | "ready" | "failed";

interface GateStore {
  name: string;
  store: PersistedStoreHandle;
}

function evaluate(stores: readonly GateStore[]): SaveGateStatus {
  let allLoaded = true;
  let anyFailed = false;
  for (const { name, store } of stores) {
    if (store.persist.hasHydrated()) continue;
    allLoaded = false;
    if (saveReadStatus(name) === "failed") anyFailed = true;
  }
  if (allLoaded) return "ready";
  return anyFailed ? "failed" : "loading";
}

export interface SaveGate {
  /** loading → still reading; ready → every save loaded; failed → a save could not be read. */
  status: SaveGateStatus;
  /** Loading has taken longer than SAVE_GATE_SLOW_MS. */
  slow: boolean;
  /** How many times the player has pressed Try again. */
  attempts: number;
  /** Read any save that has not loaded yet, again. Loaded saves are left alone. */
  retry: () => void;
  /**
   * Which recovery screen to show, or null for none (boot screen or app).
   * failed — a read was refused, or a retry of one is in flight;
   * slow   — still loading past SAVE_GATE_SLOW_MS.
   */
  recovery: "failed" | "slow" | null;
  /**
   * A retry is reading right now. Once that read has itself run past
   * SAVE_GATE_SLOW_MS this turns false again, so a retry that also hangs
   * offers Try again (and the hint) instead of a spinner forever (F-07).
   */
  busy: boolean;
}

/**
 * Whether the app may open. Every persisted save must have loaded; if one
 * could not be read, the caller shows SaveRecoveryScreen and its retry.
 *
 * Same subscription shape as useHasHydrated (state + effect, never
 * useSyncExternalStore — see that hook for why).
 */
export function useSaveGate(
  stores: readonly GateStore[] = PERSISTED_STORES,
): SaveGate {
  const [status, setStatus] = useState<SaveGateStatus>(() => evaluate(stores));
  const [slow, setSlow] = useState(false);
  const [attempts, setAttempts] = useState(0);

  useEffect(() => {
    const update = () => setStatus(evaluate(stores));
    const unsubs = stores.map(({ store }) =>
      store.persist.onFinishHydration(update),
    );
    unsubs.push(subscribeSaveReads(update));
    update();
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [stores]);

  // A read that never answers must not mean a spinner forever.
  useEffect(() => {
    if (status !== "loading") return;
    const timer = setTimeout(() => setSlow(true), SAVE_GATE_SLOW_MS);
    return () => clearTimeout(timer);
  }, [status, attempts]);

  const retry = useCallback(() => {
    setSlow(false);
    setAttempts((n) => n + 1);
    for (const { store } of stores) {
      if (!store.persist.hasHydrated()) void store.persist.rehydrate();
    }
  }, [stores]);

  let recovery: SaveGate["recovery"] = null;
  if (status === "failed") recovery = "failed";
  else if (status === "loading" && slow) recovery = "slow";
  else if (status === "loading" && attempts > 0) recovery = "failed";

  return {
    status,
    slow,
    attempts,
    retry,
    recovery,
    busy: status === "loading" && attempts > 0 && !slow,
  };
}
