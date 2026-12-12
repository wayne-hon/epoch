"use client";

import { Badge, Card } from "@epoch/ui";
import { History } from "lucide-react";
import { useI18n } from "@/lib/i18n";

/**
 * 复盘 placeholder.
 *
 * The review needs sealed-order-book detail the current source cannot prove, so
 * this view ships as an explicit empty shell: a heading, the honest limitation
 * and skeleton frames with no numbers at all.
 */
export function ReviewPanel() {
  const { t } = useI18n();

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium text-foreground">{t("cockpit.review.title")}</h2>
          <p className="mt-1 max-w-2xl text-[11px] leading-relaxed text-muted">
            {t("cockpit.review.subtitle")}
          </p>
        </div>
        <Badge variant="outline" className="gap-1 py-0 text-[10px] leading-4">
          <History className="size-3" />
          {t("cockpit.tab.review")}
        </Badge>
      </div>

      <div className="mt-4 rounded-xl border border-dashed border-border/70 bg-panel/20 p-4">
        <h3 className="text-[11px] font-medium text-foreground">
          {t("cockpit.review.emptyTitle")}
        </h3>
        <p className="mt-1 max-w-xl text-[11px] leading-relaxed text-muted">
          {t("cockpit.review.emptyBody")}
        </p>
        <div className="mt-4 space-y-2" aria-hidden>
          {Array.from({ length: 3 }).map((_, index) => (
            <div key={index} className="h-8 rounded-lg border border-dashed border-border/60" />
          ))}
        </div>
      </div>
    </Card>
  );
}
