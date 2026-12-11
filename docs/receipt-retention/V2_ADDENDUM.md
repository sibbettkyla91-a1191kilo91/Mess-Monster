# Mess Monster: Receipt Retention, Design Revision 2 (addendum)

**Status:** design revision for re-review. Nothing is implemented.

| | |
|---|---|
| Date | 2026-12-04 |
| Responds to | ChatGPT review of v1: **CHANGES REQUIRED BEFORE IMPLEMENTATION** (findings R-01 to R-05) |
| Version 1 | `MESS_MONSTER_RECEIPT_RETENTION_DESIGN.md`, kept unchanged. This addendum **overrides v1 wherever they differ** (§11 lists what changed). |
| Code base | `main` at `942191d` (tree `c3643d6`). Branch `feat/receipt-retention`: no commits, no tracked changes. |
| New evidence | `v2-evidence/`: scratch tests, their full Jest logs, a SQLite capacity experiment and a growth simulation. |
| Scope honoured | Investigation, design and isolated scratch tests only. No app source, production tests, commits, pushes or merges. Sprites, artwork, specialization, other worktrees and older PRs are untouched. |

---

## 0. Plain-language summary (for the owner)

ChatGPT agreed with the two-step clean-up idea but asked for five things to be checked
first. Each check is described below.

1. **Reused transaction names (R-01).** Today a task reward is named after its date and
   task ("2026-12-04:wash-dishes"). After a phone date change, the same name can come
   up again. The fix gives every reward, purchase and feeding its own number when it
   happens: a counter that only goes up. The counter starts above every number already
   in the save, so a new one can never clash with an old one. It needs no clock, no
   random numbers and no new library. Rewards earned with older versions of the app
   keep their old names only when that is provably safe.

2. **A real bug that exists today (R-02). Confirmed by test.** If the phone fails to
   save one file but saves another, a task reward can be lost for good. The app shows
   "+20", but after a restart the points are gone and nothing brings them back. The
   same can happen to the pet's care boost, its progress toward its adult form, free
   gifts and level-up bonuses. This is not caused by the clean-up. It is in today's
   app. The most likely time for it is when the phone's save space is full.
   - **The fix:** the app only crosses a reward off its to-do list after the phone
     confirms every part of it was really saved.
   - **What is not affected:** a normal crash or force-close never loses or doubles
     anything (tested at every point). Shop purchases and feeding already repair
     themselves.

3. **Size limits (R-03).** I measured the real save files and simulated 1 to 10 years.

   | Heavy player | Today | With receipt clean-up | Clean-up plus trimmed task history |
   |---|---|---|---|
   | After 5 years | 6.4 MB (passes the 6 MB limit) | 1.3 MB | about 95 KB, flat forever |
   | After 10 years | 12.7 MB | 2.5 MB | about 95 KB, flat forever |

   The remaining growth with clean-up alone is **task history**.

4. **Clean-up must not make files bigger (R-04).** Marking receipts "retired" by adding
   a label made the files about 10–19% bigger. If the phone's storage were full, that
   could fail. The revised design swaps each finished receipt for a tiny "retired"
   stub instead. That **shrinks** the files (player save −41%, pet −34%, shop −26%). I
   checked with SQLite itself that shrinking writes always succeed even when the
   database is full.

5. **Task history and the adult forms (R-05).** The adult-form choice uses only the
   per-monster chore counters that are already saved. It never uses the task history
   list, and couldn't: history doesn't record which monster did each chore. So history
   can safely be trimmed to the last two days. That keeps the Home screen's "today"
   count right. Nothing else changes: adult forms, timers, rewards and counters stay
   as they are.

There are **four decisions for you** in §10. My recommendation is in each one.

---

## 1. Findings and dispositions

| Finding | Disposition | Where |
|---|---|---|
| **R-01** Identity reuse breaks "no lost earned rewards" | **Accepted.** New deterministic transaction identity (scan-seeded monotonic sequence). Grant ids are fixed when the reward is earned. Proven adoption rule for legacy sources. A separate preliminary commit. | §3 |
| **R-02** Swallowed write failures can lose grant effects | **Confirmed by scratch test** for grants and milestones. **Not** reproducible for purchases or feeds, which self-heal; the purchase charge loss is the existing player-favoring rule. Fix: clear an intent only after the effect writes are durably acknowledged. A separate commit, before identity and retention. Retention never retires an incomplete grant (quarantine). | §2, §4 |
| **R-03** Bounds were expected, not guaranteed | **Accepted.** Per-store measurements and 1/3/5/10-year simulations. Collections classified as bounded, conditionally bounded or unbounded. A clock-independent sequence-distance cap was added. | §5 |
| **R-04** Retire markers grow rows | **Accepted.** Measured +9.6% to +18.8% per row. The retire format changes to a compact stub, which never grows a row. SQLite capacity behaviour verified. | §6 |
| **R-05** Task history vs specialization | **Resolved by inspection.** Specialization needs only `pet.byMonster[m].categoryCompletions`, which already exists and is durable. No new counters. Proposed compaction: keep two local days. Not implemented. | §7 |
| Reviewer: corrupt-store ownership | Investigated. Trade-offs and a recommendation (keep permanent-item purchase receipts, which are bounded at 24). | §7a |
| Reviewer: two public releases unnecessary | **Accepted.** The reader commit precedes the writer commit, plus a dev-build procedure. | §9 |

---

## 2. R-02: scratch reproduction evidence

### 2.1 Harness

- **Test file:** `v2-evidence/scratch-tests/r02-durability.test.ts`. It ran from an
  untracked folder of the receipt-retention worktree and is now removed from there.
- **Full log:** `v2-evidence/logs/r02-durability-run2.log`, **8/8 pass**.
  `run1.log` is kept for honesty. One test failed in run 1 because of a harness
  mistake: writes were recorded from before the reward was earned, so "zero writes"
  meant "not earned" rather than "still claimable". The fix moved the recording point.
  No expectation was changed.
- **Storage model.** The in-memory AsyncStorage keeps an ordered log of attempted
  writes and has a per-key failure switch. "Restart" means `jest.resetModules()`,
  rebuilding every store from what reached storage, then running exactly the recovery
  calls `app/_layout.tsx` makes.
- **Failure kinds.** *Process interruption* = only a **prefix** of the in-order write
  log reaches storage. *Independent failed write* = chosen keys reject, while later
  writes to other keys succeed.

### 2.2 Results (the observed numbers are printed in the log as `R02_RESULTS`)

| Id | Scenario (as requested) | Observed after restart | Verdict |
|---|---|---|---|
| G1 | Claim reservation persists. **All player writes fail.** Tasks history and intent-clear persist. Restart twice. | Points 500 → in memory 520 → **500 after both restarts**. Active-day count 1 → **0**. Tasks on disk: 0 intents, 1 history receipt. Pet effects did land (other store). | **Gap confirmed: points and activity permanently missing** |
| G2 | Pet writes fail | Points landed. **Pet XP 20 → 0, kitchen count 1 → 0, care +15/+20 lost.** | **Gap confirmed**, including the specialization counter |
| G3 | Store writes fail (claim with free gift) | Gift in memory, **absent after restart** | **Gap confirmed** |
| M1 | Milestone L3 (+40): player writes fail, pet writes land | `claimedMilestones` contains 3, intent gone, **points never paid** | **Gap confirmed** (the barrier makes it permanent) |
| G4 | **Control: interruption at every prefix** (7 writes in the order tasks, player, pet, tasks, player, pet, tasks) | 0/7 "still claimable"; 1/7 to 7/7 "applied once" | **No loss, no duplicate** |
| P1 | Purchase: player write fails | Item kept, charge lost | Existing **player-favoring** rule (scenario D). Preserved. |
| P2 | Purchase: store writes fail, charge lands | Next launch grants exactly once; a second launch makes no change | Self-heals (receipt-derived recovery) |
| F1/F2 | Feed: pet writes fail, or store writes fail | +8/+8 once, one snack consumed, stable on the next launch | Self-heals |

**Why interruption is safe but independent failures are not.**

- Writes are issued in `set()` order. The safe-persist `setItem` calls
  `AsyncStorage.setItem` synchronously, before its first `await`. On Android each
  operation runs on AsyncStorage's `SerialExecutor` (v1 evidence E-3).
- So an interruption loses a **suffix** of the log. The intent-clear is the **last**
  write of a grant, so if it landed, every effect write before it landed too.
- An independent failure breaks that, because `safe-persist.ts:132-136` reports the
  failure and carries on.
- *The in-order claim for real devices rests on the native serial executor. iOS
  ordering was not verified.*

**When independent failures really happen.** `v2-evidence/logs/r04-sqlite-full.log`
used desktop SQLite 3.50.4 with `max_page_count`, the same mechanism Android's
`setMaximumSize` uses. At capacity, **in all four journal modes**:

- a write that grows a row by 1% fails;
- writes that keep a row the same size or shrink it succeed.

A grant's player write adds about 57 B, its pet write about 55 B, and the tasks
intent-clear **shrinks** the tasks row. So a nearly full database produces exactly the
G1/G2 pattern. Disk I/O errors are the other source. Without retention, a heavy player
reaches the 6 MB cap in about 5 years (§5). **R-02 and unbounded growth compound each
other.**

### 2.3 Which families are exposed

| Family | Exposed? | Why |
|---|---|---|
| Reward grants | **Yes** | Recovery is intent-driven. The intent (tasks) can clear while effects in player, pet or store never persisted. |
| Milestones | **Yes** | Same, and the `claimedMilestones` barrier blocks any later redo. |
| Purchases | No (by design) | Receipt-derived recovery re-grants. A lost charge is the intended player-favoring outcome. |
| Feeds | No | Receipt-derived recovery repairs either side. |

### 2.4 Correction options

| Option | Effect | Verdict |
|---|---|---|
| **A. Durable acknowledgement before intent removal** | `safe-persist` keeps a per-store write ledger. A grant or milestone intent is cleared only after the stores holding its effects acknowledge a successful write issued **after** the effect. | **Recommended.** About 60 lines in two files, platform-independent, no change to what players see. |
| B. Tick-batched `multiSet` | All `setItem` calls in one JS tick go out as one `AsyncStorage.multiSet`. On Android that is one SQLite transaction (E-3), so a whole grant becomes all-or-nothing. | A strong follow-up, but it changes write timing for **every** store, and iOS atomicity is unverified. Needs separate approval. |
| C. Recovery verification at launch | Re-check intent-less grants for missing effects | **Rejected.** Once the intent is cleared, the amounts and conditional effects (gift, activity, streak) are no longer recorded anywhere. There is nothing correct to re-apply. |
| D. Do nothing; retention hides it | Retire whatever is left | **Rejected** (the reviewer's instruction). |

**Option A in detail (design, not code):**

1. **Ledger in `createSafeStorage`.**
   - `issued[name]` increments synchronously each time `setItem` reaches
     `AsyncStorage.setItem`.
   - On completion, `settled[name]` and `lastOk[name]` are recorded.
   - A write skipped by `canWriteSave` counts as **not** acknowledged.
2. **`whenDurable(names)`.**
   - It captures `target[name] = issued[name]` at call time.
   - It resolves `true` when, for every name, a write numbered ≥ target succeeded.
   - It resolves `false` as soon as every name has settled at or past its target, at
     least one target failed, and no later write has succeeded yet.
   - This is sound because every write is a whole-store snapshot issued after the
     effect's `set()`. Any later successful snapshot still contains the effect, since
     effects are never removed from memory.
3. **`applyOneGrant`.**
   - Steps 1–7 are unchanged and synchronous, so the UI still sees points at once.
   - Step 8 becomes `clearWhenDurable(grant.id, ["mm-player","mm-pet","mm-store-owned"])`.
   - The tasks store is not in the list: history and intent live in the same tasks
     snapshot.
   - A per-id in-flight guard prevents double scheduling.
4. **Milestone `payOut`.** The same, with `["mm-player","mm-store-owned"]`. The intent
   and barrier live in pet.
5. **On `false`.**
   - The intent stays, in memory and on disk.
   - The retry triggers are the next `recoverUnsettledGrants` call (next claim or next
     launch) and app foreground.
   - A retry first re-issues the failed stores' snapshot with `store.setState({})`,
     then waits again.
   - After a restart, disk receipts gate each effect, so only the missing effects are
     re-applied: exactly once.
6. **What it guarantees.**
   - *No intent on disk* ⇒ the tasks snapshot carrying the clear was issued after every
     effect store acknowledged a snapshot containing the effect ⇒ **every effect is
     durable** (barring later save corruption).
   - This makes v1's "no intent + history" settled test correct for every grant made
     after the fix.
7. **Residual case.** A store that can never be written (permanently full) keeps the
   intent alive. The effect is re-applied in memory each session and is never lost or
   doubled on disk. Retention's shrinking writes (§6) free the space.

**Regression tests for the fix.** G1–G3 and M1 become production tests with their final
assertions inverted (points, XP, gift and milestone present exactly once after restart).
G4 stays as written. P1, P2 and F1/F2 stay as written, to pin the player-favoring rule.
Mutation checks:

- clear immediately (old behaviour);
- treat a skipped (`canWriteSave`) write as acknowledged;
- wait only on player.

### 2.5 Retention must not hide existing victims

Grants applied **before** the fix may already be incomplete. The v2 settled predicate (§4.1)
retires a grant only when its unconditional receipts are all present:

- tasks `history`
- player `points`
- pet `tracked` and `cared`

A grant missing any of these is **quarantined**:

- it is never retired or deleted;
- it is counted by the dev diagnostic;
- it is kept as evidence.

**Limit.** For pre-fix grants, the *conditional* effects (activity, streak +50, free
gift) cannot be checked, because whether they were owed was recorded only in the
cleared intent. See owner decision D3.

---

## 3. R-01: revised identity and migration strategy

### 3.1 Current identity facts (re-verified)

- **Grant ids.**
  - `claimTaskReward` and `refreshDailyRoll` build the grant id `${dailyRollDate}:${taskId}`
    at **claim time** (`use-tasks-store.ts:376`) and at **rollover** (`:337`). It is
    not fixed when the reward is earned.
  - The earn itself is the `waiting → reward_ready` transition, written by
    `setTaskProgress` from `explore.tsx:253-280` and `photo-task-reward.ts:48-68`.
  - Pending rewards never expire.
  - After a date rollback, `getDailyRoll(D)` re-offers the same tasks with fresh
    progress. So `D:taskId` can be re-earned. It can even exist **twice at once**:
    as a pending reward and as today's `reward_ready`.
- **Feed and purchase ids** are `${Date.now()}:${seq}:…`. `seq` is module-level and
  resets on every launch (`recover-unsettled-*.ts:36-40, 59-63`).
- **No CSPRNG is available.** No `expo-crypto` or `react-native-get-random-values` is
  in `package.json`. Random ids would need a new native dependency and a rebuild.

### 3.2 New identity: scan-seeded monotonic sequence

- **Format.** `${kind}~${seq}~${createdAtMs}`, with `kind` ∈ {`g` grant, `p` purchase,
  `f` feed}. The `~` separator never occurs in legacy ids, so the two namespaces are
  disjoint. `createdAtMs` is used **only** for retention age.
- **Allocator** (one module, one sequence for all kinds).
  - On first use in a process, it requires all four stores hydrated and
    `saveReadStatus === "ready"`. Otherwise the calling action refuses, as actions
    already do before hydration.
  - It seeds `next = 1 + max(seq)` over **every** new-format id present in **any**
    store:
    - intents (`unsettledGrants`, `unsettledPurchases`, `unsettledFeeds`);
    - every receipt map, including retired stubs;
    - sources (`taskProgress[*].rewardInfo.earnId`, `pendingRewards[*].id`);
    - an optional persisted floor (belt and braces, written in the same `set()` that
      first stores the id).
  - Each allocation increments `next` in memory.
- **When ids are assigned.**
  - **Grants: at earn time.** The store stamps `rewardInfo.earnId` in the **same
    `set()`** that writes `state: "reward_ready"`. That is a small store-side change
    to `setTaskProgress` (or a dedicated `markRewardReady`). The screens are
    untouched apart from calling it.
  - `refreshDailyRoll` carries `earnId` as the pending reward's `id`.
  - Both claim functions use it as the grant id.
  - Recovery already uses the intent's id.
  - Active timers (`waiting`) have no reward and so no id, which is correct: nothing
    has been earned yet.
  - **Purchases and feeds:** allocated in `executePaidShopPurchase` and `executeFeed`.
    `storesHydrated()` for purchases and feeds gains the tasks store.
- **Stability.** The id is persisted with the earn (or with the intent, for feeds and
  purchases). It is never regenerated by claim, rollover, restart or recovery.

### 3.3 Proof: a new transaction cannot inherit another's receipts

| Lemma | Claim and reasoning |
|---|---|
| **I-1** | When the allocator is seeded, memory equals the launch view of every store, and every new-format id with **any** trace on disk (intent, receipt, retired stub, source) is in memory. So `next` > the seq of every id with a trace anywhere. |
| **I-2** | During the session `next` only increases. So every allocated id is fresh: no record under it exists in any store, in memory or on disk. A disk record would either come from a previous session (seen by I-1) or from this session (allocated earlier with a smaller seq). |
| **I-3** | An id that was in use but left **no trace in any store**, for example because every write carrying it failed or a later deletion completed, may be allocated again. That is harmless, because there is nothing to inherit. Partial-deletion leftovers are traces, so they are seen by I-1. |

**Theorem.** A newly earned or created transaction never finds pre-existing receipts,
intents or retired stubs under its id. So it cannot inherit partial or retired state.
The argument is deterministic: it does not rely on clocks, randomness or
process-local counters.

### 3.4 Legacy sources: one-time adoption pass

Legacy sources are pending rewards and today's `reward_ready` entries that have no
`earnId`. At each launch, before recovery, every such legacy source S with legacy id X
is handled by this rule:

| Condition (in the launch view) | Action | Why |
|---|---|---|
| tasks has `appliedRewardGrants[X].history`, **or** an intent with id X exists | Give S a **fresh** id | X belongs to an *earlier, different* earn (a P2-5 collision). Keeping X would make S's claim a silent no-op. A fresh id pays S exactly once. **This fixes P2-5 for existing saves.** |
| otherwise | Keep X | Any receipts under X can only be a U-4 orphan from **this same** earn: the claim write failed but an effect landed. Keeping X keeps that barrier, so only the missing effects apply. |

**Why "otherwise" is safe.**

- If an earlier transaction with id X had cleared its intent, the tasks snapshot that
  cleared it also holds its history receipt (same store, whole snapshot).
- So "no history and no intent" means no earlier settled transaction used X.
- The single exception needs a tasks-store **corruption reset** that wiped history
  while a re-earned legacy source survived. That is impossible: the source lives in
  the same reset store. The only path would be re-earning the same legacy id on an old
  build after a reset, which cannot happen once this commit ships, because new earns
  get new-format ids.

**Can legacy ids still be produced after their receipts are deleted? No.**

- After the adoption pass, legacy ids are produced only by legacy sources in the
  "keep X" row, and the set of legacy sources is finite and never grows.
- Their receipts fail the settled predicate (no history), so they are never retired.
- In addition, the retention pass refuses any id equal to a claimable source id
  (§4.2 guard).
- Once S is claimed, its grant settles normally and S is gone.

### 3.5 Separate preliminary commit

Yes. Identity (C2 in §9) is independent of retention.

- It fixes P2-5 and the same-millisecond collisions on its own.
- Purchase and feed recovery never parse ids (verified in v1 E-6/E-7). Ids are opaque
  map keys, so changing the format is safe for the existing recovery code.
- Tests are listed in §8 (ID-1 to ID-9).

---

## 4. Revised settlement and replay proof

### 4.1 Settled predicates, v2 (evaluated only on the launch view Vₗ, and re-checked in live memory)

| Family | Settled when |
|---|---|
| Grant X | no intent X; tasks `history`; player `points`; pet `tracked` and `cared` (the unconditional effects); **and no claimable source has id X**. Missing an unconditional receipt ⇒ **quarantine** (§2.5). |
| Purchase X | no intent X; store `granted` present (or a retired stub); **item is repeatable**. Permanent-item purchases are excluded, which keeps today's ownership restore (§7a). They are bounded at 24 ids. |
| Feed X | as v1: store `consumed`, plus pet `fed` or an empty itemId; monsterId known; no intent. |
| Milestone | excluded (bounded: 16 ids). |

**Age to retire.**

- Clock age ≥ 30 days (the reviewer accepted this default), **or**, for new-format
  ids only, sequence distance `next − seq ≥ M` with M = 2000.
- The sequence cap does not depend on the clock. It bounds retained transactions even
  after a clock rollback (§5).
- Safety never depends on age.

### 4.2 Retire format, v2: compact stub

- A retired receipt **replaces** its record with `{ "retired": true }`. It keeps no
  flags (justified in §6).
- **Reader rules (commit C4):**
  1. `feedsToRecover`: no intent and **any** retired stub for the id ⇒ skip.
  2. `purchasesToRecover`: a retired player `charged` stub **or** a retired store
     stub ⇒ skip. A store stub counts as `granted`.
  3. **Anomaly guard (all families):** an intent X alongside any retired stub X ⇒ do
     **not** apply effects; keep the intent; report it. This cannot happen when
     I-1/I-2 and the adoption rule hold. If it ever does, it ends as "kept and
     reported", never as a duplicate.
- **Retention pass guards (C5), in addition to v1 §6.2:**
  - the allocator is seeded;
  - no anomaly exists for the id;
  - the id is not equal to any claimable source id in Vₗ or memory;
  - the grant is not quarantined.

### 4.3 Proof, v2

v1 §7 still holds with these changes:

- **L2 (no intent can reappear for a settled id).** It is now closed for id reuse:
  - new-format ids by I-1 and I-2;
  - legacy ids by the adoption rule plus the claimable-source guard.
- **Effect gates.** v1 relied on retired receipts keeping their flags as a barrier.
  v2 instead proves that **no intent will ever name a retired id** (L2). So the gates
  are never consulted for it, and the anomaly guard makes any violation fail safe.
- **"No intent on disk ⇒ effects durable."** This holds for every grant or milestone
  cleared after C1 (§2.4). For pre-C1 grants, the unconditional receipt check
  quarantines visible partial grants. The conditional effects of those grants remain
  unverifiable (D3).
- **Theorem (unchanged in form).** For every combination of per-store disk states
  reachable by interruption or failed writes during retire or delete, recovery selects
  no work for a retired id.
  - **Feeds:** any present stub ⇒ skip. With no stub, the pair is original and
    complete ⇒ settled.
  - **Purchases:** a player stub or a store stub ⇒ skip. An original `charged`
    implies no side has been deleted (L3), so `granted` is present.
  - **Grants:** intent-driven, and no intent exists (L2).
- **New transactions** never share an id with any trace (§3.3). So "partially retired
  or deleted receipts inherited by a new earn" is impossible. **v1 limitation 4 is
  closed.**

---

## 5. R-03: storage measurements and bounds

### 5.1 Per-store measurements (real stores and real code paths)

Source: `v2-evidence/logs/r03-sizes-run1.log`. 400 transactions of each kind, bytes
exactly as written to AsyncStorage.

| Bytes per transaction | mm-tasks | mm-player | mm-pet | mm-store-owned |
|---|---|---|---|---|
| Fresh install (baseline row) | 669 | 454 | 786 | 268 |
| Grant, today's claim | 155.6 (history 113.6 + receipt 42) | 57.3 | 55.2 | 0 |
| Grant, carried, with gift | 155.6 | 41.0 | 55.0 | 43.9 |
| Food purchase | 0 | 156.7 | 0 | 65.7 |
| Feed | 0 | 0 | 126.7 | 131.7 |

### 5.2 Simulations (`v2-evidence/growth-simulation.js`, output in `logs/r03-growth-simulation.md`)

| All four rows | 1 y | 3 y | 5 y | 10 y |
|---|---|---|---|---|
| Typical (5.3 tx/day), no retention | 503 KiB | 1.47 MiB | 2.45 MiB | 4.89 MiB |
| Typical, retention, history kept | 156 KiB | 399 KiB | 642 KiB | 1.22 MiB |
| Typical, retention + history compacted | 36 KiB | 36 KiB | 36 KiB | 36 KiB |
| Heavy (14 tx/day), no retention | 1.27 MiB | 3.81 MiB | **6.35 MiB > 6 MiB DB cap** | **12.69 MiB** (every row > 2 MiB) |
| Heavy, retention, history kept | 336 KiB | 822 KiB | 1.28 MiB | **2.46 MiB** (mm-tasks **2.38 MiB > 2 MiB row**) |
| Heavy, retention + history compacted | 95 KiB | 95 KiB | 95 KiB | 95 KiB |

- **Long sessions** (heavy, history excluded). A receipt lives at most W + 2G days,
  where G is the gap between cold starts.

  | Gap between cold starts | Steady-state size |
  |---|---|
  | daily | 95 KiB |
  | weekly | 129 KiB |
  | monthly | 263 KiB |
  | 90 days | 610 KiB |
  | 1 year | 2.15 MiB |

  The sequence cap does not help here, because pruning runs only at cold start.
- **Clock.**
  - A forward jump retires and deletes the backlog early. That is safe, and the peak
    does not change.
  - A rollback of R days keeps up to W + R days under clock-only age. For heavy play
    and R = 365, that is 1.12 MiB. **With the M = 2000 sequence cap it is
    ≤ 413 KiB**, independent of R.
- **Repeatedly failed writes.** A store whose writes always fail does not grow on disk
  (nothing lands), but it does grow in memory.
  - Transactions touching that store cannot retire on its side.
  - So the **other** stores' receipts for those transactions cannot be deleted either
    (the delete needs every present side retired).
  - Families that do not touch that store keep pruning normally.
  - Retention's shrinking writes free space, so a full database recovers (§6).

### 5.3 Classification

| Collection | Class | Bound |
|---|---|---|
| Milestone receipts | **Bounded** | ≤ 16 ids (6 points levels, 2 item levels across 2 monsters), < 1.5 KiB |
| Permanent-item purchase receipts (if D1 = keep) | **Bounded** | ≤ 24 items, about 5 KiB. Re-buying is blocked by ownership. |
| Intents | **Bounded** | in-flight transactions only |
| Grant, repeatable-purchase and feed receipts under retention | **Conditionally bounded** | min(30 days, M = 2000 transactions) + 2 × the cold-start gap. Requires every store touched to be writable. |
| Quarantined grants, U-4 orphan barriers | **Event-bounded** | +1 per failed-write event (about 60–150 B). After C1, quarantine no longer grows. |
| Legacy receipts that cannot be classified (no monsterId, no history) | **Bounded** | a finite set present at upgrade, never grows. It exists on development devices only, since the app is unreleased. |
| Pending rewards | **Conditionally bounded** | by the player's unclaimed earned rewards. Never expired, by design (zero-shame). |
| **Task history** `tasks.tasks` | **Unbounded** until R-05 compaction | +113.6 B per claim. Hits the 2 MiB row-read limit after about 8.4 years heavy or 16.9 years typical, even with receipt retention. |
| All receipts today (no retention) | **Unbounded** | heavy play reaches the 6 MiB DB cap after about 5 years |

---

## 6. R-04: retirement overhead and capacity behaviour

| 400 tx of each kind (≈ 3 months heavy) | mm-tasks | mm-player | mm-pet | mm-store-owned |
|---|---|---|---|---|
| Row before | 125,147 B | 102,456 B | 95,567 B | 97,207 B |
| **v1 retire (keep flags + `retired`)** | +12,000 (**+9.6%**) | +18,045 (**+17.6%**) | +18,000 (**+18.8%**) | +18,015 (**+18.5%**) |
| **v2 compact stub** | 0 (the history receipt is the same size) | **−41,997 (−41%)** | **−32,800 (−34%)** | **−24,801 (−26%)** |

Behaviour under the requested conditions:

- **Approaching the 2 MiB per-row read limit.**
  - A v1 retire could push a row **over** the limit. The next launch would then fail
    to read that row, and Phase 1 would show the recovery screen. This is a new
    hazard v1 would have introduced.
  - A v2 retire never grows a row, so it cannot cross the limit.
  - A row already over the limit cannot be read, so retention never runs on it: the
    pass requires every store to be "ready". That is why R-05 compaction matters: it
    is the only remaining row on track to reach the limit.
  - Add a dev diagnostic warning at 1 MiB per row.
- **Approaching database capacity** (SQLite experiment, all four journal modes):
  - a growing write fails;
  - a same-size or shrinking write succeeds;
  - after a shrink, another row can grow;
  - a two-row transaction with net shrink succeeds;
  - all values stayed intact.

  So **v2 retire and delete writes fit even in a full database**, and they free space
  for ordinary saves. *This is indicative: desktop SQLite 3.50.4, not the device's
  build. A device check is listed in §8 (CAP-4).*
- **Retire writes that cannot fit.** This only applies to v1-style growth, and v2 does
  not grow.
- **Some retire writes succeed and others fail.** Covered by the v1 §7.1 table, which
  is unchanged: a partial retire only ever retires a subset of sides, the delete waits
  until every present side is retired on disk, and stubs are inert.
- **No storage-limit increase** is proposed.

---

## 7. R-05: task history and adult specialization

**What specialization needs** (frozen plan §3, §9.6, §10.6, §11.7):

- The plan decides the adult form **only at the teen → adult step**, from "grouped
  completion counts, not points" (plan lines 51–52, 138 and 320).
- In code that is `determineAdultVariant(slice.categoryCompletions)`
  (`use-pet-store.ts:336-350`, called at `:497`).
- Disabled-space history still counts (decision 3). Earned forms never change
  (§11.7).

**Do the existing counters already hold it?** Yes.

- `PetSlice.categoryCompletions` is a durable per-monster lifetime count by category
  (`store/types.ts:31`).
- It is incremented in `computeTrackEarnedUpdate` (`use-pet-store.ts:436-443`), in the
  same pet `set()` as the grant's `tracked` receipt.
- It keeps any category name (plan line 340), so "trash + other → General" can be
  grouped at decision time.
- **Task history could not substitute for it.** `CleaningTask` carries
  `{id, label, category, pointValue, completedAt}` with **no monster field**, and the
  list is shared across Nilly and Luna. No new lifetime counter is needed.
- *Caveat:* today the counter itself can be lost by R-02 (G2: kitchen 1 → 0). C1
  protects it.

**What else reads history.** Only Home's "done today" count
(`app/(tabs)/index.tsx:989, 1101-1106`: entries whose local `completedAt` day is
today). `clearHistory` has no callers. The Tasks screen counts `taskProgress`, not
history.

**Recommended compaction policy** (smallest compatible; not implemented):

- Keep history entries whose **local completion day is today or yesterday**. Yesterday
  is kept as a margin for midnight and time-zone moves. Drop older entries.
- Run it inside `refreshDailyRoll`'s existing day-change `set()` (one store, so there
  is no cross-store ordering), and once at launch.
- **Preserved:**
  - adult forms (pet slice untouched);
  - habits (`categoryCompletions` untouched);
  - active timers and earned rewards (`taskProgress`, `pendingRewards` untouched);
  - Home's "today" count (today's entries kept);
  - the plan's decision 1 copy change ("3 today"), which reads the same entries.
- **Bound:** two days of claims, about 1.4 KiB heavy. The tasks row stays about
  11 KiB for good.
- **Timing:** independent of the pet store, so it can land with or after
  specialization (D4).
- **Clock note:** after a rollback, entries dated in the "future" are not "today", so
  they are dropped. They never fed any count shown for the current day, so nothing
  visible changes.

---

## 7a. Damaged shop save and permanent ownership (reviewer request)

When `mm-store-owned` cannot be parsed:

- the raw save is copied to a backup key and the store starts fresh
  (`safe-persist.ts:117-128`);
- the store's intents, receipts, inventory and placed decor are gone;
- the player, pet and tasks saves are intact.

**What happens to each kind of item:**

| Item kind | Today (no retention) | v2 with D1 = keep (recommended) | v2 without D1 |
|---|---|---|---|
| Permanent items **bought**: 24 in the catalog (per monster: 4 plants, 2 toys, 2 accessories, 4 decor) | Restored. Every player `charged` receipt now lacks a store `granted`, so `purchasesToRecover` re-grants it. | **Restored, unchanged.** Their purchase receipts are never pruned (≤ 24, about 5 KiB). | Restored only if bought within the retention window. **Older permanent items are lost.** |
| Food **bought** (repeatable, 4 per monster) | Re-granted for **every food purchase ever made**, including food already eaten. An accidental over-grant. | Re-granted within the window only (older receipts pruned). A full fix is D2. | same |
| Free gifts from claims, milestone item (level 5) | Not restored (no player-side receipt) | Not restored (unchanged) | same |
| Placed decor positions | Lost | Lost (unchanged) | same |

**Trade-offs.**

- Keeping permanent-item receipts preserves the only existing ownership restore, at a
  fixed cost.
- A fuller answer would be a small bounded ownership ledger in the player store: one
  list of owned permanent item ids per monster, covering gifts and milestone items
  too. That is a new feature and is **not proposed** without approval.
- D2 (food) is a separate, narrow behaviour change. On a launch whose read outcome for
  `mm-store-owned` is `reset-corrupt`, `purchasesToRecover` would rebuild only
  non-repeatable items. It needs the read-outcome signal from C4.
- No change to the player-favoring purchase rule (P1) is proposed.

---

## 8. Updated adversarial test matrix

v1 tests T-1 to T-20 remain, except where changed below:

- T-1 and T-2 now use **compact stubs**.
- T-4 adds **quarantine**.
- T-11 and T-12 add **id-reuse attempts**.
- T-14 replaces "P2-5 loss" with "pays exactly once".
- T-15 now asserts the stub shape.

**Durability (C1)**

| Id | Test |
|---|---|
| DUR-1 to DUR-4 | G1, G2, G3 and M1 from `r02-durability.test.ts`, with final assertions inverted: present exactly once after restart. |
| DUR-5 | G4, all prefixes, unchanged. |
| DUR-6 | P1, P2 and F1/F2 unchanged (the player-favoring rule is pinned). |
| DUR-7 | Write fails, then a later write of the same store succeeds in the same session: the intent clears without a restart. |
| DUR-8 | A `canWriteSave` skip is **not** an acknowledgement. |
| DUR-9 | The store keeps failing across 3 launches: never lost, never doubled on disk; the intent survives. |

**Identity (C2)**

| Id | Test |
|---|---|
| ID-1 | Seeding: the max over every intent, receipt, stub and source in all four stores. |
| ID-2 | Ids are strictly increasing within a session. |
| ID-3 | After restart with partial-deletion leftovers, no allocated id equals any leftover. |
| ID-4 | A date rollback re-earns the same task: a distinct grant id, paid exactly once. |
| ID-5 | A pending reward and today's reward share the same legacy id: both pay. |
| ID-6 | Same-millisecond purchases and feeds after a clock rollback: distinct ids. |
| ID-7 | Adoption: a legacy source whose id has history gets a fresh id and pays; a legacy source with a U-4 orphan keeps its id and applies only the missing effects. |
| ID-8 | The earn id persists through rollover, claim, restart and recovery unchanged. |
| ID-9 | The allocator refuses before all four stores are ready. |

**Capacity and size (C5)**

| Id | Test |
|---|---|
| CAP-1 | A size-limited storage mock (rejects growing writes past the cap): the retire and delete passes complete and the database shrinks. An ordinary claim at the cap leaves its intent until space frees (C1), never losing points. |
| CAP-2 | A row at 1.99 MiB: v2 retire never produces a larger row. |
| CAP-3 | The 10-year heavy synthetic save from the simulation profile converges to ≤ the window bound in two launches, with balances, inventory, stats and counters byte-identical. |
| CAP-4 | **Device** (Android acceptance, not Jest): fill the AsyncStorage database to its cap with a filler key, then run claim, retire and delete. Confirms the SQLite shrink behaviour on the device build. |

**Reader and guards (C4/C5)**

| Id | Test |
|---|---|
| RG-1 | Intent plus a retired stub under the same id: no effect applied, intent kept, reported. |
| RG-2 | A claimable source id equal to an eligible id: not retired. |
| RG-3 | A quarantined grant is never retired; its count appears in the diagnostic. |
| RG-4 | Permanent-item purchases are never retired. A damaged shop save still restores them (§7a, D1). |
| RG-5 | Sequence-cap retirement after a 1-year clock rollback. |

**History (C6)**

| Id | Test |
|---|---|
| HIST-1 | Day rollover keeps only today and yesterday; Home's count is unchanged. |
| HIST-2 | `categoryCompletions`, `adultVariant`, timers and pending rewards are untouched. |
| HIST-3 | A teen evolving after compaction chooses the same form as without compaction. |

**Mutation checks** (each must be caught):

- the v1 list, plus:
- seeding skips retired stubs;
- seeding skips sources;
- the adoption rule always keeps the legacy id;
- the adoption rule always re-ids;
- a store stub is not counted as `granted`;
- the quarantine check is dropped;
- the claimable-source guard is dropped.

---

## 9. Recommended implementation sequence

Each step is a separate development commit with its own review, under the existing
gates. Nothing ships publicly in between, and reader-before-writer holds within the
sequence.

| # | Commit | Depends on | Changes behaviour? |
|---|---|---|---|
| C1 | **Durable acknowledgement before grant and milestone intent removal** (fixes the R-02 pre-existing bug) | — | Yes: only *when* an intent is cleared. Nothing a player sees. |
| C2 | **Unique transaction identity + legacy adoption** (fixes P2-5 and same-ms collisions) | C1 recommended first | Yes: id format; a reward re-earned after a date rollback now pays. |
| C3 | Unknown-item feed loop fix (narrow, separately tested, as the reviewer allowed) | — | Removes 3 pointless writes per launch |
| C4 | **Retention reader**: stub-aware recovery, anomaly guard, launch-view capture, read-outcome and migration-fallback signals. **Pass disabled.** | C2 | No (no stubs exist yet) |
| C5 | **Retention writer**: compact retire, delete, permanent-purchase exclusion, sequence cap, dev diagnostics | C1–C4, owner decisions D1–D3 | Yes |
| C6 | Task-history compaction (§7) | — (land with or after specialization, D4) | Yes: history keeps two days |

**Dev-build procedure** (the reviewer's last decision):

- Once C5 has run on a phone, never install a build that predates C4 over that save.
- If an older build is needed, clear the app's data first:
  `adb shell pm clear com.messmonster.app`, or uninstall and reinstall.
- Builds from C4 onwards are safe in either direction.
- This goes into the Android acceptance checklist when C5 is implemented.

---

## 10. Remaining owner decisions

| # | Question (plain language) | Recommendation |
|---|---|---|
| **D1** | If the shop save file is ever damaged, today's app gives back every **furniture, toy, plant and accessory** that was bought. Clean-up would end that for items bought more than 30 days ago, unless their receipts are kept. Keeping them costs about 5 KB at most, ever. | **Keep them** (exclude permanent items from clean-up). |
| **D2** | In that same damaged-save case, today's app also gives back **food that was already eaten** (an accident of how recovery works). The reviewer said not to do this on purpose. A narrow fix is possible: on a launch where the shop save had to be reset, restore only permanent items, not food. | **Approve as its own small change**, separate from clean-up. Until then, clean-up already stops it for food older than 30 days. |
| **D3** | Rewards claimed **before** the R-02 fix may already be partly missing. The app can spot missing points, pet progress or care and will keep those records forever. It cannot spot a missing free gift or streak bonus, because that information is gone. | **Let clean-up proceed** for records that pass the check. Only test phones have such saves, because the game isn't released. |
| **D4** | When to trim task history to two days. | **Right after specialization lands** (it doesn't depend on it). |

---

## 11. What changed from version 1

| v1 | v2 |
|---|---|
| §3 / limitation 3: P2-5 inside the window is unchanged | Fixed by C2 (§3) |
| §6.1 grant settled = no intent + history | adds unconditional-receipt completeness, quarantine and the claimable-source guard (§4.1) |
| §6.1 purchases: all | repeatable only; permanent items excluded (D1) |
| §6.1 age: clock only | clock **or** sequence distance M = 2000 (§4.1) |
| §6.2 retire keeps flags plus `retired: true` | **compact `{retired:true}` stub**, plus the anomaly guard (§4.2, §6) |
| §7 proof assumes no id reuse | id reuse eliminated (§3.3); "no intent ⇒ durable" established by C1 (§2.4) |
| §8 two public releases | development commits C4 → C5, plus the dev-build procedure (§9) |
| Limitation 1: history unbounded | compaction policy specified (§7), timing D4 |
| Limitation 4: partial loss on collision | closed (§4.3) |
| Limitation 5: corrupt-store behaviour | analysed (D1, D2) |
| Not in v1 | **R-02 pre-existing durability bug** (§2) and fix C1 |
