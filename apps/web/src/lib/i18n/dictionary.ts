import type { Locale } from "./config";
import { en } from "./dictionaries/en";
import { type TranslationKey, zh } from "./dictionaries/zh";

export type Dictionary = Record<TranslationKey, string>;

export const dictionaries: Record<Locale, Dictionary> = {
  zh,
  en,
};

export function getDictionary(locale: Locale): Dictionary {
  return dictionaries[locale];
}

export type { TranslationKey };
