import { captureLaunchView } from "./launch-view";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { RewardOutcome } from "@/constants/task-timers";
import { localDayString } from "@/utils/local-day";

import { getDailyRoll, PRESET_TASKS, PresetTask } from "./preset-tasks";
import {
  arrayOr,
  booleanOr,
  createSafeStorage,
  finiteNumberOr,
  guardHydrationStep,
  isRecord,
  isRetiredStub,
  oneOf,
  recordOfRecords,
  recordOr,
  safeMigrate,
  stringOr,
} from "./safe-persist";
import {
  allocateTransactionId,
  transactionIdsAvailable,
} from "./transaction-id";
import { CleaningTask, TaskCategory } from "./types";

function todayStr(): string {
  return localDayString();
}

/**
 * Task states:
 * - idle: not started
 * - pending_photo: user tapped task, can take photo or skip
 * - waiting: time lock counting down before reward
 * - reward_ready: timer done, waiting for user to claim reward
 * - claimed: reward claimed
 */
export type TaskState =
  "idle" | "pending_photo" | "waiting" | "reward_ready" | "claimed";

export interface TaskProgress {
  state: TaskState;
  hasPhoto: boolean;
  photoUri?: string;
  waitStartedAt?: number; // unix ms when time lock started
  rewardInfo?: {
    basePoints: number;
    pointsMultiplier: number;
    finalPoints: number;
    freeItemName?: string;
    /** Catalog id of the rolled gift. Present only on rolls after claim-time grant. */
    freeItemId?: string;
    /** Rolled outcome for photo tasks — drives the celebration modal at claim */
    outcome?: RewardOutcome;
    /**
     * Transaction id fixed when the reward was earned (`g~seq~ms`), or the
     * adopted id of a legacy reward. Carried unchanged through rollover,
     * claim, restart and recovery (C2).
     */
    earnId?: string;
    /**
     * Earned while the allocator could not issue an id (saves not all read
     * yet, or the sequence exhausted). Its earnId was still fixed at earn
     * time (see fallbackEarnId) and never changes; the flag only holds the
     * claim back until transactions are available again. Nothing is lost.
     */
    idPending?: true;
  };
}

/**
 * A reward that was earned (timer completed, reward rolled) but not yet
 * collected when the day rolled over. Zero-shame rule: earned rewards never
 * expire — they queue here until the player claims them, however long that
 * takes. Kept separate from taskProgress so "did I do today's chore" and
 * "did I collect a reward" stay independent pieces of state.
 */
export interface PendingReward {
  /**
   * The earn's transaction id (`g~seq~ms`). Rewards carried before C2 keep
   * their legacy `${earnedDate}:${taskId}` or an adopted `ga~k~…` id.
   */
  id: string;
  taskId: string;
  label: string;
  category: TaskCategory;
  pointValue: number;
  /** Roll date (YYYY-MM-DD, local) the reward was earned on */
  earnedDate: string;
  hasPhoto: boolean;
  rewardInfo: NonNullable<TaskProgress["rewardInfo"]>;
}

/**
 * Durable intent to finish applying a reserved reward across the independently
 * persisted player/pet/tasks stores. Written in the same tasks-store set() as
 * the source claim/removal so a crash after reservation can still complete
 * the grant. Receipts for each effect live on the store that owns the effect.
 */
export interface UnsettledRewardGrant {
  /** The source's id: PendingReward.id, or today's rewardInfo.earnId. */
  id: string;
  taskId: string;
  label: string;
  category: TaskCategory;
  pointValue: number;
  earnedDate: string;
  hasPhoto: boolean;
  rewardInfo: NonNullable<TaskProgress["rewardInfo"]>;
  claimedAt: number;
  /**
   * True for a claim from today's roll. False for a carried pending reward —
   * those award points/history/care but must not mint a new active day.
   */
  countsTowardActivity: boolean;
}

export type TasksGrantReceipt = {
  /** A compact retired stub (receipt retention, C5); see receipt-retention.ts. */
  retired?: true;
  history?: true;
  /** When the claim settled (ms); written since C4, absent on older saves. */
  at?: number;
};

interface TasksState {
  tasks: CleaningTask[];
  dailyRoll: PresetTask[];
  dailyRollDate: string;
  /** Uncollected rewards carried across day rollovers; never expire. */
  pendingRewards: PendingReward[];
  /**
   * Per-task progress for today's roll. Persisted so an app restart mid-wait
   * resumes the time lock (wall-clock based) instead of resetting to idle,
   * and so an already-rolled reward can't be re-rolled by force-quitting.
   * Reset whenever the daily roll refreshes, except for time locks still
   * counting down — those carry over anchored to their original waitStartedAt.
   */
  taskProgress: Record<string, TaskProgress>;
  /** Reserved grants whose player/pet/history effects may still be in flight. */
  unsettledGrants: UnsettledRewardGrant[];
  /** History-entry receipts, keyed by grant id. */
  appliedRewardGrants: Record<string, TasksGrantReceipt>;
  addTask: (task: CleaningTask) => void;
  removeTask: (id: string) => void;
  clearHistory: () => void;
  refreshDailyRoll: () => void;
  /** Give legacy reward sources their final ids (see adoptLegacySources). */
  adoptLegacyRewardSources: () => void;
  setTaskProgress: (taskId: string, progress: TaskProgress) => void;
  /** Atomically reserve a ready reward for collection. Points are awarded by the caller. */
  claimTaskReward: (taskId: string) => TaskProgress | null;
  /** Atomically remove and return a carried-over reward. Points are awarded by the caller. */
  claimPendingReward: (id: string) => PendingReward | null;
  applyRewardGrantHistory: (grant: UnsettledRewardGrant) => void;
  clearUnsettledGrant: (id: string) => void;
}

function lookupTask(
  s: Pick<TasksState, "dailyRoll">,
  taskId: string,
): PresetTask | undefined {
  return (
    s.dailyRoll.find((t) => t.id === taskId) ??
    PRESET_TASKS.find((t) => t.id === taskId)
  );
}

/** The reward info as a claim records it: id fixed, no longer pending. */
function claimedInfo(
  info: NonNullable<TaskProgress["rewardInfo"]>,
): NonNullable<TaskProgress["rewardInfo"]> {
  const { idPending: _pending, ...rest } = info;
  void _pending;
  return rest;
}

/** The id a reward_ready entry of today's roll is claimed under. */
function todayRewardId(
  s: Pick<TasksState, "dailyRollDate">,
  taskId: string,
  progress: TaskProgress,
): string {
  return progress.rewardInfo?.earnId ?? `${s.dailyRollDate}:${taskId}`;
}

type AdoptionInput = Pick<
  TasksState,
  | "dailyRollDate"
  | "pendingRewards"
  | "taskProgress"
  | "unsettledGrants"
  | "appliedRewardGrants"
>;

/**
 * Legacy adoption (C2). A legacy reward source is a pending reward whose id
 * has no `~`, or a reward_ready entry of today's roll with no earnId; its
 * legacy id X is `${date}:${taskId}`. Sources sharing X are taken in a fixed
 * order (pending list order, then today's entries by taskId):
 *
 * - if X already has a history receipt or an intent in this store, X belongs
 *   to an earlier, different earn (P2-5), so every source gets `ga~k~X`;
 * - otherwise the first source keeps X (any receipts under X can only be a
 *   partial claim of that same earn, so only missing effects apply), and
 *   the rest get `ga~k~X`.
 *
 * k is the smallest value whose id is not already used in this store.
 * Everything is derived from the tasks state alone, so re-running over the
 * same snapshot (e.g. after the write carrying the adoption failed) gives
 * the same ids: one earn can never acquire two usable ids. Returns null
 * when there is nothing to adopt.
 */
/** Every reward id this tasks state already uses. */
function usedRewardIds(
  s: Pick<
    TasksState,
    | "pendingRewards"
    | "taskProgress"
    | "unsettledGrants"
    | "appliedRewardGrants"
  >,
): Set<string> {
  const used = new Set<string>([
    ...s.pendingRewards.map((r) => r.id),
    ...s.unsettledGrants.map((g) => g.id),
    ...Object.keys(s.appliedRewardGrants),
  ]);
  for (const p of Object.values(s.taskProgress)) {
    if (p.rewardInfo?.earnId) used.add(p.rewardInfo.earnId);
  }
  return used;
}

/**
 * An earn's id when the allocator cannot issue one:
 * `gp~${rollDate}:${taskId}~${time}${random}`, unused in this tasks state.
 * It is written in the same set() that makes the reward claimable, so it
 * exists on disk exactly when the earn does, and is carried unchanged
 * through rollover, claim, failed writes, restart, hydration and clock
 * changes: one earn, one id, for its whole life. (Math.random is not a
 * CSPRNG; it only needs to keep ids of different earns apart, which the
 * time, roll date, task and the unused check already mostly do.)
 */
function fallbackEarnId(
  s: Pick<
    TasksState,
    | "dailyRollDate"
    | "pendingRewards"
    | "taskProgress"
    | "unsettledGrants"
    | "appliedRewardGrants"
  >,
  taskId: string,
): string {
  const used = usedRewardIds(s);
  for (;;) {
    const id = `gp~${s.dailyRollDate}:${taskId}~${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    if (!used.has(id)) return id;
  }
}

export function adoptLegacySources(
  s: AdoptionInput,
): Pick<TasksState, "pendingRewards" | "taskProgress"> | null {
  type Source =
    { kind: "pending"; index: number } | { kind: "today"; taskId: string };
  const groups = new Map<string, Source[]>();
  const add = (x: string, src: Source) => {
    const list = groups.get(x);
    if (list) list.push(src);
    else groups.set(x, [src]);
  };
  s.pendingRewards.forEach((r, index) => {
    if (!r.id.includes("~")) add(r.id, { kind: "pending", index });
  });
  for (const taskId of Object.keys(s.taskProgress).sort()) {
    const p = s.taskProgress[taskId];
    if (p.state !== "reward_ready" || !p.rewardInfo) continue;
    if (typeof p.rewardInfo.earnId === "string") continue;
    add(`${s.dailyRollDate}:${taskId}`, { kind: "today", taskId });
  }
  if (groups.size === 0) return null;

  const used = usedRewardIds(s);
  const intentIds = new Set(s.unsettledGrants.map((g) => g.id));

  const pendingRewards = [...s.pendingRewards];
  const taskProgress = { ...s.taskProgress };
  for (const [x, sources] of groups) {
    // A retired stub is a trace too (receipt retention): X was claimed.
    const traced =
      !!s.appliedRewardGrants[x]?.history ||
      isRetiredStub(s.appliedRewardGrants[x]) ||
      intentIds.has(x);
    let k = 0;
    sources.forEach((src, i) => {
      let id = x;
      if (i > 0 || traced) {
        do {
          k += 1;
          id = `ga~${k}~${x}`;
        } while (used.has(id));
        used.add(id);
      }
      if (src.kind === "pending") {
        pendingRewards[src.index] = { ...pendingRewards[src.index], id };
      } else {
        const p = taskProgress[src.taskId];
        taskProgress[src.taskId] = {
          ...p,
          rewardInfo: { ...p.rewardInfo!, earnId: id },
        };
      }
    });
  }
  return { pendingRewards, taskProgress };
}

export function migrateTasksState(persistedState: any): any {
  return {
    ...persistedState,
    taskProgress: persistedState?.taskProgress ?? {},
    pendingRewards: persistedState?.pendingRewards ?? [],
    unsettledGrants: persistedState?.unsettledGrants ?? [],
    appliedRewardGrants: persistedState?.appliedRewardGrants ?? {},
  };
}

const TASK_STATES: readonly TaskState[] = [
  "idle",
  "pending_photo",
  "waiting",
  "reward_ready",
  "claimed",
];

const LOCAL_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The fields a preset task, history entry, and reward all share. */
function pickTaskFields(source: unknown): PresetTask | null {
  if (!isRecord(source)) return null;
  if (typeof source.id !== "string" || typeof source.label !== "string") {
    return null;
  }
  return {
    id: source.id,
    label: source.label,
    category: stringOr(source.category, "other") as TaskCategory,
    pointValue: Math.max(0, finiteNumberOr(source.pointValue, 0)),
  };
}

function pickHistoryTask(source: unknown): CleaningTask | null {
  const base = pickTaskFields(source);
  if (!base || !isRecord(source)) return null;
  const completedAt = finiteNumberOr(source.completedAt, NaN);
  if (!Number.isFinite(completedAt)) return null;
  return { ...base, completedAt };
}

function pickRewardInfo(source: unknown): TaskProgress["rewardInfo"] {
  if (!isRecord(source)) return undefined;
  const finalPoints = finiteNumberOr(source.finalPoints, NaN);
  if (!Number.isFinite(finalPoints)) return undefined;
  return {
    ...(source as NonNullable<TaskProgress["rewardInfo"]>),
    basePoints: finiteNumberOr(source.basePoints, finalPoints),
    pointsMultiplier: finiteNumberOr(source.pointsMultiplier, 1),
    finalPoints,
    earnId: typeof source.earnId === "string" ? source.earnId : undefined,
    // A pending flag without an id (never written by a released build) is
    // dropped; the entry is then a legacy source and adopted.
    idPending:
      source.idPending === true && typeof source.earnId === "string"
        ? true
        : undefined,
  };
}

function pickProgress(source: unknown): TaskProgress | null {
  if (!isRecord(source)) return null;
  const waitStartedAt = finiteNumberOr(source.waitStartedAt, NaN);
  const rewardInfo = pickRewardInfo(source.rewardInfo);
  return {
    state: oneOf(source.state, TASK_STATES, "idle"),
    hasPhoto: booleanOr(source.hasPhoto, false),
    ...(typeof source.photoUri === "string"
      ? { photoUri: source.photoUri }
      : {}),
    ...(Number.isFinite(waitStartedAt) ? { waitStartedAt } : {}),
    ...(rewardInfo ? { rewardInfo } : {}),
  };
}

function pickPendingReward(source: unknown): PendingReward | null {
  const base = pickTaskFields(source);
  if (!base || !isRecord(source)) return null;
  const rewardInfo = pickRewardInfo(source.rewardInfo);
  if (!rewardInfo) return null;
  return {
    ...base,
    id: stringOr(source.id, base.id),
    taskId: stringOr(source.taskId, base.id),
    earnedDate: stringOr(source.earnedDate, ""),
    hasPhoto: booleanOr(source.hasPhoto, false),
    rewardInfo,
  };
}

function pickUnsettledGrant(source: unknown): UnsettledRewardGrant | null {
  const reward = pickPendingReward(source);
  if (!reward || !isRecord(source)) return null;
  return {
    ...reward,
    claimedAt: finiteNumberOr(source.claimedAt, Date.now()),
    countsTowardActivity: booleanOr(source.countsTowardActivity, false),
  };
}

type PersistedTasksState = Pick<
  TasksState,
  | "tasks"
  | "dailyRoll"
  | "dailyRollDate"
  | "taskProgress"
  | "pendingRewards"
  | "unsettledGrants"
  | "appliedRewardGrants"
>;

/**
 * Give a persisted tasks record — same version, migrated, or damaged — a
 * shape the store can run on. A roll that cannot be read is regenerated for
 * its date (the roll is a pure function of the date), so today's chores are
 * always on screen. Exported for tests.
 */
export function sanitizeTasksPersisted(
  persisted: unknown,
): PersistedTasksState {
  const src = recordOr(persisted);
  const storedDate = stringOr(src.dailyRollDate, "");
  const dailyRollDate = LOCAL_DAY.test(storedDate) ? storedDate : todayStr();
  const roll = arrayOr(src.dailyRoll)
    .map(pickTaskFields)
    .filter((t): t is PresetTask => t !== null);
  const taskProgress: Record<string, TaskProgress> = {};
  for (const [taskId, progress] of Object.entries(recordOr(src.taskProgress))) {
    const clean = pickProgress(progress);
    if (clean) taskProgress[taskId] = clean;
  }
  return {
    tasks: arrayOr(src.tasks)
      .map(pickHistoryTask)
      .filter((t): t is CleaningTask => t !== null),
    dailyRoll: roll.length > 0 ? roll : getDailyRoll(dailyRollDate),
    dailyRollDate,
    taskProgress,
    pendingRewards: arrayOr(src.pendingRewards)
      .map(pickPendingReward)
      .filter((r): r is PendingReward => r !== null),
    unsettledGrants: arrayOr(src.unsettledGrants)
      .map(pickUnsettledGrant)
      .filter((g): g is UnsettledRewardGrant => g !== null),
    appliedRewardGrants: recordOfRecords(
      src.appliedRewardGrants,
    ) as TasksState["appliedRewardGrants"],
  };
}

function mergeTasksState(persisted: unknown, current: TasksState): TasksState {
  if (persisted === undefined) return current;
  return { ...current, ...sanitizeTasksPersisted(persisted) };
}

export const useTasksStore = create<TasksState>()(
  persist(
    (set, get) => ({
      tasks: [],
      dailyRoll: getDailyRoll(todayStr()),
      dailyRollDate: todayStr(),
      taskProgress: {},
      pendingRewards: [],
      unsettledGrants: [],
      appliedRewardGrants: {},

      addTask: (task) => set((s) => ({ tasks: [task, ...s.tasks] })),
      removeTask: (id) =>
        set((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) })),
      clearHistory: () => set({ tasks: [] }),

      refreshDailyRoll: () => {
        const today = todayStr();
        if (get().dailyRollDate === today) return;
        // Legacy sources get their final ids under the roll date they were
        // earned on, before rollover moves them into the pending queue.
        get().adoptLegacyRewardSources();
        const s = get();

        // Zero-shame rule: a reward that was earned but not tapped before the
        // day rolled over must not vanish. Harvest reward_ready entries into
        // the persistent queue before the per-day progress map resets.
        const carried: PendingReward[] = [];
        // A time lock in flight is wall-clock based, anchored to its
        // waitStartedAt. The day rolling over mid-wait must neither restart it
        // nor throw the wait away, so the entry carries over untouched — and
        // its task carries into the new roll, keeping the timer on screen so
        // it can still finish (immediately, if the wait already elapsed).
        const carriedProgress: Record<string, TaskProgress> = {};
        const carriedTasks: PresetTask[] = [];
        for (const [taskId, progress] of Object.entries(s.taskProgress)) {
          const task =
            s.dailyRoll.find((t) => t.id === taskId) ??
            PRESET_TASKS.find((t) => t.id === taskId);
          if (!task) continue;
          if (progress.state === "waiting") {
            carriedProgress[taskId] = progress;
            carriedTasks.push(task);
            continue;
          }
          if (progress.state !== "reward_ready" || !progress.rewardInfo)
            continue;
          carried.push({
            // The earn's own id, unchanged (adoption gave legacy ones theirs).
            id: todayRewardId(s, taskId, progress),
            taskId,
            label: task.label,
            category: task.category,
            pointValue: task.pointValue,
            earnedDate: s.dailyRollDate,
            hasPhoto: progress.hasPhoto,
            rewardInfo: progress.rewardInfo,
          });
        }

        const nextRoll = getDailyRoll(today);
        const nextRollIds = new Set(nextRoll.map((t) => t.id));

        set({
          dailyRoll: [
            ...nextRoll,
            ...carriedTasks.filter((t) => !nextRollIds.has(t.id)),
          ],
          dailyRollDate: today,
          taskProgress: carriedProgress,
          pendingRewards: [...s.pendingRewards, ...carried],
        });
      },

      adoptLegacyRewardSources: () => {
        const adopted = adoptLegacySources(get());
        if (adopted) set(adopted);
      },

      setTaskProgress: (taskId, progress) =>
        set((s) => {
          let next = progress;
          // The earn: fix the reward's transaction id in the same set() that
          // makes it claimable. A reward already earned keeps its id.
          if (
            progress.state === "reward_ready" &&
            progress.rewardInfo &&
            !progress.rewardInfo.earnId
          ) {
            const prev = s.taskProgress[taskId];
            const kept =
              prev?.state === "reward_ready" ? prev.rewardInfo : undefined;
            const allocated = kept?.earnId
              ? undefined
              : allocateTransactionId("g");
            // No allocator id (saves not all read, or the sequence
            // exhausted): never a legacy id. Fix a fallback id now and hold
            // the claim until transactions are available.
            const earnId =
              kept?.earnId ?? allocated ?? fallbackEarnId(s, taskId);
            const idPending = kept?.earnId
              ? kept.idPending
              : allocated
                ? undefined
                : true;
            next = {
              ...progress,
              rewardInfo: {
                ...progress.rewardInfo,
                earnId,
                ...(idPending ? { idPending } : {}),
              },
            };
          }
          return { taskProgress: { ...s.taskProgress, [taskId]: next } };
        }),

      claimTaskReward: (taskId) => {
        if (!get().taskProgress[taskId]?.rewardInfo?.earnId) {
          get().adoptLegacyRewardSources();
        }
        const s = get();
        let progress = s.taskProgress[taskId];
        if (
          progress?.state === "reward_ready" &&
          progress.rewardInfo?.idPending
        ) {
          // Its id is already fixed; only the claim waits until
          // transactions are available (the reward stays ready).
          if (!transactionIdsAvailable()) return null;
          progress = {
            ...progress,
            rewardInfo: claimedInfo(progress.rewardInfo),
          };
        }
        if (progress?.state !== "reward_ready" || !progress.rewardInfo) {
          return null;
        }
        const task = lookupTask(s, taskId);
        if (!task) return null;
        const grant: UnsettledRewardGrant = {
          id: todayRewardId(s, taskId, progress),
          taskId,
          label: task.label,
          category: task.category,
          pointValue: task.pointValue,
          earnedDate: s.dailyRollDate,
          hasPhoto: progress.hasPhoto,
          rewardInfo: progress.rewardInfo,
          claimedAt: Date.now(),
          countsTowardActivity: true,
        };
        set({
          taskProgress: {
            ...s.taskProgress,
            [taskId]: { ...progress, state: "claimed" },
          },
          unsettledGrants: [...s.unsettledGrants, grant],
        });
        return progress;
      },

      claimPendingReward: (id) => {
        const s = get();
        const reward = s.pendingRewards.find((r) => r.id === id);
        if (!reward) return null;
        if (reward.rewardInfo.idPending && !transactionIdsAvailable()) {
          return null; // held until transactions are available; kept
        }
        const grant: UnsettledRewardGrant = {
          id: reward.id,
          taskId: reward.taskId,
          label: reward.label,
          category: reward.category,
          pointValue: reward.pointValue,
          earnedDate: reward.earnedDate,
          hasPhoto: reward.hasPhoto,
          rewardInfo: claimedInfo(reward.rewardInfo),
          claimedAt: Date.now(),
          countsTowardActivity: false,
        };
        set({
          pendingRewards: s.pendingRewards.filter((r) => r.id !== id),
          unsettledGrants: [...s.unsettledGrants, grant],
        });
        return reward;
      },

      applyRewardGrantHistory: (grant) => {
        set((s) => {
          if (s.appliedRewardGrants[grant.id]?.history) return {};
          const task: CleaningTask = {
            id: grant.taskId,
            label: grant.label,
            category: grant.category,
            pointValue: grant.pointValue,
            completedAt: grant.claimedAt,
          };
          return {
            tasks: [task, ...s.tasks],
            appliedRewardGrants: {
              ...s.appliedRewardGrants,
              // `at`: when the claim settled, so retention can age a grant
              // by its claim rather than its earn (an id records the earn).
              [grant.id]: {
                ...s.appliedRewardGrants[grant.id],
                history: true,
                at: grant.claimedAt,
              },
            },
          };
        });
      },

      clearUnsettledGrant: (id) =>
        set((s) => ({
          unsettledGrants: s.unsettledGrants.filter((g) => g.id !== id),
        })),
    }),
    {
      name: "mm-tasks",
      storage: createSafeStorage(),
      version: 3,
      merge: captureLaunchView("mm-tasks", mergeTasksState),
      // v0 → v1: per-task progress is now persisted; older state just starts
      // with an empty progress map.
      // v1 → v2: uncollected rewards carry across rollovers; older state
      // starts with an empty queue.
      // v2 → v3: reserved grants persist as an intent log so a crash between
      // claim and player/pet writes can still complete the grant.
      migrate: safeMigrate("mm-tasks", migrateTasksState),
      // After AsyncStorage rehydration, refresh the roll if the device date has
      // moved past the stored roll date (e.g. app left open overnight).
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        // Adoption first: rollover and recovery must see final ids.
        guardHydrationStep("mm-tasks", () => {
          state.adoptLegacyRewardSources();
          state.refreshDailyRoll();
        });
      },
    },
  ),
);
