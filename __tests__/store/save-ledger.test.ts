/**
 * The save ledger (C1, review finding V2-02): an intent may only be dropped
 * once the snapshot that really contains its effects has reached the phone.
 *
 * These drive the ledger directly, write by write, so ordering, overlap,
 * late answers and resets can be arranged exactly. Answer order is never
 * taken as the order writes were applied (C1-R01, package 16).
 */
import {
  DurableResult,
  needsRewrite,
  noteSaveReadStarted,
  noteWriteIssued,
  noteWriteSettled,
  openWaitCount,
  whenDurable,
} from "@/store/save-ledger";

let n = 0;
/** A fresh save name per test: the ledger is module state. */
function save(): string {
  n += 1;
  return `test-save-${n}`;
}

async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function track(names: string[], rewriters: Record<string, () => void> = {}) {
  const seen: DurableResult[] = [];
  const wait = whenDurable(names, (r) => seen.push(r), rewriters);
  return { seen, wait };
}

describe("one save", () => {
  it("acknowledges when the write carrying the change succeeds", async () => {
    const s = save();
    const w = noteWriteIssued(s); // the effect's snapshot
    const { seen } = track([s]);
    await flush();
    expect(seen).toEqual([]);
    noteWriteSettled(s, w, "ok");
    expect(seen).toEqual(["durable"]);
  });

  it("never answers synchronously", () => {
    const s = save();
    noteWriteSettled(s, noteWriteIssued(s), "ok");
    const { seen } = track([s]);
    expect(seen).toEqual([]);
  });

  it("does not acknowledge from a write that settled before the change", async () => {
    const s = save();
    noteWriteSettled(s, noteWriteIssued(s), "ok"); // older, without the change
    const w = noteWriteIssued(s); // the change
    const { seen } = track([s]);
    await flush();
    expect(seen).toEqual([]);
    noteWriteSettled(s, w, "ok");
    expect(seen).toEqual(["durable"]);
  });

  it("a failed write is not an acknowledgement; a later success of the same save is", async () => {
    const s = save();
    const w1 = noteWriteIssued(s);
    const { seen, wait } = track([s]);
    noteWriteSettled(s, w1, "failed");
    await flush();
    expect(seen).toEqual([]);
    expect(needsRewrite(wait.targets[0])).toBe(true);
    const w2 = noteWriteIssued(s); // a retry or any unrelated later write
    expect(needsRewrite(wait.targets[0])).toBe(false); // one in flight
    noteWriteSettled(s, w2, "ok");
    expect(seen).toEqual(["durable"]);
  });

  it("a skipped write (save not read this session) is not an acknowledgement", async () => {
    const s = save();
    const w = noteWriteIssued(s);
    const { seen, wait } = track([s]);
    noteWriteSettled(s, w, "skipped");
    await flush();
    expect(seen).toEqual([]);
    expect(needsRewrite(wait.targets[0])).toBe(true);
  });

  it("an older write still in flight blocks the acknowledgement (it could land last)", async () => {
    const s = save();
    const old = noteWriteIssued(s); // stale snapshot, no change
    const w = noteWriteIssued(s); // the change
    const { seen, wait } = track([s]);
    noteWriteSettled(s, w, "ok"); // newer finishes first
    await flush();
    expect(seen).toEqual([]);
    // CORRECTED (C1-R01): the older write succeeding may have been applied
    // after the newer one. It proves nothing; a fresh snapshot is needed.
    noteWriteSettled(s, old, "ok");
    await flush();
    expect(seen).toEqual([]);
    expect(needsRewrite(wait.targets[0])).toBe(true);
    noteWriteSettled(s, noteWriteIssued(s), "ok"); // the fresh snapshot
    expect(seen).toEqual(["durable"]);
  });

  it("…and the same when the late older write is rejected", async () => {
    const s = save();
    const old = noteWriteIssued(s);
    const w = noteWriteIssued(s);
    const { seen } = track([s]);
    noteWriteSettled(s, w, "ok");
    noteWriteSettled(s, old, "failed");
    expect(seen).toEqual(["durable"]);
  });

  it("overlapping writes after the change: any one succeeding is enough", async () => {
    const s = save();
    const w = noteWriteIssued(s);
    const { seen } = track([s]);
    const w2 = noteWriteIssued(s);
    const w3 = noteWriteIssued(s);
    noteWriteSettled(s, w3, "failed");
    noteWriteSettled(s, w, "failed");
    await flush();
    expect(seen).toEqual([]);
    noteWriteSettled(s, w2, "ok");
    expect(seen).toEqual(["durable"]);
  });

  it("a re-read of the save cancels the wait instead of acknowledging it", async () => {
    const s = save();
    const w = noteWriteIssued(s);
    const { seen, wait } = track([s]);
    noteWriteSettled(s, w, "failed");
    noteSaveReadStarted(s);
    expect(seen).toEqual(["cancelled"]);
    // A success after the reset says nothing about the old memory.
    noteWriteSettled(s, noteWriteIssued(s), "ok");
    expect(seen).toEqual(["cancelled"]);
    expect(needsRewrite(wait.targets[0])).toBe(false);
  });

  it("a write from before a re-read cannot acknowledge a change made after it", async () => {
    const s = save();
    const old = noteWriteIssued(s);
    noteSaveReadStarted(s);
    const w = noteWriteIssued(s);
    const { seen } = track([s]);
    noteWriteSettled(s, w, "ok");
    await flush();
    expect(seen).toEqual([]); // the pre-read write could still land on top
    noteWriteSettled(s, old, "failed");
    expect(seen).toEqual(["durable"]);
  });

  it("with nothing written since the read, the next write must succeed", async () => {
    const s = save();
    noteSaveReadStarted(s);
    const { seen, wait } = track([s]);
    await flush();
    expect(seen).toEqual([]);
    expect(needsRewrite(wait.targets[0])).toBe(true);
    noteWriteSettled(s, noteWriteIssued(s), "ok");
    expect(seen).toEqual(["durable"]);
  });
});

describe("several saves and several waits", () => {
  it("waits for every save named", async () => {
    const a = save();
    const b = save();
    const wa = noteWriteIssued(a);
    const wb = noteWriteIssued(b);
    const { seen } = track([a, b]);
    noteWriteSettled(a, wa, "ok");
    await flush();
    expect(seen).toEqual([]);
    noteWriteSettled(b, wb, "ok");
    expect(seen).toEqual(["durable"]);
  });

  it("one failing save holds only the waits that need it", async () => {
    const a = save();
    const b = save();
    const wa = noteWriteIssued(a);
    const wb = noteWriteIssued(b);
    const onA = track([a]);
    const onBoth = track([a, b]);
    noteWriteSettled(a, wa, "ok");
    noteWriteSettled(b, wb, "failed");
    await flush();
    expect(onA.seen).toEqual(["durable"]);
    expect(onBoth.seen).toEqual([]);
  });

  it("two changes waiting on the same failing save both settle on one later success", async () => {
    const s = save();
    const w1 = noteWriteIssued(s);
    const first = track([s]);
    const w2 = noteWriteIssued(s);
    const second = track([s]);
    noteWriteSettled(s, w1, "failed");
    noteWriteSettled(s, w2, "failed");
    await flush();
    expect(first.seen).toEqual([]);
    expect(second.seen).toEqual([]);
    noteWriteSettled(s, noteWriteIssued(s), "ok");
    expect(first.seen).toEqual(["durable"]);
    expect(second.seen).toEqual(["durable"]);
  });

  it("an earlier change is acknowledged by a write that a later change made", async () => {
    const s = save();
    const w1 = noteWriteIssued(s);
    const first = track([s]);
    noteWriteSettled(s, w1, "failed");
    const w2 = noteWriteIssued(s); // a second change, newer snapshot
    const second = track([s]);
    noteWriteSettled(s, w2, "ok");
    expect(first.seen).toEqual(["durable"]);
    expect(second.seen).toEqual(["durable"]);
  });

  it("finished and cancelled waits are cleaned up; a dropped wait never answers", async () => {
    const before = openWaitCount();
    const s = save();
    const w = noteWriteIssued(s);
    const kept = track([s]);
    const dropped = track([s]);
    expect(openWaitCount()).toBe(before + 2);
    dropped.wait.cancel();
    expect(openWaitCount()).toBe(before + 1);
    noteWriteSettled(s, w, "ok");
    expect(kept.seen).toEqual(["durable"]);
    expect(dropped.seen).toEqual([]);
    expect(openWaitCount()).toBe(before);
  });

  it("an unknown sequence number settling changes nothing", async () => {
    const s = save();
    const w = noteWriteIssued(s);
    const { seen } = track([s]);
    noteWriteSettled(s, w + 50, "ok");
    await flush();
    expect(seen).toEqual([]);
    noteWriteSettled(s, w, "ok");
    noteWriteSettled(s, w, "failed"); // a second answer for the same write
    expect(seen).toEqual(["durable"]);
  });
});

describe("C1-R01: an older write that succeeds may have been applied last", () => {
  it("R0: W1 (100, no receipt) answers ok after W2 (120 + receipt): never durable while disk could be 100", async () => {
    const s = save();
    const w1 = noteWriteIssued(s); // 100 points, no receipt
    const w2 = noteWriteIssued(s); // 120 points + receipt
    const { seen, wait } = track([s]);
    noteWriteSettled(s, w2, "ok"); // W2 reaches disk
    await flush();
    expect(seen).toEqual([]);
    noteWriteSettled(s, w1, "ok"); // W1 may overwrite it
    await flush();
    expect(seen).toEqual([]);
    expect(needsRewrite(wait.targets[0])).toBe(true);
  });

  it("issues one fresh snapshot when the save goes quiet, and that snapshot proves it", async () => {
    const s = save();
    const w1 = noteWriteIssued(s);
    const w2 = noteWriteIssued(s);
    let fresh = 0;
    const { seen } = track([s], {
      [s]: () => {
        fresh += 1;
      },
    });
    noteWriteSettled(s, w2, "ok");
    expect(fresh).toBe(0); // w1 still in flight: not quiet yet
    noteWriteSettled(s, w1, "ok");
    expect(fresh).toBe(1);
    const f = noteWriteIssued(s); // what the rewriter would issue
    noteWriteSettled(s, f, "ok");
    expect(seen).toEqual(["durable"]);
  });

  it("coalesces: several waits on the same save share one fresh snapshot", async () => {
    const s = save();
    const w1 = noteWriteIssued(s);
    const w2 = noteWriteIssued(s);
    let fresh = 0;
    const rewrite = {
      [s]: () => {
        fresh += 1;
      },
    };
    const a = track([s], rewrite);
    const b = track([s], rewrite);
    noteWriteSettled(s, w2, "ok");
    noteWriteSettled(s, w1, "ok");
    expect(fresh).toBe(1);
    noteWriteSettled(s, noteWriteIssued(s), "ok");
    expect(a.seen).toEqual(["durable"]);
    expect(b.seen).toEqual(["durable"]);
  });

  it("at most one automatic fresh snapshot per wait; none after a plain failure", async () => {
    const s = save();
    const w1 = noteWriteIssued(s);
    const w2 = noteWriteIssued(s);
    let fresh = 0;
    const { seen } = track([s], {
      [s]: () => {
        fresh += 1;
      },
    });
    noteWriteSettled(s, w2, "ok");
    noteWriteSettled(s, w1, "ok");
    expect(fresh).toBe(1);
    noteWriteSettled(s, noteWriteIssued(s), "failed"); // the fresh one fails
    expect(fresh).toBe(1); // no second automatic attempt
    expect(seen).toEqual([]);

    const t = save();
    const only = noteWriteIssued(t);
    let freshT = 0;
    track([t], {
      [t]: () => {
        freshT += 1;
      },
    });
    noteWriteSettled(t, only, "failed"); // plain failure: recovery passes retry
    expect(freshT).toBe(0);
  });

  it("a write from before a re-read that succeeds cannot let a post-read snapshot prove the save", async () => {
    const s = save();
    const old = noteWriteIssued(s); // pre-read snapshot, may lack the change
    noteSaveReadStarted(s);
    const w = noteWriteIssued(s); // post-read change
    const { seen, wait } = track([s]);
    noteWriteSettled(s, w, "ok");
    noteWriteSettled(s, old, "ok"); // could have landed after w
    await flush();
    expect(seen).toEqual([]);
    expect(needsRewrite(wait.targets[0])).toBe(true);
  });

  it("a skipped write never triggers a fresh snapshot", async () => {
    const s = save();
    const w = noteWriteIssued(s);
    let fresh = 0;
    track([s], {
      [s]: () => {
        fresh += 1;
      },
    });
    noteWriteSettled(s, w, "skipped");
    await flush();
    expect(fresh).toBe(0);
  });
});
