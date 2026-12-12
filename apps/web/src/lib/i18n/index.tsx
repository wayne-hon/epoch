"use client";

import { useRouter } from "next/navigation";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { writeCookie } from "../cookie";
import { LOCALE_COOKIE, type Locale, normalizeLocale } from "./config";
import { dictionaries, getDictionary, type TranslationKey } from "./dictionary";
import { localeTag, translate } from "./labels";

export type TranslationParams = Record<string, string | number>;

interface I18nContextValue {
  locale: Locale;
  t: (key: TranslationKey, params?: TranslationParams) => string;
  setLocale: (locale: Locale) => void;
  formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
  formatDate: (value: string | number | Date, options?: Intl.DateTimeFormatOptions) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({
  initialLocale,
  children,
}: {
  initialLocale: Locale;
  children: ReactNode;
}) {
  const router = useRouter();
  const [locale, setLocaleState] = useState<Locale>(normalizeLocale(initialLocale));

  useEffect(() => {
    document.documentElement.lang = localeTag(locale);
  }, [locale]);

  const setLocale = useCallback(
    (next: Locale) => {
      const normalized = normalizeLocale(next);
      writeCookie(LOCALE_COOKIE, normalized);
      setLocaleState(normalized);
      router.refresh();
    },
    [router],
  );

  const dictionary = getDictionary(locale);

  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams) => translate(dictionary, key, params),
    [dictionary],
  );

  const formatNumber = useCallback(
    (value: number, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat(localeTag(locale), options).format(value),
    [locale],
  );

  const formatDate = useCallback(
    (value: string | number | Date, options?: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(localeTag(locale), {
        dateStyle: "medium",
        timeStyle: "short",
        ...options,
      }).format(new Date(value)),
    [locale],
  );

  const value = useMemo(
    () => ({ locale, t, setLocale, formatNumber, formatDate }),
    [locale, t, setLocale, formatNumber, formatDate],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (!context) throw new Error("useI18n must be used inside I18nProvider");
  return context;
}

export {
  agentStatusKey,
  assetClassLabelKey,
  isKnownAssetClass,
  isKnownMarket,
  localeTag,
  marketLabelKey,
  toolLabelKey,
} from "./labels";
export type { Locale, TranslationKey };
export { dictionaries };
