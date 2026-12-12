export const themes = ["light", "dark", "system"] as const;
export type ThemePreference = (typeof themes)[number];
export type ResolvedTheme = "light" | "dark";

export const defaultTheme: ThemePreference = "system";
export const THEME_COOKIE = "epoch.theme";

export function isTheme(value: string | undefined | null): value is ThemePreference {
  return value === "light" || value === "dark" || value === "system";
}

export function normalizeTheme(value: string | undefined | null): ThemePreference {
  return isTheme(value) ? value : defaultTheme;
}

export function resolveTheme(preference: ThemePreference, prefersDark: boolean): ResolvedTheme {
  if (preference === "system") return prefersDark ? "dark" : "light";
  return preference;
}

/** Runs before first paint to avoid a theme flash. */
export const themeInitScript = `(function(){try{var m=document.cookie.match(/(?:^|; )epoch\\.theme=(light|dark|system)/);var t=m?m[1]:"system";var d=t==="system"?(window.matchMedia("(prefers-color-scheme: light)").matches?"light":"dark"):t;var r=document.documentElement;r.dataset.theme=d;r.style.colorScheme=d;}catch(e){}})();`;
