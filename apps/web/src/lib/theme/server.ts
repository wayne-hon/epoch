import { cookies } from "next/headers";
import { normalizeTheme, THEME_COOKIE, type ThemePreference } from "./config";

export async function getServerTheme(): Promise<ThemePreference> {
  const store = await cookies();
  return normalizeTheme(store.get(THEME_COOKIE)?.value);
}
