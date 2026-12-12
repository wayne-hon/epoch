"use client";

import { cn } from "@epoch/ui";
import { Check, Languages, Monitor, Moon, SlidersHorizontal, Sun } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type Locale, useI18n } from "@/lib/i18n";
import { type ThemePreference, useTheme } from "@/lib/theme";

const THEME_ICONS = {
  light: Sun,
  dark: Moon,
  system: Monitor,
} as const;

export function PreferencesMenu() {
  const { t, locale, setLocale } = useI18n();
  const { theme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function onPointerDown(event: MouseEvent) {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const themeOptions: Array<{ value: ThemePreference; label: string }> = [
    { value: "light", label: t("common.themeLight") },
    { value: "dark", label: t("common.themeDark") },
    { value: "system", label: t("common.themeSystem") },
  ];
  const localeOptions: Array<{ value: Locale; label: string }> = [
    { value: "zh", label: "中文" },
    { value: "en", label: "English" },
  ];

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-label={t("common.preferences")}
        aria-expanded={open}
        className="grid size-8 place-items-center rounded-full border border-border bg-panel/60 text-muted transition-colors hover:border-accent/40 hover:text-foreground"
      >
        <SlidersHorizontal className="size-3.5" />
      </button>

      {open ? (
        <div className="absolute right-0 top-full z-50 mt-2 w-64 overflow-hidden rounded-xl border border-border bg-surface p-3 shadow-2xl shadow-black/40">
          <div>
            <p className="px-1 text-[10px] font-medium uppercase tracking-[0.14em] text-faint">
              {t("common.theme")}
            </p>
            <div className="mt-1.5 grid grid-cols-3 gap-1">
              {themeOptions.map((option) => {
                const Icon = THEME_ICONS[option.value];
                const active = theme === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => setTheme(option.value)}
                    className={cn(
                      "flex flex-col items-center gap-1 rounded-md border px-2 py-2 text-[10px] transition-colors",
                      active
                        ? "border-accent/40 bg-accent/10 text-foreground"
                        : "border-transparent text-muted hover:bg-panel/60 hover:text-foreground",
                    )}
                    aria-pressed={active}
                  >
                    <Icon className="size-3.5" />
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="my-3 h-px bg-border/70" />

          <div>
            <p className="flex items-center gap-1.5 px-1 text-[10px] font-medium uppercase tracking-[0.14em] text-faint">
              <Languages className="size-3" /> {t("common.language")}
            </p>
            <div className="mt-1.5 space-y-0.5">
              {localeOptions.map((option) => {
                const active = locale === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => setLocale(option.value)}
                    className={cn(
                      "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-xs transition-colors",
                      active
                        ? "bg-panel text-foreground"
                        : "text-muted hover:bg-panel/60 hover:text-foreground",
                    )}
                    aria-pressed={active}
                  >
                    {option.label}
                    {active ? <Check className="size-3.5 text-accent" /> : null}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
