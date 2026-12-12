import { isAbsolute } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveDatabaseUrl } from "./database-url";

describe("resolveDatabaseUrl", () => {
  it("keeps non-sqlite URLs untouched", () => {
    expect(resolveDatabaseUrl("postgres://example/db")).toBe("postgres://example/db");
  });

  it("keeps in-memory and absolute sqlite URLs untouched", () => {
    expect(resolveDatabaseUrl("sqlite://:memory:")).toBe("sqlite://:memory:");
    const absolute = "sqlite://D:/data/test.sqlite";
    expect(resolveDatabaseUrl(absolute)).toBe(absolute);
  });

  it("resolves a relative sqlite URL against the repository root", () => {
    const resolved = resolveDatabaseUrl("sqlite://.data/epoch.sqlite");
    const path = resolved.replace("sqlite://", "");
    expect(isAbsolute(path)).toBe(true);
    expect(path.endsWith("/.data/epoch.sqlite")).toBe(true);
  });
});
