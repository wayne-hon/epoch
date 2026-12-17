"use client";

import { buttonVariants } from "@epoch/ui";
import Link from "next/link";
import { useI18n } from "@/lib/i18n";

export default function NotFound() {
  const { t } = useI18n();

  return (
    <div className="page-shell flex min-h-[60vh] flex-col items-center justify-center py-20 text-center">
      <span className="font-mono text-[11px] uppercase tracking-[0.2em] text-faint">
        {t("notFound.eyebrow")}
      </span>
      <h1 className="mt-3 text-2xl font-semibold tracking-tight text-foreground">
        {t("notFound.title")}
      </h1>
      <p className="mt-2 max-w-sm text-sm text-muted">{t("notFound.body")}</p>
      <div className="mt-6 flex items-center gap-2">
        <Link href="/" className={buttonVariants({ variant: "primary", size: "sm" })}>
          {t("common.dashboard")}
        </Link>
        <Link href="/watchlist" className={buttonVariants({ variant: "outline", size: "sm" })}>
          {t("nav.watchlist")}
        </Link>
      </div>
    </div>
  );
}
