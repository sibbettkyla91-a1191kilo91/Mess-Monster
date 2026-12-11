# CAP-4: Android storage-capacity test (V2-06 item 3)

**Goal:** measure, on a real Android phone, what AsyncStorage does at its
limits, before receipt retention is ever enabled. It answers four questions:

- How big can one save row be?
- How much fits in total?
- When storage is full, does a failed write damage other saves?
- Does freeing space make writes work again?

## Isolation: why it cannot touch real saves

- **A separate app.** The test runs in its own app, `com.messmonster.app.cap4`,
  built from this repo with `APP_VARIANT=cap4` (`app.config.js`). Android gives
  every app its own private storage, so the test app cannot read or write
  the real app's (`com.messmonster.app`) saves.
- **Nothing else in the test build.** It shows only the probe screen
  (`components/cap4-probe-screen.tsx`). That screen appears only when both
  the package id and the `cap4` flag match (`isCap4Build`, which is tested).
  Normal builds use `app.json` unchanged.
- **Its own keys only.** Inside its own sandbox, the probe writes only
  `cap4:` keys and removes them at the end.
- **The script never touches the real app.** It never installs, clears,
  launches or uninstalls `com.messmonster.app`. It stops if the generated
  app has any other id. When it finishes, it uninstalls the test app.

## Owner steps (about 5 minutes of your time, plus build time)

1. On the phone, turn on **Developer options**: Settings → About phone →
   tap *Build number* seven times.
2. Turn on **USB debugging** (Settings → System → Developer options).
3. Connect the phone by USB, and tap **Allow** on the "Allow USB debugging?"
   prompt.
4. On the PC, from the repository root, run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\cap4-android.ps1
   ```

5. Keep the phone unlocked until the script prints **Done**. The first
   build takes 10–20 minutes. The probe itself takes a few minutes.
6. Send the result file it names (`cap4-results\cap4-<time>.json`). Either
   attach it to PR #43 or give it to Claude.

You need Android Studio installed. The script uses its JDK and SDK, and
needs no other setup. EAS and its signing credentials are not involved:
the APK is built locally and signed with the debug key.

If the script stops, its message says why (no phone, more than one phone,
build failed, or timed out). Running it again is safe.

## What the probe records (`utils/cap4-probe.ts`)

| Part | Measured |
|---|---|
| `rows` | Write, then read back, one row of 0.5, 1, 1.5, 1.9, 2.1 and 3 MiB. Android reads about 2 MiB per row. |
| `capacity` | Fills in 256 KiB rows until a write fails (Android's default cap is about 6 MiB), up to 16 MiB at most. Records the first error. |
| `isolation` | While storage is full: a small new write, and an overwrite that grows a save-sized row. Whether the four save-sized rows and the fill rows are still intact. |
| `recovery` | After removing half the fill: the same two writes again. |
| `cleanup` | No `cap4:` key left. |

## How the result is used

The result is evidence for V2-06 item 3. Retention stays off until all
eight items are reviewed. The result needs to show these:

- A failed write on a full database leaves the other saves intact.
- Writes recover once space is freed.
- The capacity is far above the size of a large real save.

If any of these does not hold, the design must address it before
activation.

The test covers this phone's Android version only. It makes no iOS claim.
