/**
 * What happened the last time each save was read from the phone.
 *
 * A save may only be written back once this session has actually read it —
 * either it was there, it was genuinely missing (first install), or it was
 * unreadable and has been safely copied aside. Until then, anything in
 * memory is a stand-in default, and writing it out would replace the real
 * save on disk. That rule is enforced in safe-persist's setItem.
 *
 *   reading — a read is in flight; writes wait (they are dropped, and the
 *             hydration merge will replace memory anyway)
 *   ready   — the read settled; writes are safe
 *   failed  — the phone would not hand the save over; writes are refused
 *             until a retry reads it successfully
 *
 * Each read gets an attempt number so a slow, abandoned read that finishes
 * after a retry cannot overwrite the retry's answer.
 *
 * No zustand here on purpose: this sits underneath every persisted store.
 */

export type SaveReadStatus = "reading" | "ready" | "failed";

interface Entry {
  status: SaveReadStatus;
  attempt: number;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** Start a read of `name`. Returns the attempt number to settle with. */
export function beginSaveRead(name: string): number {
  const attempt = (entries.get(name)?.attempt ?? 0) + 1;
  entries.set(name, { status: "reading", attempt });
  notify();
  return attempt;
}

/** Record how a read ended. Ignored if a newer read has since started. */
export function settleSaveRead(
  name: string,
  attempt: number,
  status: Exclude<SaveReadStatus, "reading">,
): void {
  const entry = entries.get(name);
  if (!entry || entry.attempt !== attempt) return;
  entries.set(name, { status, attempt });
  notify();
}

/** undefined when this session has not tried to read `name` yet. */
export function saveReadStatus(name: string): SaveReadStatus | undefined {
  return entries.get(name)?.status;
}

/** Only a save this session has read (or confirmed absent) may be written. */
export function canWriteSave(name: string): boolean {
  return entries.get(name)?.status === "ready";
}

export function subscribeSaveReads(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
