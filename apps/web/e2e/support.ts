import type { BrowserContext } from "@playwright/test";

const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3000";

/**
 * The app defaults to Chinese. Tests that assert on copy pin the locale and
 * theme through cookies so they are deterministic regardless of the machine's
 * `prefers-color-scheme`.
 */
export async function pinPreferences(
  context: BrowserContext,
  options: { locale?: "zh" | "en"; theme?: "light" | "dark" | "system" } = {},
): Promise<void> {
  await context.addCookies([
    { name: "epoch.locale", value: options.locale ?? "en", url: baseURL },
    { name: "epoch.theme", value: options.theme ?? "dark", url: baseURL },
  ]);
}
