import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EnvSchema, PACKAGE_VERSION, resolveCodeVersion } from "./env";

/**
 * P7 — the registry's `codeVersion` must identify the engine build, not just a
 * package semver that is identical across commits. These tests pin the
 * precedence (`BUILD_ID` → `APP_VERSION` → manifest version) and the "blank
 * variable means not injected" rule, without touching the cached process env.
 */

const manifestVersion = (() => {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  return manifest.version;
})();

describe("codeVersion resolution", () => {
  it("prefers BUILD_ID over APP_VERSION", () => {
    expect(resolveCodeVersion({ BUILD_ID: "ci-2026.12.05-abc1234", APP_VERSION: "1.2.3" })).toBe(
      "ci-2026.12.05-abc1234",
    );
  });

  it("falls back to APP_VERSION when BUILD_ID is absent or blank", () => {
    expect(resolveCodeVersion({ APP_VERSION: "1.2.3" })).toBe("1.2.3");
    expect(resolveCodeVersion({ BUILD_ID: "   ", APP_VERSION: "1.2.3" })).toBe("1.2.3");
  });

  it("falls back to the package manifest version when APP_VERSION is empty", () => {
    expect(resolveCodeVersion({ APP_VERSION: "" })).toBe(PACKAGE_VERSION);
    expect(PACKAGE_VERSION).toBe(manifestVersion);
  });

  it("lets the env schema default APP_VERSION from package.json", () => {
    const parsed = EnvSchema.parse({});
    expect(parsed.APP_VERSION).toBe(manifestVersion);
    expect(parsed.BUILD_ID).toBeUndefined();
    expect(resolveCodeVersion(parsed)).toBe(manifestVersion);
  });

  it("treats a blank BUILD_ID as not injected instead of crashing the boot", () => {
    const parsed = EnvSchema.parse({ BUILD_ID: "  ", APP_VERSION: "9.9.9" });
    expect(parsed.BUILD_ID).toBeUndefined();
    expect(resolveCodeVersion(parsed)).toBe("9.9.9");
  });

  it("keeps an explicitly injected build id", () => {
    const parsed = EnvSchema.parse({ BUILD_ID: "build-42", APP_VERSION: "9.9.9" });
    expect(parsed.BUILD_ID).toBe("build-42");
    expect(resolveCodeVersion(parsed)).toBe("build-42");
  });
});
