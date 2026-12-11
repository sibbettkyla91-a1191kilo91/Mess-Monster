# Mess Monster — Transaction Receipt Retention and Replay Safety

**Design proposal for review. Nothing in this document has been implemented.**

| | |
|---|---|
| Date | 2026-12-04 |
| Author | Claude (lead engineer) |
| For review by | ChatGPT (primary), Claude Fable (independent) |
| Code base | `main` at `942191dd75319c3cb2e2aaa67d8657664bfa47cf`, tree `c3643d62fac93443093d936eec8371711140cda5` |
| Working branch | `feat/receipt-retention` (at 942191d, no commits, no changes) |
| Stop gate | No transaction behaviour has been changed. Implementation waits for review. |
| Evidence | `SOURCE_EVIDENCE.md` in this folder (file and line references for every claim below) |

---

## 0. Plain-language summary (for the owner)

Every time the app gives a reward, sells a shop item or feeds a monster, it changes
several separate save files. A crash part-way through could leave a reward half-given.
To guard against that, the app writes a small **receipt** in each save file for each
step it finishes. When the app starts, it checks the receipts and finishes anything
half-done. Without receipts, it might repeat a step instead.

The problem is that **receipts are never thrown away**. Each day of normal play adds a
few kilobytes. On a busy phone that adds up to roughly 1.2 MB a year, and the phone's
save database stops accepting writes at 6 MB. Every write also gets slower, because the
app saves the whole file on every tap.

The obvious fix is "delete receipts older than 30 days". **That is not safe in this
app.** For feeding and shop purchases, the start-up check *uses the receipts
themselves* to decide what still needs finishing. Delete the wrong receipt, or delete
one save file's receipt but not another's, and the app would feed the monster again or
hand out an item again. Section 5 gives four concrete ways that simple deletion goes
wrong.

The proposal is a **two-step clean-up**, done only at app start:

1. **Retire.** At one launch, mark old receipts for fully finished transactions as
   "retired". The start-up check ignores retired receipts as triggers for new work,
   but they still count as proof that each step happened.
2. **Delete.** At a later launch, delete a transaction's receipts only if *what was
   actually read from the phone's storage* at that launch shows every one of them
   already retired and nothing about that transaction still pending.

Because a retired receipt can never cause work, it does not matter if the deletion is
interrupted half-way, or if one save file's write fails while another succeeds. The
leftovers are harmless and get cleaned up at a later launch. The 30-day age only
decides *when* clean-up happens; safety never depends on the clock.

It should be released in two app versions: first a version that only *understands*
"retired", then a version that actually retires and deletes. That way an older copy of
the app can never misread a cleaned-up save.

**Still not covered by this proposal:** the task history list also grows forever, by
about 118 bytes per claimed task. That is a product decision, not a safety fix
(section 10).

---

## 1. Current receipt lifecycle

### 1.1 Storage model (what a "write" is)

- There are four persisted Zustand stores, each saved as **one AsyncStorage row**:

  | Key | Version |
  |---|---|
  | `mm-tasks` | v3 |
  | `mm-player` | v6 |
  | `mm-pet` | v4 |
  | `mm-store-owned` | v4 |

  Evidence: E-1.
- Every `set()` on a store serializes the **whole** store (`partialize`) and calls
  `setItem` (`store/safe-persist.ts:130-137`). So each store's on-disk value is always a
  complete, consistent snapshot of memory as of *some* `set()`. Evidence: E-2.
- A failed write is reported and swallowed, and progress stays in memory
  (`safe-persist.ts:132-136`). The next successful write of that same store repairs it.
- **Across stores there is no atomicity.** A user action that touches three stores is
  three independent row writes. After a crash, or a failed write followed by a
  successful write to a *different* store, any subset of them may be on disk.
- On Android, AsyncStorage 2.2.0 runs every operation through one `SerialExecutor`, so
  writes from one process land in submission order. Each `multiSet` is a single SQLite
  transaction. The database is capped at **6 MB** by default (`config.gradle:89-94`).
  Evidence: E-3.
- Read-safety (Phase 1): `setItem` is a no-op for any store this session has not
  successfully read (`canWriteSave`, `persist-health.ts:62`). A save that cannot be
  parsed is copied to a backup key and the store starts fresh
  (`safe-persist.ts:117-128`).

### 1.2 The four transaction families

Each family has an **intent** (a durable "this is in progress" record) and
**receipts** (one durable "this step is done" flag per effect, kept in the store that
owns the effect).

| Family | Id | Intent lives in | Receipts |
|---|---|---|---|
| Reward grant (task claim) | `${earnedDate}:${taskId}` | `tasks.unsettledGrants` | player `appliedRewardGrants` {points, activity, streak} · pet `appliedRewardGrants` {tracked, cared, streakMilestone} · tasks `appliedRewardGrants` {history} · store `appliedRewardGrants` {freeItem} |
| Progression milestone | `${monster}:milestone:${level}` | `pet.unsettledMilestones` | player `appliedRewardGrants` {points} · store `appliedRewardGrants` {freeItem}. **Barrier:** `pet.byMonster[m].claimedMilestones` |
| Paid shop purchase | `${Date.now()}:${seq}:${itemId}` | `store.unsettledPurchases` | store `appliedPurchases` {granted} · player `appliedPurchases` {charged, itemId, price, autoConsume, monsterId} · legacy: store {consumed}, pet `appliedPurchases` {cared} |
| Feed | `${Date.now()}:${seq}:feed:${itemId}` | `store.unsettledFeeds` | store `appliedFeeds` {itemId, monsterId, consumed} · pet `appliedFeeds` {fed, itemId, monsterId} |

The player and store `appliedRewardGrants` maps hold **both** grant ids and milestone
ids. A retention pass must tell them apart.

### 1.3 Create, apply and settle, per family

**Reward grant.** Evidence: E-4.

1. Claim: `claimTaskReward` / `claimPendingReward` marks the source claimed (or removes
   the pending reward) **and** appends the intent in the **same tasks `set()`**
   (`use-tasks-store.ts:367-418`).
2. `explore.tsx:151-158` immediately calls `recoverUnsettledGrants()`, the same
   function used for crash recovery. `applyOneGrant` (`recover-unsettled-grants.ts:53-89`)
   runs in this order:
   1. player points
   2. pet tracked
   3. tasks history (prepends a `CleaningTask`)
   4. player activity
   5. streak (player +50, then pet milestone)
   6. pet cared
   7. store free item
   8. `clearUnsettledGrant` (tasks)
   9. `settleMilestonesForSelected()`

   Each effect first checks its own receipt.
3. Recovery is **intent-driven only** (`:97-105`). Receipts never create work. They only
   turn effects into no-ops.

**Milestone.** Evidence: E-5.

1. `reserveMilestone` adds the level to `claimedMilestones` **and** the intent in one
   pet `set()` (`use-pet-store.ts:764-783`).
2. The payout writes the player and store receipts, then clears the intent.
3. Recovery is intent-driven (`progression-milestones.ts:102-120`).
4. `claimedMilestones` is a permanent per-level barrier, so a milestone id can never be
   reserved twice. The whole family is bounded by `levels × 2 monsters`.

**Paid purchase.** Evidence: E-6.

1. `executePaidShopPurchase` (`recover-unsettled-purchases.ts:109-161`):
   - `store.grantPurchase`: intent upsert, `granted` receipt and inventory in one
     store `set()` (`use-store-store.ts:512-559`).
   - Then `player.chargePurchase`: `spentPoints` and the `charged` receipt in one
     player `set()` (`use-player-store.ts:377-396`).
   - Then `clearUnsettledPurchase` (store).
2. **Recovery derives work from receipts**, not only intents. `purchasesToRecover`
   (`:73-97`) rebuilds a purchase from **any player `charged` receipt whose store
   receipt lacks `granted`**, even with no intent anywhere. It then grants the item.
   This is how scenario E ("charge durable, grant missing") is repaired.

**Feed.** Evidence: E-7.

1. `executeFeed` → `applyOneFeed` (`recover-unsettled-feeds.ts:42-61`):
   - `store.beginFeed`: intent plus store receipt with itemId/monsterId
     (`use-store-store.ts:624-642`).
   - Then `pet.applyFeed`: +8 health, +8 happiness and the `fed` receipt
     (`use-pet-store.ts:551-575`).
   - Then `store.consumeFeed`: bag −1 and `consumed` (`use-store-store.ts:644-671`).
   - Then `clearUnsettledFeed`.
2. **Recovery derives work from *either* receipt map.** `feedsToRecover` (`:63-91`)
   takes the union of ids from store intents, store receipts and pet receipts. It
   re-runs any id that is not (store `consumed` **and** pet `fed` **and** no intent).

### 1.4 When recovery runs

- At cold start, once the needed stores have hydrated (`app/_layout.tsx:75-79`):
  - grants, after all 4 stores
  - purchases and feeds, after store, player and pet
  - milestones
- Also on every live claim, through `settleAndDescribe` (`explore.tsx:156`).

### 1.5 Receipts are never removed

No code path deletes an entry from any `applied*` map. The only `{}` assignments are
initial state and migration defaults. Evidence: E-8.

---

## 2. Source file and line references

All references are to `main` at 942191d. The full list with excerpts is in
`SOURCE_EVIDENCE.md`. The index below links each design claim to its evidence id.

| Claim | Evidence |
|---|---|
| Store keys, versions, partialize, sanitize, migrate | E-1 |
| Whole-store writes; swallowed write failures; read-safety gating | E-2 |
| AsyncStorage 2.2.0: serial executor, transactional multiSet, 6 MB cap | E-3 |
| Grant intent and receipts, order, intent-driven recovery | E-4 |
| Milestone barrier and receipts | E-5 |
| Purchase ids, order, receipt-derived recovery | E-6 |
| Feed ids, order, receipt-derived recovery, unknown-item loop | E-7 |
| No receipt deletion anywhere | E-8 |
| Task history growth and its only reader | E-9 |
| Legacy / dead helpers (`applyPurchaseCared`, `consumePurchase`, `checkStreakMilestones`) | E-10 |
| Existing tests covering recovery | E-11 |
| Prior audit and review findings (P1-2, P2-5, R-03, F-04, release-sequence sketch) | E-12 |

---

## 3. Transaction identity and replay model

### 3.1 Can an old identifier be presented again?

| Family | Can the same id be produced again? | What happens today if it is |
|---|---|---|
| Grant `${earnedDate}:${taskId}` | **Yes, indefinitely.** (a) A pending reward never expires, so its id can be claimed years later. (b) After a device date rollback to date D, `getDailyRoll(D)` gives the same tasks with fresh progress, so redoing a task produces `D:taskId` again. | The new intent finds the old receipts and every effect is skipped: **the reward is silently lost** (audit P2-5). It is never duplicated. |
| Milestone `${monster}:milestone:${level}` | Yes (deterministic), but `reserveMilestone` refuses because `claimedMilestones` already holds the level. | No intent is created. Safe by barrier. |
| Purchase `${Date.now()}:${seq}:${itemId}` | Only if the clock returns to the **same millisecond**, with the same per-launch `seq` and the same item. `seq` resets each launch (`:59-63`). Practically negligible but not impossible. | Same as grants: silently a no-op. The live path still returns `true`. |
| Feed `${Date.now()}:${seq}:feed:${itemId}` | Same as purchases. | Same: silently a no-op. |

### 3.2 Replay model: what can cause an effect to be applied

An effect for id X is applied only when **recovery selects X for work** and X's
receipt for that effect is absent. Recovery selects X when:

| | Rule |
|---|---|
| (G) grants | an intent for X exists (tasks) |
| (M) milestones | an intent for X exists (pet) |
| (P) purchases | an intent exists, **or** a player `charged` receipt exists and the store `granted` receipt does not |
| (F) feeds | an intent exists, **or** any store/pet receipt exists and not (store `consumed` and pet `fed` and no intent) |

Rules (P) and (F) are the reason receipt deletion is dangerous. **A receipt is not
only a barrier, it is also a trigger.**

### 3.3 Interrupted transactions (existing behaviour, kept)

Every crash point in every family is recoverable today because:

- each effect is gated on its own receipt;
- each intent is written before or atomically with the first effect;
- for purchases and feeds, the receipts themselves re-derive the work if the intent was
  lost.

The existing tests in E-11 cover these windows. Retention must not weaken any of them.

---

## 4. Why retention is unbounded today

1. **No deletion path exists** (E-8).
2. **Every successful transaction leaves receipts forever.** Measured JSON bytes per
   transaction with realistic ids (script in `analysis/receipt-sizes.js`):

   | Item | Bytes |
   |---|---|
   | Grant receipts (4 stores) | ~219 |
   | Plus task history entry | ~118 |
   | Feed receipts (2 stores) | ~185 |
   | Purchase receipts (2 stores) | ~163 |

   | Profile | Per day | Per year | After 3 years |
   |---|---|---|---|
   | Typical (3 claims, 2 feeds, 0.3 purchases) | ~1.4 KB | ~510 KiB | ~1.5 MiB |
   | Heavy (6 claims, 6 feeds, 2 purchases) | ~3.5 KB | ~1.2 MiB | ~3.6 MiB |

3. **The cost is paid on every tap.** Each `set()` stringifies and writes the whole
   store, so write time and memory grow with the receipt count.
4. **Launch scans grow.** `feedsToRecover` and `purchasesToRecover` iterate every
   receipt on every cold start (audit P1-2).
5. **There is a hard ceiling.**
   - The AsyncStorage database is capped at 6 MB (E-3).
   - Corrupt-save backups (`safe-persist.ts:120`) are full copies and count against
     the same cap.
   - When the cap is hit, every `setItem` fails, is reported, and is swallowed, so
     progress silently stops being saved.
   - Fable F-04 also flags Android's per-row cursor limit, which turns a too-large row
     into a read failure and therefore the Phase 1 recovery screen. That limit was not
     independently re-measured in this investigation. It is an Android platform limit,
     not an AsyncStorage setting.
6. **An extra loop.** A feed with an unknown item (store `consumed`, empty itemId, no
   pet `fed`) does not satisfy the settled test in `feedsToRecover:81`. It is
   re-processed on **every launch**: `beginFeed` re-adds an intent, `consumeFeed` is a
   no-op, then the intent is cleared. That is three extra writes per launch, forever.
   This is safe but wasteful (E-7).

---

## 5. Why simple deletion is unsafe (concrete counter-examples)

The request warned against assuming age- or count-based deletion is safe. Here are
four ways it fails on this code base.

| # | Naive rule | Sequence | Result |
|---|---|---|---|
| U-1 | Delete feed receipts older than 30 days | Pet store write lands, store store write fails or the app is killed | Next launch: store receipt `consumed`, pet receipt missing, so `feedsToRecover` re-applies **+8/+8 for every old feed**. If instead only the store side lands: **one more snack consumed per old feed**. |
| U-2 | Delete purchase receipts older than N | Store `granted` deleted, player `charged` still on disk | `purchasesToRecover` re-grants **every old purchase** (duplicate items). |
| U-3 | Keep the newest K receipts per map | Different maps hold different counts (pet `fed` vs store `consumed`; player `charged` vs store `granted`), so caps cut at different ids | Same as U-1 and U-2, without any crash at all. |
| U-4 | Delete grant receipts with no intent, older than 30 days | **Orphan barrier:** the claim's tasks write failed (source still claimable, no intent on disk), but the player `points` write landed. The orphan receipt is the only thing stopping a second payout. A pending reward never expires. | User claims again, so **points paid twice**. |

U-4 shows that even for intent-driven grants, "no intent" alone does not prove a
transaction is finished. The proof must come from the store that owns the **source**
(tasks).

---

## 6. The proposed mechanism

### 6.1 Terms

- **Launch view (Vₗ):** for each of the four stores, the state that was actually read
  from storage **at this launch**, after migration and sanitizing, before any recovery
  or live action touched it.
- **Retired receipt:** a receipt record with an extra field `retired: true`. All its
  existing flags are kept unchanged.
- **Settled in Vₗ:** a per-family predicate, evaluated only against the launch view:

  | Family | Settled in Vₗ when |
  |---|---|
  | Grant X | Vₗ.tasks has **no intent X** and Vₗ.tasks `appliedRewardGrants[X].history === true`. The history receipt is written in the tasks store after the claim, and a tasks write is a whole-store snapshot, so this proves the source claim was durably consumed in that same snapshot. This closes U-4. |
  | Purchase X | Vₗ.store has **no intent X** and Vₗ.store `appliedPurchases[X].granted === true`. Player `charged` is optional; "grant without charge" is the designed outcome of scenario D. |
  | Feed X | Vₗ.store has **no intent X** and Vₗ.store `appliedFeeds[X].consumed === true`, and either Vₗ.pet `appliedFeeds[X].fed === true` or the store receipt has an empty itemId (the unknown-item case, which already never gets stats). Feeds with no monsterId on any receipt are never settled. Today they are skipped forever, so they stay untouched. |
  | Milestone | **Excluded.** Bounded by levels, protected by `claimedMilestones`. Ids in the shared player/store maps that have no tasks `history` receipt are never considered grants, so milestone receipts are never touched. |

- **Eligible for retirement:** settled in Vₗ **and** settled in live memory at the time
  of the pass, **and** no live intent for X, **and** older than the retention window:
  - grants: by the `earnedDate` in the id;
  - feeds and purchases: by the millisecond prefix of the id;
  - an id with no parseable time is treated as "age unknown" and never retired.

### 6.2 The retention pass (once per cold start)

**Preconditions. The pass returns without doing anything unless all of these hold:**

1. All four stores have hydrated, and `saveReadStatus(name) === "ready"` and
   `canWriteSave(name)` for all four.
2. No store **started fresh because its save was corrupt** this launch, and no store's
   `safeMigrate` **fell back** after a migration error this launch.
   - New signals are needed: a per-store read outcome recorded by `getItem` (`parsed`,
     `absent` or `reset-corrupt`) and by `safeMigrate`.
   - Conservatively, also skip any launch where a store's persisted version was older
     than the current version, so a migration is never pruned in the same launch it
     ran.
3. A launch view was captured for every store, or the store was `absent` (never
   written). Capture point: inside each store's `merge`, which receives the migrated
   persisted state before it is merged into memory. This does not depend on listener
   order.
4. `purchaseInFlight` and `feedInFlight` are false. They always are outside the
   synchronous live paths, but the pass checks anyway.

**Steps, all synchronous, in one JS task:**

1. **Run all four recovery functions first** (`recoverUnsettledGrants`, `…Purchases`,
   `…Feeds`, `…Milestones`). They are idempotent. Calling them here removes any
   dependence on the order of hydration listeners.
2. For each store, compute in one pass over Vₗ:
   - **Delete set:** ids where Vₗ shows no intent for X in any store, and **every**
     receipt record for X present in **any** of the four Vₗ maps of that family has
     `retired: true`, and live memory has no intent for X.
   - **Retire set:** ids eligible for retirement (6.1) that are not already retired in
     Vₗ.
3. Apply **one `set()` per store**, at most four writes per launch. Each `set()`:
   - removes delete-set receipts from that store's maps of that family;
   - adds `retired: true` to retire-set receipts (spreading the existing record).
4. The order of the four writes does not matter for safety (section 7).

**Change to recovery (the reader).**

- `feedsToRecover`: an id with **no intent** and **any** present receipt marked
  `retired` is skipped.
- `purchasesToRecover`: a player `charged` receipt marked `retired` never generates a
  purchase.
- Grants and milestones need no change, because their recovery is intent-driven.
- Effect gates (`fed`, `consumed`, `granted`, `charged`, `points`, …) keep reading the
  existing flags, which retirement never removes. So a retired receipt is still a full
  barrier for any intent that names X.

**Type changes.**

- Each receipt type gains an optional `retired?: true`.
- The sanitizers already keep it: `recordOfRecords` keeps inner records whole
  (`safe-persist.ts:231-239`).
- No store version bump is required. The field is additive, and old saves read as "not
  retired".
- Writers that rewrite a receipt either spread the old record or return early when
  their flag exists:
  - `chargePurchase:380` and `applyFeed:554` return early;
  - grant writers spread.

  So a retired flag cannot be dropped by an idempotent re-application. A test pins
  this (T-15).

### 6.3 Retention window

- The window is about **30 days** (as in the release-sequence sketch).
- It is a **support and diagnostic window, not a safety property.**
  - A clock that jumps forward makes clean-up early, which is still safe.
  - A clock that jumps back makes it late, which is also safe.
- A transaction is never deleted earlier than **two cold starts** after it settled:
  one to retire it, one to delete it.

### 6.4 Bound achieved

- In steady state, receipts on disk are:
  - transactions newer than the window, plus
  - those still awaiting the next cold start, plus
  - a small set that can never be classified, listed below.
- At the heavy profile that is about 30 × 3.5 KB ≈ **105 KB**, instead of growing
  without limit.
- The unclassifiable set (never pruned, by design):
  - grant receipts without a tasks `history` receipt (pre-receipt legacy saves, U-4
    orphans, or saves whose tasks store was reset after corruption);
  - feed receipts with no monsterId;
  - ids with no parseable time;
  - milestone receipts (bounded).

  Each of these comes only from a rare event or a one-time legacy import, so the set
  does not grow with daily play. A dev-only diagnostic should count them (section 9).

---

## 7. Proof that pruned transactions cannot replay

**Model.** Disk state is one snapshot per store, each from some `set()`. Any subset of
a launch's writes may be lost (crash), and a failed write can be followed by a
successful write to another store. So per-store disk states may come from different
moments.

**L1 — retired implies settled on disk.** Only the retention pass sets `retired`, and
only for ids settled in some launch view Vₗ₀. Vₗ₀ is what was read from disk. So at
launch L0, the disk held X settled with no intent.

**L2 — no intent can reappear for a settled id, except by id reuse.**

- After L0, memory starts from Vₗ₀, which has no intent for X.
- Intents are created only by:
  - (a) live actions, with freshly generated ids;
  - (b) recovery's `applyOneFeed`/`applyOnePurchase` (`beginFeed`/`grantPurchase`
    upsert intents), but only for ids recovery selected.
- Recovery never selects a settled or retired X:
  - (G) and (M) need an intent;
  - for (P), a settled X has store `granted`, and a retired `charged` is ignored;
  - for (F), a settled X has both flags, and a retired receipt is ignored.
- So without id reuse (section 3.1), no later disk state of any store holds an intent
  for X.

**L3 — receipt states move only forward.**

- For each store, X's receipt can only go "original → retired → deleted". Nothing
  re-adds an unretired receipt for X: every writer is gated on an intent, and there is
  none (L2).
- The retire pass is gated on Vₗ, so it never retires a receipt that is not
  settled-on-disk.
- The delete pass runs at launch L1 only if **every** present receipt of X in Vₗ₁ is
  retired. So no store's disk for X can be "original" once any store's disk for X is
  "deleted":
  - at L1 every present side was already retired on disk;
  - absent sides were already absent;
  - and nothing can un-retire them (L3).

**Theorem.** At every launch after X was first retired, for **every** combination of
per-store disk states reachable by crashes and failed writes, recovery selects no work
for X (absent id reuse).

- **Grants and milestones:** there is no intent (L2), so there is no work.
- **Purchases:** work needs an unretired player `charged` and a missing store
  `granted`.
  - An unretired `charged` means no side of X has been deleted (L3).
  - With no deletion, the store `granted` is present (settled, and only retire or
    delete touch it).
  - So there is no work.
- **Feeds:** work needs a present receipt that is not retired and not part of a fully
  flagged pair.
  - If any side is deleted, every remaining side is retired (L3), so there is no work.
  - If no side is deleted, each side is original or retired.
    - Both original: the pair is fully flagged (settled), so there is no work.
    - Any retired: the id is skipped.

**Id reuse after deletion** (a grant date-rollback collision, or a same-millisecond
feed or purchase after a clock rollback) behaves as a **new transaction** and applies
normally. That is correct: it represents a genuinely new earned reward, a new
purchase, or a new feed.

- This **fixes** P2-5 for collisions older than the window, where today the reward is
  silently lost.
- Inside the window, the old receipts still exist and the P2-5 behaviour is unchanged
  (lost, never duplicated).
- In a **partial-delete** state (some sides deleted, others retired), a colliding new
  grant would find some retired flags. Those effects would be skipped, so the reward is
  partially lost, never duplicated. This needs all of:
  - a crash during the delete writes;
  - a clock rollback to that exact earned date;
  - redoing that exact task;
  - all before the next cold start finishes the delete.

  It is listed as a limitation.

### 7.1 Crash and ordering analysis of the pass itself

At most four writes per pass, one per store.

| What lands | Disk outcome | Next launch |
|---|---|---|
| None | unchanged | pass repeats |
| Some retire writes, not others | X retired in some stores, original in others | X is still settled and still eligible: the missing sides are retired. Delete is blocked until **all** present sides are retired in Vₗ (L3). |
| Some delete writes, not others | X deleted in some stores, retired in others | Leftovers are all retired, so they are inert (theorem). Deleted at the next launch (the delete condition still holds). |
| Write fails, app keeps running, later write to the same store succeeds | that later write carries the in-memory result | Same as "lands". |
| A store's write keeps failing (for example a full database) | That store's receipts stay | No unsafe state. The pass makes no progress on that store. Others shrink, which frees space. |
| App killed mid-pass (JS is synchronous, so only between native writes) | Covered by the rows above | — |

There is no ordering requirement on the four writes. This matters because ordering is
**not** guaranteed after a failed write (section 1.1).

---

## 8. Migration strategy

1. **Additive data.** `retired?: true` on receipt records.
   - No version bump.
   - Old saves hydrate unchanged.
   - The sanitizers already preserve the field.
2. **Two releases (expand, then contract).**
   - **Release A — reader only.** Recovery ignores retired receipts as triggers
     (section 6.2 "change to recovery"). The capture hooks and read-outcome signals
     ship, but the pass is disabled, so nothing is ever retired. This is safe to ship
     alone: with no retired receipts in any save, behaviour is identical to today.
   - **Release B — writer.** Enable the pass.
   - A user who goes back from B to A is safe, because A understands `retired`.
   - A user who goes back from B to a build **before A** could replay partially
     deleted feeds and purchases (U-1/U-2 shapes). Neither Google Play nor iOS allows
     a store downgrade. `expo-updates` is **not** installed (`package.json`), so there
     is no over-the-air rollback path today. **Dev and test builds installed over a
     newer save are the realistic risk.** The Android acceptance steps must either
     clear app data when installing an older build, or only ever install builds that
     contain release A.
3. **Legacy saves.**
   - Pet feeds migrated from the legacy top-level `appliedFeeds`
     (`use-pet-store.ts:917-946`), legacy `autoConsume` purchases, and pet
     `appliedPurchases.cared` are all ordinary receipts keyed by id. They follow the
     same settled rules.
   - Legacy pet/store purchase receipts are deleted together with their purchase id,
     once the purchase id is deletable.
   - Legacy saves whose shape the sanitizers drop are not changed by this proposal.
4. **First run on an old save.**
   - One launch retires the whole backlog. That is one `set()` per store, so four large
     writes.
   - The next launch deletes it.
   - There is no multi-launch drip, so the cost is paid once.
5. **The pass never touches** intents, `pendingRewards`, `taskProgress`, timers,
   `claimedMilestones`, `claimedStreakMilestones`, inventory, stats or points.

---

## 9. Regression and adversarial tests (proposed, none written)

The tests use the existing in-memory AsyncStorage mock and the store-reload helpers in
`__tests__/store/*-hydration.test.ts`. "Reload" means: rebuild the stores from the mock
storage contents, which simulates a cold start. The crash tests intercept `setItem` to
drop or fail chosen writes.

### Recovery reader

| Id | Test |
|---|---|
| T-1 | A retired feed pair is never selected. Also store-only retired, pet-only retired, store retired with pet deleted, pet retired with store deleted. |
| T-2 | A retired player `charged` with store `granted` absent creates no purchase. An **unretired** one still does (scenario E is unchanged). |
| T-3 | A retired receipt plus a live intent for the same id: the intent is processed, and every effect gate still sees the old flags. No duplicate effect. |

### Settled predicates

| Id | Test |
|---|---|
| T-4 | Grant: no intent and history present: settled. No intent and history absent: **not** settled. This pins U-4, the orphan barrier. |
| T-5 | Purchase: `granted` with no `charged`: settled (scenario D). `charged` with no `granted`: not settled. Intent present: not settled. |
| T-6 | Feed: both flags: settled. Unknown-item (store consumed, empty itemId, pet absent): settled. No monsterId: never settled. Only one side flagged: not settled. |
| T-7 | Milestone ids in the player/store `appliedRewardGrants` maps are never retired or deleted. |

### Pass gating

| Id | Test |
|---|---|
| T-8 | No-op when any store is not `ready`, was reset from corruption this launch, had a migration fallback, or ran a version migration. |
| T-9 | Live memory has an intent that is absent from Vₗ (a live action before the pass): that id is not retired or deleted. |
| T-10 | **Disk-vs-memory divergence:** the intent-clear write failed in the previous session, so disk has the intent and memory does not. Vₗ has the intent, so the id is not retired. After the clear lands, it is retired at the next launch. |

### Crash matrix (adversarial)

| Id | Test |
|---|---|
| T-11 | For each family, for **every subset** of the pass's four writes (16 subsets), reload and assert: no effect applied twice, no inventory or points change, then a second clean launch converges to the receipts deleted. Run for both the retire pass and the delete pass. |
| T-12 | Same, with the writes landing in **reverse and shuffled order** (failed-then-later-success). |
| T-13 | Crash at every write of a live claim, purchase or feed, with old retired and deleted receipts present. Today's crash tests must still pass unchanged. |

### Clock

| Id | Test |
|---|---|
| T-14 | Clock forward 1 year: settled items retire. No unsettled item is touched. Clock back 1 year: nothing retires. Nothing that was retired is restored or replayed. Date rollback to an old earned date after deletion: a re-claim pays once (new transaction). Before deletion: lost, not duplicated (today's P2-5, documented). |

### Field survival

| Id | Test |
|---|---|
| T-15 | Every receipt writer applied to a retired receipt keeps `retired: true`: `chargePurchase`, `applyFeed`, `beginFeed`, `consumeFeed`, `grantPurchase`, all grant writers. Also sanitize and migrate round-trips for all four stores. |

### Legacy saves

| Id | Test |
|---|---|
| T-16 | Pet v3 save with top-level `appliedFeeds`, legacy `autoConsume` purchase intent, and pet `appliedPurchases.cared`: hydrate, pass, reload, pass. No replay, and the legacy receipts are pruned once settled. |

### Size

| Id | Test |
|---|---|
| T-17 | A synthetic 3-year heavy save (about 6,500 grants, 6,500 feeds, 2,200 purchases): after two launches every family is at most window size, the unclassifiable set is unchanged, and all balances, inventory and stats are byte-identical before and after. |
| T-18 | The unknown-item feed is no longer re-processed after it is retired (writes per launch drop to the baseline). |

### Two monsters

| Id | Test |
|---|---|
| T-19 | Nilly and Luna feeds and purchases interleaved. Pruning one monster's transactions never changes the other's slice or bag. |

### Release A on its own

| Id | Test |
|---|---|
| T-20 | With the pass disabled, every existing test in E-11 passes unchanged, and a save containing retired receipts behaves as in T-1 and T-2. |

### Mutation checks (as for C-01)

Each mutation below must be caught by at least one test above:

- drop the `retired` skip in `feedsToRecover`;
- drop it in `purchasesToRecover`;
- use memory instead of Vₗ for "no intent";
- drop the tasks-history requirement for grants;
- delete when **any** (instead of **every**) receipt is retired;
- let a writer replace instead of spread;
- run the pass before recovery.

### Diagnostic (dev only, not user-facing)

On cold start in development builds, log the four row sizes and the unclassifiable
receipt counts.

---

## 10. Known limitations

1. **Task history (`tasks.tasks`) remains unbounded**, at about 118 B per claim. Its
   only reader is the "done today" count (`app/(tabs)/index.tsx:989-1106`).
   - It is product data, not a receipt, so pruning it is a product decision, not a
     safety question.
   - Options: cap to recent days, or compact older days into per-day counts.
   - Recommend a separate small change after this one.
   - Until then, the "bounded storage" invariant holds for receipts only.
2. **Unclassifiable receipts are kept forever** (section 6.4). Pruning U-4 orphans
   safely would need proof that the source is gone:
   - no pending reward with that id, and
   - the roll date has passed.

   That is possible, but it is deferred because the event is rare.
3. **P2-5 inside the window is unchanged.** A same-id re-claim within about 30 days is
   still silently a no-op. A separate fix should give grants unique ids, for example by
   adding a per-earn nonce in the claim `set()`. That is not part of retention.
4. **Partial-delete plus collision** (section 7) can give a partially applied grant. It
   is never a duplicate.
5. **Behaviour change after a corrupt `mm-store-owned`.**
   - Today, a corrupt store reset causes `purchasesToRecover` to re-grant **every**
     purchase ever made, including long-eaten food, because every `charged` receipt now
     lacks `granted`. That is an accidental over-grant.
   - After retention, only purchases inside the window are restored.
   - The corrupt original is still backed up (`safe-persist.ts:120`).
   - **Needs an explicit decision from reviewers.**
6. **Downgrade to a build before release A is unsafe** (section 8). It applies to dev
   and test builds only. A store downgrade is not possible, and there is no OTA.
7. **Clean-up needs cold starts.** A process that stays alive for weeks does not prune
   until its next launch. Android routinely ends background processes, so in practice
   this only delays clean-up.
8. **Not re-measured here:** the Android per-row cursor limit (F-04). The 6 MB database
   cap **was** verified in AsyncStorage 2.2.0 source.

---

## 11. Alternatives evaluated

| Alternative | Verdict | Reason |
|---|---|---|
| Naive age or count deletion | **Rejected** | Unsafe: U-1 to U-4. |
| Ordered deletion without markers (for example, player `charged` before store `granted`) | **Rejected** | Works for purchases only while writes land in order. A failed write followed by a later success breaks the order (section 1.1). For feeds, **both** sides trigger work, so no order is safe. |
| Per-store time watermark ("everything before T is settled, ignore receipts older than T") | **Rejected** | Safety then depends on the clock. After a clock rollback, a new transaction is stamped before T, so its receipts would be ignored mid-crash: a lost feed or charge-without-grant. Grant ids are dates, which are not monotonic. |
| Monotonic sequence ids plus a durable high-water mark | **Rejected for now** | Clean if starting from scratch, but: (a) the counter lives in one store while effects live in others, so "≤ HWM is settled" needs the same cross-store proof as this design; (b) every existing id is time-based, so legacy receipts need this design anyway; (c) it means changing every id scheme and its tests. Worth considering if transactions are ever redesigned. |
| Compact durable replay barrier (tombstone set of settled ids) | **Rejected** | Still grows without limit. It only shrinks the constant (about 40 B per id instead of about 200 B). |
| Bloom filter or other probabilistic barrier | **Rejected** | A false positive treats a new transaction as already applied, which **loses** a reward or purchase. That breaks "no lost earned rewards". |
| Remove receipt-derived recovery (make P and F intent-driven) | **Rejected** | That derivation is the defence when the intent write failed but an effect landed (scenario E, and "consume using the store receipt itemId when unsettled was lost"). Removing it trades unbounded growth for lost items. |
| Atomic cross-store writes (one `multiSet` per transaction, or one combined store) | **Not needed now; noted as the long-term fix** | Android `multiSet` is a single SQLite transaction (E-3), so writing all affected stores at once would remove partial transactions, and with them the need for most receipts. That is a large refactor of all four persisted stores, and iOS atomicity was not verified. Bounded storage and replay safety are both reachable without it, so the "smallest safe correction" clause does not apply. |
| **Retire, then delete, decided from the launch view (proposed)** | **Chosen** | Safe for every crash and write order (section 7). Does not depend on the clock. Needs no id changes. Handles legacy receipts. Cost: about four writes per cold start and a two-release rollout. |

---

## 12. Questions for reviewers

1. Do you accept that grants must be settled-proved by the tasks `history` receipt
   (U-4), rather than by "no intent"?
2. Do you accept the corrupt-store behaviour change (limitation 5), or should
   retirement exclude player `charged` receipts until some other restore mechanism
   exists?
3. Is a 30-day window right? It has no safety role. Shorter windows mean smaller saves
   but less history for support.
4. Should Release A also fix the unknown-item feed loop (section 4 item 6) on its own?
   That is a one-line predicate change, but it is a behaviour change, so it would need
   its own approval.
5. Should task history pruning (limitation 1) and unique grant ids (limitation 3) be
   scheduled as separate changes?
