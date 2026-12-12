import { describe, expect, it } from "vitest";
import { locales, normalizeLocale } from "./config";
import { zh } from "./dictionaries/zh";
import { dictionaries } from "./dictionary";

describe("i18n dictionaries", () => {
  it("covers every key in every locale", () => {
    const expected = Object.keys(zh).sort();
    for (const locale of locales) {
      expect(Object.keys(dictionaries[locale]).sort()).toEqual(expected);
    }
  });

  it("has no empty translations and matches placeholders", () => {
    const placeholders = (value: string) =>
      [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      const source = zh[key];
      expect(source.trim().length).toBeGreaterThan(0);

      for (const locale of locales) {
        const value = dictionaries[locale][key];
        expect(value.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
        expect(placeholders(value), `${locale}:${key}`).toEqual(placeholders(source));
      }
    }
  });

  it("falls back to the default locale for unknown values", () => {
    expect(normalizeLocale(undefined)).toBe("zh");
    expect(normalizeLocale("fr")).toBe("zh");
    expect(normalizeLocale("en")).toBe("en");
  });
});
