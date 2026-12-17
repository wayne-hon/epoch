import { expect, it } from "vitest";
import { publishedRule } from "../biying-docs";
import { biyingFeeds, publicationTime, releaseKey } from "../biying-schedule";

it("changes daily and weekly cache epochs exactly on the publication boundary", () => {
  for (const [id, slot, period] of [
    ["cn.sector.members_biying", "2026-12-19T11:00:00+08:00", 7],
    ["cn.equity.profile_biying", "2026-12-17T03:30:00+08:00", 1],
  ] as const) {
    const at = Date.parse(slot);
    expect(releaseKey(id, at)).not.toBe(releaseKey(id, at - 1));
    expect(releaseKey(id, at)).toBe(releaseKey(id, at + period * 86400000 - 1));
  }
  expect(publicationTime(biyingFeeds.find((f) => f.doc === 5)!, "2026-12-17")).toBeNull();
  expect(publishedRule("每周六11:00")).toBe("sat 11:00");
  expect(publishedRule("每日1点")).toBe("01:00");
  expect(publishedRule("每日03:30")).toBe("03:30");
  expect(publishedRule("暂未公布")).toBeNull();
});
