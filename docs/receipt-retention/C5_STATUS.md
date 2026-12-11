# Receipt retention: C5 status and activation gate

**State:** the C5 writer is implemented and **disabled**. `RETENTION_PASS_ENABLED`
(`store/receipt-retention.ts`) is `false`. With the flag off:

- `subscribeRetentionPass` subscribes to nothing;
- `runRetentionPass` returns `skipped: "disabled"` before reading any state;
- no build writes a retired stub or deletes a receipt.

Saves written by this build are the same format as C4. Tests enable the pass
through `enableRetentionPassForTests`, which does nothing outside Jest.

The approved design is in [V1_DESIGN.md](V1_DESIGN.md) and
[V2_ADDENDUM.md](V2_ADDENDUM.md). Both are copied unchanged, apart from
personal details and local paths, for comparison (V2-06 item 1). The
implementation follows v1 §6.2 as amended by v2 §4.

## Activation gate: V2-06 (all eight must be met and independently reviewed)

| # | Condition | Status |
|---|---|---|
| 1 | Supply the original V1 design and its retirement and deletion proof for comparison | **Supplied** here: V1 §6–§7, with the v2 changes in §4.3 |
| 2 | Verify mixed original, retired and deleted receipt states under independent write failures | **Verified in tests**, awaiting review: see "Evidence" |
| 3 | Verify Android AsyncStorage capacity behaviour (CAP-4) | **Open: needs a physical Android device.** An automated, isolated procedure is ready: [CAP4_PROCEDURE.md](CAP4_PROCEDURE.md) |
| 4 | No iOS durability claim without evidence | **Held**: no iOS claim is made. iOS is untested. |
| 5 | Verify C4 reader compatibility with all C5-generated save states | **Verified in tests**, awaiting review |
| 6 | Clarify backward compatibility, including C6 | **Clarified** below, awaiting review |
| 7 | Correct the D1 documentation | **Corrected** below, awaiting review |
| 8 | Keep D2 as a separate change with independent tests | **Held**: D2 is not in C5 and needs its own PR |

Turning the flag on is a separate change, and needs owner approval after
review of all eight.

## Evidence (`__tests__/store/reward-durability.test.ts`, "C5" blocks)

- **Lifecycle:** settled, old receipts are retired on one cold start and
  deleted on the next. Every visible value is unchanged after each launch:
  points, spent points, activity, pet XP and stats, milestones, bag and
  history. No transaction is left unfinished, and the reader reports no
  anomaly.
- **Independent write failures (items 2 and 5):**
  - every subset of the four saves failing on the retire launch (16);
  - every subset failing on the delete launch (16);
  - every subset on the retire launch followed by every subset on the next
    pass (16 × 16).

  Each case relaunches and recovers, then converges to no stubs. In every
  case nothing is lost or paid twice. A failed write is the same disk
  outcome as an interrupted pass (some saves land, others do not).
- **Never retired:**
  - quarantined grants (an unconditional receipt is missing);
  - ids named by an intent or a claimable reward, in the disk view or in
    memory;
  - permanent-item purchases;
  - milestones;
  - young receipts, and receipts whose time is in the future (clock moved
    back).
- **Every id format:**
  - allocator `g|p|f~seq~ms`;
  - adopted `ga~k~X`;
  - fallback `gp~…`;
  - legacy grant, purchase and feed formats;
  - unknown ids, which are never retired.

  Grants age only by their recorded claim time (`at`), and only when the id
  is a known grant format whose earn time is not after `at` (a day of slack
  for dated ids). A grant without `at`, or with an unknown or inconsistent
  id, is never retired, however old `at` is. Purchase and feed ids with a
  time in the future never retire, by age or by the sequence cap.
- **Preconditions:** the pass runs once per cold start, and only when all of
  these hold:
  - every save was read cleanly (`parsed` or `absent`), with no migration,
    no fallback, and the current version;
  - a view was captured for every save;
  - the id allocator is seeded;
  - no feed or purchase is in flight.
- **Launch views:** an older read's outcome, migration or merge never fills
  the record, whichever order they arrive in.
- **Mutation checks:** the tests catch each of these breaks:
  - deleting while any side is still original;
  - ignoring intents;
  - ignoring claimable rewards;
  - skipping the age check;
  - dropping the permanent-item exclusion;
  - retiring quarantined grants;
  - dropping the clean-read gate;
  - accepting a stale merge or a stale outcome.

## Backward compatibility (item 6)

- **This build, flag off:** writes the same save format as C4. Builds from
  C4 onwards read its saves.
- **Downgrades are not supported.** No claim is made for opening a save from
  this build, or from any later one, in an earlier build. Saves already
  carry formats that pre-C4 builds were never verified against: C2
  transaction ids (`g|p|f~seq~ms`, `ga~`, `gp~`), C1/C2 intent fields, and
  the C4 claim time `at`. The supported directions are fresh installs and
  upgrades. Google Play blocks downgrades and `expo-updates` is not
  installed, so a downgrade can only happen through a dev or test install.
  Before installing an older build over a newer save, clear the app's data.
- **After activation:** saves may hold `{ retired: true }` stubs and lack
  deleted receipts.
  - Builds from C4 onwards read them safely: any stub means "settled", and an
    intent alongside a stub is kept and reported, never applied.
  - Builds before C4 must never open such a save. They could replay partly
    deleted feeds and purchases. (Downgrades are unsupported anyway; see
    above.)
  - Google Play blocks downgrades, and `expo-updates` is not installed, so
    this matters only for dev and test installs.
  - Every later build must keep the C4 reader rules for as long as any save
    may contain stubs, which in practice is permanently.
- **C6 (task-history compaction) is not covered.** C6 changes the task
  history format. This compatibility statement does not extend to it. C6
  needs its own reader-before-writer plan and review. C5 does not read task
  history rows; it reads only the `appliedRewardGrants` receipts, including
  their `at`.

## D1, corrected (item 7)

Earlier wording, in OWNER_DECISIONS D1: "A damaged shop save still restores
everything the player owns." That is **wrong**.

Keeping permanent-item purchase receipts restores **purchased permanent
items only**. It does **not** restore:

- free gifts from claims;
- milestone items (level 5);
- placed decor positions.

None of these were restored before retention either (V2 addendum §7a).

## Physical-device testing still required (owner)

1. **CAP-4, Android capacity:** connect an Android phone by USB and run
   `scripts\cap4-android.ps1` (see [CAP4_PROCEDURE.md](CAP4_PROCEDURE.md)).
   It uses a separate test app and never touches real saves. Needed before
   activation.
2. **Android acceptance, after activation only:** in a dev build with the
   flag on, complete a feed, a food purchase and a claim. Then cold-start
   twice with the clock set 31 days ahead, and confirm that nothing a player
   sees changes.
3. **Dev-build procedure (from the design):**
   - once C5 has run on a phone, never install a build older than C4 over
     that save;
   - to install one anyway, clear data first with
     `adb shell pm clear com.messmonster.app`, or uninstall.

   Add this to the Android acceptance checklist.
4. **iOS:** untested, so no claim is made.
