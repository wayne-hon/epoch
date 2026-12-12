/**
 * Client-side cookie writer.
 *
 * The Cookie Store API is not available in every browser we support, so the
 * legacy API stays behind one small, testable helper instead of being sprinkled
 * through the i18n and theme providers.
 */
export function writeCookie(name: string, value: string, maxAgeSeconds = 31_536_000): void {
  if (typeof document === "undefined") return;
  // biome-ignore lint/suspicious/noDocumentCookie: Cookie Store API is not universally available.
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=${maxAgeSeconds}; samesite=lax`;
}
