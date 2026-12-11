import {
  Cap4Storage,
  cap4LogLine,
  isCap4Build,
  runCap4Probe,
} from "@/utils/cap4-probe";

const mockConfig: { expoConfig: Record<string, unknown> | null } = {
  expoConfig: null,
};
jest.mock("expo-constants", () => ({
  __esModule: true,
  get default() {
    return mockConfig;
  },
}));

/** In-memory storage with Android-like limits: a total cap and a row cap on reads. */
function limitedStorage(
  capBytes: number,
  rowReadCap: number,
  seed: Record<string, string> = {},
) {
  const data = new Map(Object.entries(seed));
  const used = () => [...data.values()].reduce((n, v) => n + v.length, 0);
  const storage: Cap4Storage = {
    async getItem(key) {
      const v = data.get(key) ?? null;
      if (v !== null && v.length > rowReadCap)
        throw new Error("Row too big to fit into CursorWindow");
      return v;
    },
    async setItem(key, value) {
      const growth = value.length - (data.get(key)?.length ?? 0);
      if (used() + growth > capBytes)
        throw new Error("database or disk is full (code 13 SQLITE_FULL)");
      data.set(key, value);
    },
    async removeItem(key) {
      data.delete(key);
    },
    async getAllKeys() {
      return [...data.keys()];
    },
  };
  return { storage, data };
}

const KIB = 1024;
const small = {
  rowSizes: [4 * KIB, 40 * KIB],
  chunkBytes: 16 * KIB,
  boundBytes: 1024 * KIB,
};

describe("CAP-4 probe", () => {
  it("measures capacity, failure isolation and recovery, then removes only its own keys", async () => {
    const real = { "mm-player": '{"state":{}}', other: "keep" };
    const { storage, data } = limitedStorage(200 * KIB, 20 * KIB, real);
    const report = await runCap4Probe(storage, { os: "test" }, small);

    expect(report.rows).toEqual([
      expect.objectContaining({
        bytes: 4 * KIB,
        write: { ok: true },
        read: { ok: true, intact: true },
      }),
      expect.objectContaining({
        bytes: 40 * KIB,
        write: { ok: true },
        read: expect.objectContaining({ ok: false }),
      }),
    ]);
    expect(report.capacity.stoppedBy).toBe("write-failed");
    expect(report.capacity.firstFailure).toMatch(/SQLITE_FULL/);
    expect(report.capacity.filledBytes).toBeGreaterThan(100 * KIB);
    expect(report.isolation.controlRowsIntact).toBe(true);
    expect(report.isolation.fillRowsIntact).toBe(true);
    expect(report.recovery.smallWriteAfterFree.ok).toBe(true);
    expect(report.recovery.overwriteAfterFree.ok).toBe(true);
    expect(report.cleanup).toEqual({ leftoverKeys: 0, ok: true });
    expect(Object.fromEntries(data)).toEqual(real);
  });

  it("stops at the safety bound on a roomy device and still cleans up", async () => {
    const { storage, data } = limitedStorage(Infinity, Infinity);
    const report = await runCap4Probe(storage, {}, small);
    expect(report.capacity).toMatchObject({
      stoppedBy: "safety-bound",
      filledBytes: 1024 * KIB,
    });
    expect(report.isolation.smallWriteWhenFull.ok).toBe(true);
    expect(data.size).toBe(0);
  });

  it("clears keys left by an interrupted earlier run first", async () => {
    const { storage, data } = limitedStorage(Infinity, Infinity, {
      "cap4:fill:7": "x",
    });
    await runCap4Probe(storage, {}, small);
    expect(data.size).toBe(0);
  });

  it("emits one parseable result line", async () => {
    const { storage } = limitedStorage(Infinity, Infinity);
    const line = cap4LogLine(await runCap4Probe(storage, {}, small));
    expect(line.startsWith("CAP4_RESULT ")).toBe(true);
    expect(JSON.parse(line.slice(12)).probe).toBe("cap4");
  });

  it("runs only in the separate CAP-4 build, never in the real app", () => {
    mockConfig.expoConfig = { android: { package: "com.messmonster.app" } };
    expect(isCap4Build()).toBe(false);
    mockConfig.expoConfig = {
      android: { package: "com.messmonster.app" },
      extra: { cap4: true },
    };
    expect(isCap4Build()).toBe(false);
    mockConfig.expoConfig = {
      android: { package: "com.messmonster.app.cap4" },
    };
    expect(isCap4Build()).toBe(false);
    mockConfig.expoConfig = {
      android: { package: "com.messmonster.app.cap4" },
      extra: { cap4: true },
    };
    expect(isCap4Build()).toBe(true);
    mockConfig.expoConfig = null;
    expect(isCap4Build()).toBe(false);
  });

  it("the real app config is unchanged unless APP_VARIANT=cap4", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- plain-JS Expo config
    const appConfig = require("../../app.config.js");
    const base = require("../../app.json").expo;
    const prev = process.env.APP_VARIANT;
    try {
      delete process.env.APP_VARIANT;
      expect(appConfig({ config: base })).toBe(base);
      process.env.APP_VARIANT = "cap4";
      const cap4 = appConfig({ config: base });
      expect(cap4.android.package).toBe("com.messmonster.app.cap4");
      expect(cap4.extra.cap4).toBe(true);
      expect(base.android.package).toBe("com.messmonster.app");
    } finally {
      if (prev === undefined) delete process.env.APP_VARIANT;
      else process.env.APP_VARIANT = prev;
    }
  });
});
