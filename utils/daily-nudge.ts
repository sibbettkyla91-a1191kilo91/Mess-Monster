import { AppState, type AppStateStatus, Platform } from "react-native";

import { canWriteSave } from "@/store/persist-health";
import { usePlayerStore } from "@/store/use-player-store";
import {
  loadNotifications as getNotifications,
  type NotificationsApi as Notifications,
} from "@/utils/notifications-api";
import { localDayString } from "@/utils/local-day";

/**
 * Gentle daily nudge notifications (local, Expo Go compatible).
 *
 * Scheme: at most ONE notification per day, at NUDGE_HOUR local time, and
 * only on days the monster hasn't been cared for yet. We schedule the next
 * NUDGE_WINDOW_DAYS eligible evenings ahead; every care action and every
 * app launch wipes and reschedules the window. If the app is never
 * reopened, nudges stop after the window — we don't pester lapsed players.
 *
 * Consent (audit F-02): reminders are OFF until the player turns them on in
 * Care settings. Phone permission on its own is not consent. Nothing is
 * scheduled unless BOTH are true:
 *   1. the player's save has been read this session and says
 *      remindersOptedIn === true (a save that could not be read counts as
 *      "no"), and
 *   2. the phone currently grants notification permission.
 * Every scheduling path in the app — care actions, app launch, settings —
 * goes through rescheduleDailyNudges, so this one check covers them all.
 * When either is missing, our own nudges are cancelled; notifications that
 * are not ours (other ids) are never touched.
 *
 * Reminders are a courtesy only: nothing about health, happiness, rewards,
 * evolution or progression reads or changes them.
 *
 * The fixed evening hour doubles as a quiet-hours guarantee: nothing ever
 * fires early in the morning or late at night.
 *
 * Expo Go note (SDK 53+): remote push was removed from Expo Go, but local
 * scheduled notifications like these remain fully supported. Remote push,
 * if ever needed, requires a development build.
 */

export const NUDGE_HOUR = 18; // 6pm local
const NUDGE_WINDOW_DAYS = 3;
const NUDGE_ID_PREFIX = "daily-nudge-";
const CHANNEL_ID = "gentle-reminders";

/** The only notification ids Mess Monster ever schedules or cancels. */
export const NUDGE_IDS: readonly string[] = Array.from(
  { length: NUDGE_WINDOW_DAYS },
  (_, i) => `${NUDGE_ID_PREFIX}${i}`,
);

// Zero-shame copy: an invitation, never guilt or urgency.
const NUDGE_MESSAGES: {
  title: (name: string) => string;
  body: (name: string) => string;
}[] = [
  {
    title: (name) => `${name} says hi 👋`,
    body: () => "No pressure — even a two-minute tidy makes their day.",
  },
  {
    title: () => "A little mess, a little magic ✨",
    body: (name) => `${name} would love a tiny task together, whenever suits.`,
  },
  {
    title: (name) => `${name} was just thinking of you 💚`,
    body: () =>
      "One small chore keeps the cozy going. Only if you feel like it!",
  },
];

/**
 * Every change to our scheduled nudges runs one at a time, in order. Without
 * this, a reschedule that started before the player switched reminders off
 * could finish after the switch-off cancelled everything and leave nudges
 * behind. Jobs catch their own errors, so the chain never breaks.
 */
let nudgeQueue: Promise<void> = Promise.resolve();
function oneAtATime(job: () => Promise<void>): Promise<void> {
  const run = nudgeQueue.then(job, job);
  nudgeQueue = run.catch(() => undefined);
  return run;
}

/**
 * How long we wait on any one phone call before moving on (audit C-01).
 *
 * The phone can fail to answer at all: on Android every schedule or cancel is
 * handed to a background receiver that runs it on its own thread, and if
 * that receiver never reports back the call simply never finishes. Waiting
 * forever would stall every later reminder job, including a switch-off.
 *
 * Giving up only stops the WAITING. The notifications library has no way to
 * cancel a call already handed to the phone, so it may still take effect
 * later. A call that changes the phone (schedule / cancel) and answers after
 * we gave up therefore queues one repair job, which re-applies the player's
 * latest choice through the normal path below.
 */
export const PHONE_WAIT_MS = 15_000;

/** At most this many repairs in a row may be set off by late answers. */
const MAX_LATE_REPAIRS = 2;

class PhoneDidNotAnswer extends Error {
  constructor() {
    super(`the phone did not answer within ${PHONE_WAIT_MS} ms`);
  }
}

/** Something this session may have left the phone out of step. */
let repairNeeded = false;
/** Counts timeouts, refusals and failures; a job is clean if it doesn't move. */
let trouble = 0;
/** Repairs set off by late answers since the last clean job. */
let lateRepairs = 0;
let repairQueued = false;
/** The most recent re-plan request, so a repair can re-apply it. */
let lastPlan: { monsterName: string; caredDay: string | null } | null = null;

function noteTrouble() {
  trouble += 1;
  repairNeeded = true;
}

/**
 * Wait for one phone call, but no longer than PHONE_WAIT_MS. The timer is
 * always cleared once the call answers, and an answer that arrives after we
 * gave up (success OR failure) is absorbed here, so it can never surface as
 * an unhandled rejection.
 */
function waitOnPhone<T>(
  call: () => Promise<T>,
  changesPhone: boolean,
): Promise<T> {
  let op: Promise<T>;
  try {
    op = Promise.resolve(call());
  } catch (e) {
    op = Promise.reject(e);
  }
  return new Promise<T>((resolve, reject) => {
    let gaveUp = false;
    const timer = setTimeout(() => {
      gaveUp = true;
      noteTrouble();
      reject(new PhoneDidNotAnswer());
    }, PHONE_WAIT_MS);
    const answered = (settle: () => void) => {
      if (!gaveUp) {
        clearTimeout(timer);
        settle();
      } else if (changesPhone) {
        repairAfterLateAnswer();
      }
    };
    op.then(
      (value) => answered(() => resolve(value)),
      (error: unknown) => answered(() => reject(error)),
    );
  });
}

/**
 * A schedule or cancel finished after we stopped waiting, so the phone may
 * now disagree with the player's latest choice (a reminder back after "off",
 * or one gone after "on"). Queue one repair. Bounded: if late answers keep
 * coming without a clean job in between, stop and leave the repair to the
 * next foreground, care action or launch.
 */
function repairAfterLateAnswer() {
  repairNeeded = true;
  if (lateRepairs >= MAX_LATE_REPAIRS) return;
  lateRepairs += 1;
  queueRepair();
}

/** Queue one repair job; requests made while one is waiting share it. */
function queueRepair() {
  if (repairQueued) return;
  repairQueued = true;
  void oneAtATime(async () => {
    repairQueued = false;
    const N = await getNotifications();
    if (!N) return;
    if (lastPlan) {
      await replan(
        N,
        lastPlan.monsterName,
        lastPlan.caredDay === localDayString(),
      );
    } else if (!playerConsented()) {
      await clearOurs(N);
    }
    // Consent on but nothing planned yet this session: the launch / care /
    // settings paths always plan first, so nothing to re-apply here.
  });
}

/**
 * Run a reminder job and record whether it finished cleanly. A clean job
 * means the phone now matches the player's choice, so no repair is owed.
 */
async function tracked(job: () => Promise<void>): Promise<void> {
  const before = trouble;
  await job();
  if (trouble === before) {
    repairNeeded = false;
    lateRepairs = 0;
  }
}

/**
 * Coming back to the app is a natural, player-paced moment to repair what an
 * earlier job could not finish (a call that never answered, a refused
 * cancel, a failed schedule). Only runs when such a repair is owed and the
 * player's save has been read, so it adds no work, prompts or save risk to a
 * normal foreground. Never asks for permission.
 */
export function repairRemindersIfNeeded(): boolean {
  if (!repairNeeded || !canWriteSave("mm-player")) return false;
  lateRepairs = 0; // player-paced, not a late-answer chain
  queueRepair();
  return true;
}

/** True when an earlier reminder job may have left the phone out of step. */
export function remindersNeedRepair(): boolean {
  return repairNeeded;
}

let foregroundWatch: { remove: () => void } | null = null;
function watchForeground() {
  if (foregroundWatch) return;
  let previous: AppStateStatus = AppState.currentState;
  foregroundWatch = AppState.addEventListener("change", (next) => {
    const returning =
      (previous === "background" || previous === "inactive") &&
      next === "active";
    previous = next;
    if (returning) repairRemindersIfNeeded();
  });
}

/**
 * Has the player said yes, in this app? Only a save this session has
 * actually read counts: an unreadable or still-loading save means no.
 */
function playerConsented(): boolean {
  if (!canWriteSave("mm-player")) return false;
  return usePlayerStore.getState().remindersOptedIn === true;
}

/**
 * Cancel each of our ids on its own: one the phone refuses to cancel must not
 * stop the others from being removed. Returns how many could not be cancelled
 * (the next launch, care action or switch-off tries them again).
 */
async function cancelOurNudges(N: Notifications): Promise<number> {
  let failed = 0;
  for (const id of NUDGE_IDS) {
    try {
      await waitOnPhone(() => N.cancelScheduledNotificationAsync(id), true);
    } catch (e) {
      failed += 1;
      if (!(e instanceof PhoneDidNotAnswer)) noteTrouble();
      if (__DEV__) console.warn(`[Nudge] cancel ${id} failed:`, e);
    }
  }
  return failed;
}

/**
 * The reminders switch can be flipped while an earlier flip is still waiting
 * on the phone (its permission answer). Each flip takes a number; a turn-on
 * only takes effect if no later flip has happened since it began, so the
 * player's most recent choice always wins.
 */
let latestReminderChange = 0;
export function beginReminderChange(): number {
  latestReminderChange += 1;
  return latestReminderChange;
}
export function isLatestReminderChange(change: number): boolean {
  return change === latestReminderChange;
}

/**
 * Set the foreground handler and Android channel. Called once at app start.
 * Deliberately does NOT request permission or schedule anything — that only
 * happens when the player turns reminders on in Care settings.
 */
export async function initNotifications(): Promise<void> {
  const N = await getNotifications();
  if (!N) return;
  watchForeground();
  try {
    N.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: false,
        shouldSetBadge: false,
      }),
    });
    if (Platform.OS === "android") {
      await N.setNotificationChannelAsync(CHANNEL_ID, {
        name: "Gentle reminders",
        importance: N.AndroidImportance.DEFAULT,
      });
    }
  } catch (e) {
    if (__DEV__) console.warn("[Nudge] init failed:", e);
  }
}

/**
 * What the phone currently allows, without ever showing a prompt.
 *   granted     — notifications may be shown
 *   ask         — not allowed yet; the phone would still show its prompt
 *   blocked     — not allowed, and only phone settings can change it
 *   unavailable — notifications aren't supported here (web, errors)
 */
export type NudgePermission = "granted" | "ask" | "blocked" | "unavailable";

export async function getNudgePermission(): Promise<NudgePermission> {
  const N = await getNotifications();
  if (!N) return "unavailable";
  try {
    const perm = await waitOnPhone(() => N.getPermissionsAsync(), false);
    if (perm.granted) return "granted";
    return perm.canAskAgain ? "ask" : "blocked";
  } catch (e) {
    if (__DEV__) console.warn("[Nudge] permission check failed:", e);
    return "unavailable";
  }
}

/**
 * Ask the phone for notification permission. Only ever called when the
 * player taps to turn reminders on. Returns true if already granted; never
 * shows the phone's prompt again once the phone says it can't ask again.
 */
export async function requestNudgePermission(): Promise<boolean> {
  const N = await getNotifications();
  if (!N) return false;
  try {
    const existing = await waitOnPhone(() => N.getPermissionsAsync(), false);
    if (existing.granted) return true;
    if (!existing.canAskAgain) return false;
    // Not time-limited: this is the phone's prompt, and the player may take
    // as long as they like to answer it. It runs outside the reminder queue,
    // so a slow answer never holds up other reminder work.
    const { granted } = await N.requestPermissionsAsync();
    return granted;
  } catch (e) {
    if (__DEV__) console.warn("[Nudge] permission request failed:", e);
    return false;
  }
}

/**
 * Remove every reminder Mess Monster scheduled (only NUDGE_IDS — nothing
 * else on the phone). Used when the player turns reminders off.
 */
export function cancelDailyNudges(): Promise<void> {
  return oneAtATime(async () => {
    const N = await getNotifications();
    if (!N) return;
    await clearOurs(N);
  });
}

function clearOurs(N: Notifications): Promise<void> {
  return tracked(async () => {
    await cancelOurNudges(N);
  });
}

/**
 * Wipe and re-plan the nudge window. Safe to fire-and-forget from any care
 * action or app launch: without the player's consent or the phone's
 * permission it only clears our own nudges and schedules nothing.
 *
 * Ids are fixed (NUDGE_IDS) and every run clears them first, so repeated or
 * overlapping calls can never stack up duplicate reminders.
 *
 * @param monsterName display name for the copy ("" falls back generically)
 * @param caredToday  true skips today's slot and starts tomorrow
 */
export function rescheduleDailyNudges(
  monsterName: string,
  caredToday: boolean,
): Promise<void> {
  lastPlan = {
    monsterName,
    caredDay: caredToday ? localDayString() : null,
  };
  return oneAtATime(async () => {
    const N = await getNotifications();
    if (!N) return;
    await replan(N, monsterName, caredToday);
  });
}

function replan(
  N: Notifications,
  monsterName: string,
  caredToday: boolean,
): Promise<void> {
  return tracked(async () => {
    try {
      await cancelOurNudges(N);
      if (!playerConsented()) return;
      const perm = await waitOnPhone(() => N.getPermissionsAsync(), false);
      if (!perm.granted) return;

      const now = new Date();
      const first = new Date(now);
      first.setHours(NUDGE_HOUR, 0, 0, 0);
      if (caredToday || first <= now) first.setDate(first.getDate() + 1);

      const name = monsterName || "Your monster";
      for (let i = 0; i < NUDGE_WINDOW_DAYS; i++) {
        const fireDate = new Date(first);
        fireDate.setDate(first.getDate() + i);
        const msg = NUDGE_MESSAGES[fireDate.getDate() % NUDGE_MESSAGES.length];
        // Re-check before every one: if the player switched reminders off
        // while this run was under way, stop and take back what it added.
        if (!playerConsented()) {
          await cancelOurNudges(N);
          return;
        }
        await waitOnPhone(
          () =>
            N.scheduleNotificationAsync({
              identifier: NUDGE_IDS[i],
              content: {
                title: msg.title(name),
                body: msg.body(name),
              },
              trigger: {
                type: N.SchedulableTriggerInputTypes.DATE,
                date: fireDate,
                channelId: CHANNEL_ID,
              },
            }),
          true,
        );
      }
    } catch (e) {
      if (!(e instanceof PhoneDidNotAnswer)) noteTrouble();
      if (__DEV__) console.warn("[Nudge] scheduling failed:", e);
    }
  });
}
