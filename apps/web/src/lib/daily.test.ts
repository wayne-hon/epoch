import { describe, expect, it } from "vitest";
import {
  clearReviewDraft,
  emptyReviewFields,
  hasReviewContent,
  loadReviewDraft,
  parseReviewDraft,
  reviewDraftKey,
  saveReviewDraft,
  serializeReviewDraft,
  serializeReviewFields,
  shiftDateKey,
  todayDateKey,
} from "./daily";

describe("daily date keys", () => {
  it("formats the local calendar day, not the UTC day", () => {
    // 23:30 local on the 3rd must stay the 3rd: an evening review is today's.
    expect(todayDateKey(new Date(2026, 11, 3, 23, 30))).toBe("2026-12-03");
    expect(todayDateKey(new Date(2026, 0, 1, 0, 5))).toBe("2026-01-01");
    expect(todayDateKey(new Date(2026, 8, 9, 12, 0))).toBe("2026-09-09");
  });

  it("steps one day across month and year boundaries", () => {
    expect(shiftDateKey("2026-12-03", 1)).toBe("2026-12-04");
    expect(shiftDateKey("2026-12-03", -1)).toBe("2026-12-02");
    expect(shiftDateKey("2026-12-03", 0)).toBe("2026-12-03");
    expect(shiftDateKey("2026-03-01", -1)).toBe("2026-02-28");
    expect(shiftDateKey("2026-01-01", -1)).toBe("2025-12-31");
    expect(shiftDateKey("2025-12-31", 1)).toBe("2026-01-01");
  });

  it("keeps malformed or impossible keys unchanged instead of throwing", () => {
    expect(shiftDateKey("", 1)).toBe("");
    expect(shiftDateKey("not-a-date", 1)).toBe("not-a-date");
    expect(shiftDateKey("2026-2-3", 1)).toBe("2026-2-3");
    // 2026-02-30 is not a real day; a rolled-over Date must not be trusted.
    expect(shiftDateKey("2026-02-30", 1)).toBe("2026-02-30");
    expect(shiftDateKey("2026-12-03", 1.5)).toBe("2026-12-03");
  });

  it("names the localStorage fallback as a draft, one key per day", () => {
    expect(reviewDraftKey("2026-12-03")).toBe("epoch.daily.review.draft.2026-12-03");
    expect(reviewDraftKey("2026-12-04")).not.toBe(reviewDraftKey("2026-12-03"));
  });
});

describe("daily review fields", () => {
  it("serializes in a stable order so dirty checks do not depend on key order", () => {
    const fields = emptyReviewFields();
    expect(serializeReviewFields(fields)).toBe(JSON.stringify(["", "", "", ""]));

    const inserted = {
      hits: "broke 3,250",
      misses: "",
      deviation: "volume mismatch",
      constraints: "",
    };
    const reordered = {
      deviation: "volume mismatch",
      constraints: "",
      hits: "broke 3,250",
      misses: "",
    };
    expect(serializeReviewFields(inserted)).toBe(serializeReviewFields(reordered));
  });

  it("treats whitespace-only text as no content", () => {
    expect(hasReviewContent(emptyReviewFields())).toBe(false);
    expect(hasReviewContent({ ...emptyReviewFields(), hits: "   \n " })).toBe(false);
    expect(hasReviewContent({ ...emptyReviewFields(), constraints: "no new positions" })).toBe(
      true,
    );
  });
});

describe("daily review draft", () => {
  it("round-trips fields through the stored JSON", () => {
    const fields = {
      hits: "breadth held",
      misses: "missed the reversal",
      deviation: "late session flow",
      constraints: "max 2 new positions",
    };
    const parsed = parseReviewDraft(serializeReviewDraft(fields, "2026-12-03T12:00:00.000Z"));
    expect(parsed).not.toBeNull();
    expect(parsed?.fields).toEqual(fields);
    expect(parsed?.updatedAt).toBe("2026-12-03T12:00:00.000Z");
  });

  it("rejects blank, corrupt and non-object drafts", () => {
    expect(parseReviewDraft(null)).toBeNull();
    expect(parseReviewDraft("")).toBeNull();
    expect(parseReviewDraft("{")).toBeNull();
    expect(parseReviewDraft("42")).toBeNull();
    expect(parseReviewDraft("null")).toBeNull();
    expect(parseReviewDraft("{}")).toBeNull();
  });

  it("never leaves an empty draft behind and loads what it saved", () => {
    // The node test environment has no localStorage; these calls must be safe no-ops.
    expect(saveReviewDraft("2026-12-03", emptyReviewFields())).toBeNull();
    expect(loadReviewDraft("2026-12-03")).toBeNull();
    clearReviewDraft("2026-12-03");
    const saved = saveReviewDraft("2026-12-03", {
      ...emptyReviewFields(),
      hits: "indexes gapped up",
    });
    expect(saved?.fields.hits).toBe("indexes gapped up");
    expect(typeof saved?.updatedAt).toBe("string");
  });
});
