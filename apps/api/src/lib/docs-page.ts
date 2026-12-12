import type { ApiReferenceConfiguration } from "@scalar/hono-api-reference";
import { type Locale, localeTag } from "./i18n";

/**
 * `/docs` page copy and HTML post-processing.
 *
 * Scalar renders a complete HTML document from the OpenAPI spec; the title and
 * the API intro (the spec's `info.description`) are localized through the
 * per-locale config/spec URL. The language switcher itself is injected into the
 * rendered document, because Scalar has no slot for arbitrary body HTML and we
 * do not want to depend on its internal DOM beyond the page shell.
 */
export const DOCS_PAGE_TITLE: Record<Locale, string> = {
  zh: "Epoch API 参考（中文）",
  en: "Epoch API Reference",
};

/** The intro rendered by Scalar comes from the localized spec; this is the shell's one-line summary. */
export const DOCS_PAGE_TAGLINE: Record<Locale, string> = {
  zh: "Epoch 平台 · 市场数据、分析原语与回测 API",
  en: "Epoch platform · market data, analysis primitives and backtesting",
};

export const DOCS_SWITCHER_ID = "epoch-docs-locale";

/**
 * Scalar configuration for one locale.
 *
 * - `spec.url` carries `?lang=`, so the rendered reference fetches the same
 *   localized document a client would get from `/openapi.json?lang=`.
 * - `localization.locale` asks Scalar to translate its own chrome (buttons,
 *   search, test-request labels) as well.
 */
export function docsReferenceConfig(
  locale: Locale,
): Partial<ApiReferenceConfiguration> & { pageTitle: string } {
  return {
    spec: { url: `/openapi.json?lang=${locale}` },
    theme: "deepSpace",
    pageTitle: DOCS_PAGE_TITLE[locale],
    localization: { locale: localeTag(locale) },
  };
}

function switcherHtml(locale: Locale): string {
  const link = (target: Locale, label: string) => {
    const active = target === locale;
    const attributes = active ? ' aria-current="page" data-active="true"' : "";
    return `<a href="/docs?lang=${target}" hreflang="${localeTag(target)}"${attributes}>${label}</a>`;
  };
  return (
    `<div id="${DOCS_SWITCHER_ID}" data-locale="${locale}" role="navigation" aria-label="Language">` +
    `<span class="epoch-docs-tagline">${DOCS_PAGE_TAGLINE[locale]}</span>` +
    `<span class="epoch-docs-links">${link("zh", "中文")}<span aria-hidden="true">/</span>${link("en", "English")}</span>` +
    `</div>`
  );
}

const SWITCHER_STYLE =
  `<style type="text/css">` +
  `#${DOCS_SWITCHER_ID}{position:fixed;top:12px;right:16px;z-index:2147483647;display:flex;gap:12px;align-items:center;` +
  `padding:6px 12px;border-radius:999px;background:rgba(20,20,24,.86);color:#f6f6f0;` +
  `font:12px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;backdrop-filter:blur(6px);}` +
  `#${DOCS_SWITCHER_ID} a{color:#f6f6f0;text-decoration:none;opacity:.7;}` +
  `#${DOCS_SWITCHER_ID} a[data-active="true"]{opacity:1;font-weight:600;color:#e36002;}` +
  `#${DOCS_SWITCHER_ID} .epoch-docs-links{display:flex;gap:6px;align-items:center;opacity:.9;}` +
  `#${DOCS_SWITCHER_ID} .epoch-docs-tagline{opacity:.7;}` +
  `</style>`;

/**
 * Injects the locale switcher, a localized `<html lang>` and `hreflang` alternates
 * into Scalar's rendered page. Missing anchors (a future Scalar shell change) do
 * not throw: the page is still served without the switcher.
 */
export function localizeDocsPage(html: string, locale: Locale): string {
  let localized = html.replace("<html>", `<html lang="${localeTag(locale)}">`);

  const alternates =
    `<link rel="alternate" hreflang="zh-CN" href="/docs?lang=zh" />` +
    `<link rel="alternate" hreflang="en" href="/docs?lang=en" />` +
    SWITCHER_STYLE;
  localized = localized.replace("</head>", `${alternates}</head>`);

  return localized.replace('<div id="app"></div>', `${switcherHtml(locale)}<div id="app"></div>`);
}
