/**
 * CAP-4: measure how Android AsyncStorage behaves at its capacity limits
 * (V2-06 item 3), so receipt retention is never enabled on an assumption.
 *
 * Isolation: the probe runs only in the separate CAP-4 build
 * (`APP_VARIANT=cap4`), which installs as its own app,
 * `com.messmonster.app.cap4`, with its own storage. It cannot see or touch
 * the real app's saves. Inside that sandbox it uses only `cap4:` keys and
 * removes them all at the end. See docs/receipt-retention/CAP4_PROCEDURE.md.
 *
 * What it records:
 *   rows      — write then read one row of 0.5 … 3 MiB (Android's cursor
 *               window is about 2 MiB per row);
 *   capacity  — fill with 256 KiB rows until a write fails (the default
 *               database cap is about 6 MiB), bounded at 16 MiB;
 *   isolation — while full: does a small write or an overwrite of a
 *               save-sized row fail, and are the save-sized rows and the
 *               fill rows still intact?
 *   recovery  — after removing half the fill rows, do the failed writes
 *               now succeed?
 *   cleanup   — no `cap4:` key is left.
 */
import Constants from "expo-constants";

export const CAP4_PACKAGE = "com.messmonster.app.cap4";
const PREFIX = "cap4:";
const KIB = 1024;
const MIB = 1024 * KIB;

export interface Cap4Storage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}

export interface Cap4Step {
  ok: boolean;
  error?: string;
}

export interface Cap4Report {
  probe: "cap4";
  version: 1;
  startedAt: string;
  durationMs: number;
  device: Record<string, unknown>;
  rows: {
    bytes: number;
    write: Cap4Step;
    read: Cap4Step & { intact?: boolean };
  }[];
  capacity: {
    filledBytes: number;
    fillRows: number;
    stoppedBy: "write-failed" | "safety-bound";
    firstFailure?: string;
  };
  isolation: {
    smallWriteWhenFull: Cap4Step;
    overwriteWhenFull: Cap4Step;
    controlRowsIntact: boolean;
    fillRowsIntact: boolean;
  };
  recovery: {
    freedBytes: number;
    smallWriteAfterFree: Cap4Step;
    overwriteAfterFree: Cap4Step;
  };
  cleanup: { leftoverKeys: number; ok: boolean };
}

/** True only in the separate CAP-4 build; never in the real app. */
export function isCap4Build(): boolean {
  const config = Constants.expoConfig;
  return (
    config?.extra?.cap4 === true && config?.android?.package === CAP4_PACKAGE
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function step(run: () => Promise<unknown>): Promise<Cap4Step> {
  try {
    await run();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: message(error).slice(0, 300) };
  }
}

function payload(bytes: number, tag: string): string {
  const head = `${tag}|`;
  return head + "x".repeat(Math.max(0, bytes - head.length));
}

async function cap4Keys(storage: Cap4Storage): Promise<string[]> {
  return (await storage.getAllKeys()).filter((k) => k.startsWith(PREFIX));
}

async function removeAll(storage: Cap4Storage, keys: string[]): Promise<void> {
  for (const key of keys) {
    try {
      await storage.removeItem(key);
    } catch {
      // counted by the leftover check
    }
  }
}

async function intact(
  storage: Cap4Storage,
  expected: Map<string, string>,
): Promise<boolean> {
  for (const [key, value] of expected) {
    try {
      if ((await storage.getItem(key)) !== value) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export async function runCap4Probe(
  storage: Cap4Storage,
  device: Record<string, unknown> = {},
  opts: { rowSizes?: number[]; chunkBytes?: number; boundBytes?: number } = {},
): Promise<Cap4Report> {
  const started = Date.now();
  const rowSizes =
    opts.rowSizes ??
    [512 * KIB, 1 * MIB, 1.5 * MIB, 1.9 * MIB, 2.1 * MIB, 3 * MIB].map(
      Math.floor,
    );
  const chunk = opts.chunkBytes ?? 256 * KIB;
  const bound = opts.boundBytes ?? 16 * MIB;

  await removeAll(storage, await cap4Keys(storage)); // an earlier interrupted run

  // Four save-sized control rows, like mm-tasks/player/pet/store-owned.
  const controls = new Map<string, string>();
  for (let i = 0; i < 4; i++) {
    const key = `${PREFIX}control:${i}`;
    const value = payload(8 * KIB, key);
    await storage.setItem(key, value);
    controls.set(key, value);
  }

  const rows: Cap4Report["rows"] = [];
  for (const bytes of rowSizes) {
    const key = `${PREFIX}row`;
    const value = payload(bytes, `${key}:${bytes}`);
    const write = await step(() => storage.setItem(key, value));
    let read: Cap4Step & { intact?: boolean } = {
      ok: false,
      error: "not written",
    };
    if (write.ok) {
      let got: string | null = null;
      read = await step(async () => {
        got = await storage.getItem(key);
      });
      if (read.ok) read.intact = got === value;
    }
    rows.push({ bytes, write, read });
    await removeAll(storage, [key]);
  }

  const fill = new Map<string, string>();
  let filled = 0;
  let firstFailure: string | undefined;
  while (filled + chunk <= bound) {
    const key = `${PREFIX}fill:${fill.size}`;
    const value = payload(chunk, key);
    const result = await step(() => storage.setItem(key, value));
    if (!result.ok) {
      firstFailure = result.error;
      break;
    }
    fill.set(key, value);
    filled += chunk;
  }

  const controlKey = `${PREFIX}control:0`;
  const grown = payload(12 * KIB, `${controlKey}:grown`);
  const smallWriteWhenFull = await step(() =>
    storage.setItem(`${PREFIX}small`, "small"),
  );
  const overwriteWhenFull = await step(() =>
    storage.setItem(controlKey, grown),
  );
  if (overwriteWhenFull.ok) controls.set(controlKey, grown);
  const controlRowsIntact = await intact(storage, controls);
  const fillRowsIntact = await intact(storage, fill);

  const freeKeys = [...fill.keys()].slice(0, Math.ceil(fill.size / 2));
  await removeAll(storage, freeKeys);
  const smallWriteAfterFree = await step(() =>
    storage.setItem(`${PREFIX}small`, "small"),
  );
  const overwriteAfterFree = await step(() =>
    storage.setItem(controlKey, payload(12 * KIB, `${controlKey}:after`)),
  );

  await removeAll(storage, await cap4Keys(storage));
  const leftoverKeys = (await cap4Keys(storage)).length;

  return {
    probe: "cap4",
    version: 1,
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    device,
    rows,
    capacity: {
      filledBytes: filled,
      fillRows: fill.size,
      stoppedBy: firstFailure === undefined ? "safety-bound" : "write-failed",
      firstFailure,
    },
    isolation: {
      smallWriteWhenFull,
      overwriteWhenFull,
      controlRowsIntact,
      fillRowsIntact,
    },
    recovery: {
      freedBytes: freeKeys.length * chunk,
      smallWriteAfterFree,
      overwriteAfterFree,
    },
    cleanup: { leftoverKeys, ok: leftoverKeys === 0 },
  };
}

/** The line the runner script waits for in `adb logcat`. */
export function cap4LogLine(report: Cap4Report): string {
  return `CAP4_RESULT ${JSON.stringify(report)}`;
}
