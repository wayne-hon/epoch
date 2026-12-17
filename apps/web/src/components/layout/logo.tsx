"use client";

import { cn } from "@epoch/ui";
import Link from "next/link";
import { useI18n } from "@/lib/i18n";

export function Logo({ className }: { className?: string }) {
  const { t } = useI18n();
  return (
    <Link
      href="/"
      className={cn("group flex items-center gap-2.5 outline-none", className)}
      aria-label="Epoch home"
    >
      <span className="relative grid size-8 place-items-center rounded-[9px] border border-border bg-panel/70 transition-colors group-hover:border-accent/50">
        <svg viewBox="0 0 24 24" className="size-[18px]" aria-hidden="true">
          <path
            d="M5 19V9.5M11 19V5M17 19v-6.5"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            className="text-foreground/80"
          />
          <circle cx="17" cy="9.5" r="2" className="fill-accent" />
        </svg>
      </span>
      <span className="hidden flex-col leading-none sm:flex">
        <span className="text-[13px] font-semibold tracking-[0.28em] text-foreground">EPOCH</span>
        <span className="mt-1 text-[9px] uppercase tracking-[0.2em] text-faint">
          {t("brand.tagline")}
        </span>
      </span>
    </Link>
  );
}
