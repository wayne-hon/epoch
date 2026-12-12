import { describe, expect, it } from "vitest";
import { hasNumber, quoteToneClass, statTone } from "./tone";

describe("A-share quote tone", () => {
  it("paints up moves red and down moves green", () => {
    expect(quoteToneClass(1.2)).toBe("text-down");
    expect(quoteToneClass(0)).toBe("text-down");
    expect(quoteToneClass(-1.2)).toBe("text-up");
  });

  it("maps the same swap onto the Stat tone prop", () => {
    expect(statTone(0.03)).toBe("down");
    expect(statTone(-0.03)).toBe("up");
  });

  it("treats only finite numbers as present", () => {
    expect(hasNumber(0)).toBe(true);
    expect(hasNumber(Number.NaN)).toBe(false);
    expect(hasNumber(null)).toBe(false);
    expect(hasNumber(undefined)).toBe(false);
  });
});
