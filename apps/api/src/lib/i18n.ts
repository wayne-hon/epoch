import type { Context, Env } from "hono";
import { getCookie } from "hono/cookie";

/**
 * API locale negotiation.
 *
 * The API is bilingual (`zh` / `en`) and the language is chosen per request,
 * never stored server-side. Priority, highest first:
 *
 * 1. `?lang=zh|en` — explicit, wins over everything (deep links, API clients).
 * 2. `cookie: epoch.locale` — the same preference the web shell writes, so a
 *    browser that set the UI language also gets localized errors, `/docs` and
 *    `/openapi.json`.
 * 3. `Accept-Language` — standard HTTP content negotiation (`zh-CN` → `zh`).
 * 4. `zh` — the platform's default language.
 *
 * Unknown or malformed values fall through to the next source instead of
 * failing the request: a bad `?lang=` must never turn a 200 into a 400.
 */
export const LOCALES = ["zh", "en"] as const;

export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "zh";

/** Preference cookie shared with the web shell (see `docs/design/i18n-theme.md`). */
export const LOCALE_COOKIE = "epoch.locale";

const LOCALE_ALIASES: Record<string, Locale> = {
  zh: "zh",
  "zh-cn": "zh",
  "zh-hans": "zh",
  "zh-hant": "zh",
  "zh-tw": "zh",
  en: "en",
  "en-us": "en",
  "en-gb": "en",
};

/**
 * Normalizes one language tag (`zh`, `zh-CN`, `en_US`, …) to a supported locale.
 * Returns `null` for anything that is not Chinese or English.
 */
export function normalizeLocale(value: string | null | undefined): Locale | null {
  const tag = value?.trim().toLowerCase();
  if (!tag) return null;
  const alias = LOCALE_ALIASES[tag];
  if (alias) return alias;
  // Unknown region variants (`zh-SG`, `en-AU`, …) still resolve by language.
  const [language = ""] = tag.split(/[-_]/);
  return LOCALE_ALIASES[language] ?? null;
}

interface LanguageRange {
  tag: string;
  quality: number;
}

/**
 * Parses `Accept-Language` into ranges sorted by quality (RFC 9110 §12.5.4).
 * `*` is ignored: it carries no language information, so the next concrete
 * range (or the default) decides.
 */
function parseAcceptLanguage(header: string): LanguageRange[] {
  const ranges: LanguageRange[] = [];
  for (const part of header.split(",")) {
    const [rawTag = "", ...parameters] = part.split(";");
    const tag = rawTag.trim();
    if (!tag || tag === "*") continue;
    let quality = 1;
    for (const parameter of parameters) {
      const [name = "", rawValue = ""] = parameter.split("=");
      if (name.trim().toLowerCase() !== "q") continue;
      const parsed = Number.parseFloat(rawValue);
      if (Number.isFinite(parsed)) quality = parsed;
    }
    if (quality <= 0) continue;
    ranges.push({ tag, quality });
  }
  return ranges.sort((a, b) => b.quality - a.quality);
}

/** First supported locale in `Accept-Language`, or `null`. */
export function localeFromAcceptLanguage(header: string | null | undefined): Locale | null {
  if (!header) return null;
  for (const range of parseAcceptLanguage(header)) {
    const locale = normalizeLocale(range.tag);
    if (locale) return locale;
  }
  return null;
}

export interface LocaleSources {
  query?: string | null | undefined;
  cookie?: string | null | undefined;
  acceptLanguage?: string | null | undefined;
}

/**
 * Pure negotiation used by {@link resolveLocale}; exported so the priority
 * order can be tested without building a request.
 */
export function negotiateLocale(sources: LocaleSources): Locale {
  return (
    normalizeLocale(sources.query) ??
    normalizeLocale(sources.cookie) ??
    localeFromAcceptLanguage(sources.acceptLanguage) ??
    DEFAULT_LOCALE
  );
}

/** Resolves the request locale from the query string, the preference cookie and `Accept-Language`. */
export function resolveLocale<E extends Env>(c: Context<E>): Locale {
  return negotiateLocale({
    query: c.req.query("lang"),
    cookie: getCookie(c, LOCALE_COOKIE),
    acceptLanguage: c.req.header("accept-language"),
  });
}

/** `zh` → `zh-CN`, the BCP 47 tag used for `<html lang>` and Scalar's built-in UI translations. */
export function localeTag(locale: Locale): string {
  return locale === "zh" ? "zh-CN" : "en";
}
