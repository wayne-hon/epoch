import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "../client";
import { deleteFlag, getFlag, setFlag } from "../repositories/system-flags";

describe("system flags repository", () => {
  let handle: DatabaseHandle;
  let db: DatabaseHandle["db"];

  beforeAll(async () => {
    handle = await createDatabase({ url: "sqlite://:memory:", migrate: true });
    db = handle.db;
  }, 60_000);

  afterAll(async () => {
    await handle.close();
  });

  it("reads a flag that was never written as null", async () => {
    await expect(getFlag(db, "never-written")).resolves.toBeNull();
  });

  it("writes a flag and returns it with ISO timestamps and JSON intact", async () => {
    const written = await setFlag(db, {
      key: "test.flag",
      value: { enabled: true, threshold: 0.05, labels: ["a", "b"], note: null },
      updatedBy: "operator-1",
      reason: "turning it on",
      updatedAt: new Date("2026-01-02T03:04:05.000Z"),
    });

    expect(written.key).toBe("test.flag");
    expect(written.value).toEqual({
      enabled: true,
      threshold: 0.05,
      labels: ["a", "b"],
      note: null,
    });
    expect(written.updatedBy).toBe("operator-1");
    expect(written.reason).toBe("turning it on");
    expect(written.updatedAt).toBe("2026-01-02T03:04:05.000Z");

    await expect(getFlag(db, "test.flag")).resolves.toEqual(written);
  });

  it("upserts in place: a second write replaces the value, it does not append", async () => {
    await setFlag(db, { key: "test.upsert", value: { version: 1 }, updatedBy: "a" });
    await setFlag(db, {
      key: "test.upsert",
      value: { version: 2 },
      updatedBy: "b",
      reason: "second write",
      updatedAt: new Date("2026-02-01T00:00:00.000Z"),
    });

    const flag = await getFlag<{ version: number }>(db, "test.upsert");
    expect(flag?.value).toEqual({ version: 2 });
    expect(flag?.updatedBy).toBe("b");
    expect(flag?.reason).toBe("second write");
    expect(flag?.updatedAt).toBe("2026-02-01T00:00:00.000Z");

    // A truncated key is the same flag, not a second row.
    await expect(getFlag(db, "  test.upsert  ")).resolves.toEqual(flag);
  });

  it("round-trips scalar and array JSON values", async () => {
    await setFlag(db, { key: "test.scalar", value: 42 });
    await setFlag(db, { key: "test.array", value: [1, "two", false] });

    await expect(getFlag<number>(db, "test.scalar")).resolves.toMatchObject({ value: 42 });
    await expect(getFlag(db, "test.array")).resolves.toMatchObject({ value: [1, "two", false] });
  });

  it("deletes a flag and reports whether it existed", async () => {
    await setFlag(db, { key: "test.delete", value: { gone: false } });
    await expect(deleteFlag(db, "test.delete")).resolves.toBe(true);
    await expect(getFlag(db, "test.delete")).resolves.toBeNull();
    await expect(deleteFlag(db, "test.delete")).resolves.toBe(false);
  });

  it("rejects empty keys, non-finite timestamps and non-JSON values before touching the table", async () => {
    await expect(getFlag(db, "   ")).rejects.toThrow(/key must not be empty/);
    await expect(setFlag(db, { key: "", value: {} })).rejects.toThrow(/key must not be empty/);
    await expect(
      setFlag(db, { key: "test.bad-date", value: {}, updatedAt: new Date("not a date") }),
    ).rejects.toThrow(/valid date/);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    await expect(setFlag(db, { key: "test.cyclic", value: cyclic as never })).rejects.toThrow(
      /not JSON-serialisable/,
    );
    await expect(getFlag(db, "test.cyclic")).resolves.toBeNull();
  });
});
