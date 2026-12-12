import { cookies } from "next/headers";
import { LOCALE_COOKIE, type Locale, normalizeLocale } from "./config";

export async function getServerLocale(): Promise<Locale> {
  const store = await cookies();
  return normalizeLocale(store.get(LOCALE_COOKIE)?.value);
}
