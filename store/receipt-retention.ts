/**
 * Receipt retention, reader side (C4 of the approved retention design).
 *
 * The writer (C5) will replace old, settled receipts with a compact stub
 * `{ retired: true }` and later delete them. This commit only teaches the
 * app to read such saves safely; nothing here writes a stub.
 *
 * Reader rules (design v2 §4.2):
 *   1. Feeds: no intent and any retired stub for the id ⇒ settled, skip.
 *   2. Purchases: a retired player or store stub ⇒ settled, skip; a store
 *      stub counts as granted.
 *   3. Anomaly guard, every family: an intent alongside any retired stub
 *      for its id ⇒ apply nothing, keep the intent, report it. Retirement
 *      never targets an id that an intent or a claimable source can name,
 *      so this cannot happen; if it ever does, it ends as kept and reported,
 *      never as a duplicate.
 *
 * Age (for C5's eligibility check) is decided conservatively: whenever a
 * receipt's settlement time is not known for certain, the answer is "not
 * old enough", so an uncertain age can only keep a receipt longer.
 */
import { reportError } from "@/utils/crash-reporting";

import { isRetiredStub } from "./safe-persist";
import { usePetStore } from "./use-pet-store";
import { usePlayerStore } from "./use-player-store";
import { useStoreStore } from "./use-store-store";
import { useTasksStore } from "./use-tasks-store";

/**
 * The retention pass (C5) stays off. Turning it on is gated on the
 * reviewer's V2-06 conditions: mixed original/retired/deleted states under
 * independent write failures, Android capacity (CAP-4), C4 reader
 * compatibility with every C5 save state, the C6 compatibility statement,
 * the D1 documentation fix, and D2 as its own change. No iOS durability
 * claim without evidence.
 */
export const RETENTION_PASS_ENABLED = false;

/** Clock age at which a settled receipt may be retired (support window). */
export const RETENTION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Sequence distance at which a settled new-format id may be retired. */
export const RETENTION_SEQUENCE_CAP = 2000;

export type RetentionFamily = "grant" | "purchase" | "feed" | "milestone";

export { isRetiredStub };

function anyStub(
  maps: (Record<string, unknown> | undefined)[],
  id: string,
): boolean {
  return maps.some((m) => isRetiredStub(m?.[id]));
}

/** Any retired stub for a reward grant (or milestone payout) id. */
export function hasRetiredGrantStub(id: string): boolean {
  return anyStub(
    [
      useTasksStore.getState().appliedRewardGrants,
      usePlayerStore.getState().appliedRewardGrants,
      usePetStore.getState().appliedRewardGrants,
      useStoreStore.getState().appliedRewardGrants,
    ],
    id,
  );
}

export function hasRetiredPurchaseStub(id: string): boolean {
  return anyStub(
    [
      useStoreStore.getState().appliedPurchases,
      usePlayerStore.getState().appliedPurchases,
      usePetStore.getState().appliedPurchases,
    ],
    id,
  );
}

export function hasRetiredFeedStub(id: string): boolean {
  return anyStub(
    [
      useStoreStore.getState().appliedFeeds,
      usePetStore.getState().appliedFeeds,
    ],
    id,
  );
}

const reported = new Set<string>();

/** An intent names a retired id: kept, never applied; reported once. */
export function reportRetentionAnomaly(
  family: RetentionFamily,
  id: string,
): void {
  const key = `${family}:${id}`;
  if (reported.has(key)) return;
  reported.add(key);
  const error = new Error("intent names a retired receipt; kept, not applied");
  if (__DEV__) console.warn("[receipt-retention]", error.message, key);
  reportError(error, { family, id }, "receipt-retention");
}

// ─── Transaction ids ────────────────────────────────────────────────────────

/** Before this, a parsed time is not a real transaction time. */
const EARLIEST_PLAUSIBLE_MS = Date.UTC(2020, 0, 1);

export type ParsedTransactionId =
  /** C2 allocator: `g|p|f~seq~ms`. ms is when the id was allocated. */
  | { format: "sequence"; kind: "g" | "p" | "f"; seq: number; timeMs: number }
  /** C2 legacy adoption: `ga~k~X`, X a legacy grant id. */
  | { format: "adopted"; date: string }
  /** C2 fallback (allocator unavailable at earn): `gp~date:task~time36…`. */
  | { format: "fallback"; date: string; timeMs?: number }
  /** Pre-C2 grant: `${earnedDate}:${taskId}`. */
  | { format: "legacy-grant"; date: string }
  /** Pre-C2 purchase `${ms}:${seq}:${itemId}` or feed `${ms}:${seq}:feed:…`. */
  | { format: "legacy-purchase" | "legacy-feed"; timeMs: number };

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

function plausibleMs(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms >= EARLIEST_PLAUSIBLE_MS;
}

function validDay(date: string): boolean {
  const m = DAY.exec(date);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return (
    t.getUTCFullYear() === y &&
    t.getUTCMonth() === mo - 1 &&
    t.getUTCDate() === d
  );
}

function legacyGrantDate(id: string): string | null {
  const i = id.indexOf(":");
  if (i <= 0 || i === id.length - 1) return null;
  const date = id.slice(0, i);
  return validDay(date) ? date : null;
}

/** Every id format the app has written; null for anything else. */
export function parseTransactionId(id: string): ParsedTransactionId | null {
  const seqMatch = /^([gpf])~(\d+)~(\d+)$/.exec(id);
  if (seqMatch) {
    const seq = Number(seqMatch[2]);
    const timeMs = Number(seqMatch[3]);
    if (!Number.isSafeInteger(seq) || !plausibleMs(timeMs)) return null;
    return {
      format: "sequence",
      kind: seqMatch[1] as "g" | "p" | "f",
      seq,
      timeMs,
    };
  }
  const adopted = /^ga~\d+~(.+)$/.exec(id);
  if (adopted) {
    const date = legacyGrantDate(adopted[1]);
    return date ? { format: "adopted", date } : null;
  }
  if (id.startsWith("gp~")) {
    const body = id.slice(3);
    const cut = body.lastIndexOf("~");
    if (cut <= 0) return null;
    const date = legacyGrantDate(body.slice(0, cut));
    if (!date) return null;
    // `${Date.now().toString(36)}${random}`: 8 time digits between 1972 and
    // 2059, then 0–8 random digits. Accepted only if consistent with the
    // roll date (an earn cannot precede its roll's day by more than a day of
    // time-zone slack); otherwise the time is unknown.
    const tail = body.slice(cut + 1);
    let timeMs: number | undefined;
    if (/^[0-9a-z]{8,16}$/.test(tail)) {
      const t = parseInt(tail.slice(0, 8), 36);
      const [y, mo, d] = date.split("-").map(Number);
      const dayStart = Date.UTC(y, mo - 1, d) - 24 * 60 * 60 * 1000;
      if (plausibleMs(t) && t >= dayStart) timeMs = t;
    }
    return { format: "fallback", date, timeMs };
  }
  const legacyFeed = /^(\d+):(\d+):feed:/.exec(id);
  if (legacyFeed) {
    const timeMs = Number(legacyFeed[1]);
    return plausibleMs(timeMs) ? { format: "legacy-feed", timeMs } : null;
  }
  const legacyPurchase = /^(\d+):(\d+):./.exec(id);
  if (legacyPurchase) {
    const timeMs = Number(legacyPurchase[1]);
    return plausibleMs(timeMs) ? { format: "legacy-purchase", timeMs } : null;
  }
  const date = legacyGrantDate(id);
  return date ? { format: "legacy-grant", date } : null;
}

function dayStartMs(date: string): number {
  const [y, mo, d] = date.split("-").map(Number);
  return Date.UTC(y, mo - 1, d) - 24 * 60 * 60 * 1000; // time-zone slack
}

/** The earliest moment a grant id's earn can have happened; null if not a grant id. */
function grantEarliestEarnMs(
  parsed: ParsedTransactionId | null,
): number | null {
  if (!parsed) return null;
  switch (parsed.format) {
    case "sequence":
      return parsed.kind === "g" ? parsed.timeMs : null;
    case "fallback":
      return parsed.timeMs ?? dayStartMs(parsed.date);
    case "adopted":
    case "legacy-grant":
      return dayStartMs(parsed.date);
    default:
      return null;
  }
}

/**
 * When the transaction was settled, if that is known for certain.
 *
 * - Purchases and feeds settle in the same synchronous step that allocated
 *   their id, so the id's time is their time (new and legacy formats).
 * - A grant id records when the reward was EARNED, not when it was claimed:
 *   a carried reward may be claimed months later. Its settlement time is
 *   the claim time on its tasks history receipt (`at`, written since C4).
 *   Without that, the age is unknown.
 */
export function settledAtMs(
  family: "grant" | "purchase" | "feed",
  id: string,
  grantHistoryAt?: unknown,
): number | null {
  const parsed = parseTransactionId(id);
  if (family === "grant") {
    // Only a known grant id format, and a claim time that cannot precede
    // the earn its id records (a day of time-zone slack for dated ids).
    if (typeof grantHistoryAt !== "number" || !plausibleMs(grantHistoryAt)) {
      return null;
    }
    const earliest = grantEarliestEarnMs(parsed);
    return earliest !== null && grantHistoryAt >= earliest
      ? grantHistoryAt
      : null;
  }
  if (!parsed) return null;
  if (parsed.format === "sequence") {
    return parsed.kind === (family === "purchase" ? "p" : "f")
      ? parsed.timeMs
      : null;
  }
  if (family === "purchase" && parsed.format === "legacy-purchase") {
    return parsed.timeMs;
  }
  if (family === "feed" && parsed.format === "legacy-feed") {
    return parsed.timeMs;
  }
  return null;
}

/**
 * Old enough to retire. Never true when the age is uncertain:
 * - an unknown settlement time (unparsed id, wrong kind, grant without a
 *   claim time) is never old by the clock;
 * - a settlement time in the future (clock moved back) is not old;
 * - the sequence cap applies only to purchase and feed allocator ids, whose
 *   sequence was taken at settlement (a grant's was taken at earn).
 * Milestones are never retired.
 */
export function oldEnoughToRetire(
  family: RetentionFamily,
  id: string,
  now: number,
  opts: { grantHistoryAt?: unknown; nextSeq?: number | null } = {},
): boolean {
  if (family === "milestone") return false;
  const settled = settledAtMs(family, id, opts.grantHistoryAt);
  if (
    settled !== null &&
    Number.isFinite(now) &&
    settled <= now &&
    now - settled >= RETENTION_WINDOW_MS
  ) {
    return true;
  }
  if (family === "grant") return false;
  const parsed = parseTransactionId(id);
  const next = opts.nextSeq;
  return (
    parsed?.format === "sequence" &&
    parsed.kind === (family === "purchase" ? "p" : "f") &&
    // A future-dated id (clock moved back since) never retires by sequence.
    Number.isFinite(now) &&
    parsed.timeMs <= now &&
    typeof next === "number" &&
    Number.isSafeInteger(next) &&
    next > parsed.seq &&
    next - parsed.seq >= RETENTION_SEQUENCE_CAP
  );
}

export function resetRetentionReportsForTests(): void {
  reported.clear();
}
