"use client";

import { cn, Skeleton } from "@epoch/ui";
import { useI18n } from "@/lib/i18n";
import { StatusBadge, VerdictBadge } from "./badges";
import { questionSummary, stageKey, type TeamRunSummary } from "./format";

const SHORT_DATE = { dateStyle: "short", timeStyle: "short" } as const;

/**
 * Dense, selectable run list.
 *
 * Purely presentational: loading/empty/error states are owned by `TeamView`,
 * which is also where the 401 sign-in gate lives.
 */
export function RunList({
  runs,
  selectedRunId,
  onSelect,
}: {
  runs: TeamRunSummary[];
  selectedRunId: string | null;
  onSelect: (runId: string) => void;
}) {
  const { t, formatDate } = useI18n();

  return (
    <ul className="space-y-1.5" aria-label={t("team.list.select")}>
      {runs.map((run) => {
        const active = run.runId === selectedRunId;
        return (
          <li key={run.runId} className="min-w-0">
            <button
              type="button"
              onClick={() => onSelect(run.runId)}
              aria-current={active ? "true" : undefined}
              className={cn(
                "flex w-full min-w-0 flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors",
                active
                  ? "border-accent/40 bg-panel/60"
                  : "border-transparent hover:bg-panel/40 focus-visible:bg-panel/40",
              )}
            >
              <span className="flex min-w-0 flex-wrap items-center gap-1">
                <StatusBadge status={run.status} />
                <VerdictBadge verdict={run.verdict} />
                <span className="num ml-auto shrink-0 text-[10px] text-faint">
                  {formatDate(run.createdAt, SHORT_DATE)}
                </span>
              </span>
              <span className="line-clamp-2 break-words text-[11px] leading-snug text-foreground">
                {questionSummary(run.question)}
              </span>
              <span className="truncate text-[10px] text-faint">{t(stageKey(run.stage))}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function RunListSkeleton() {
  return (
    <div className="space-y-1.5" aria-hidden>
      {Array.from({ length: 6 }).map((_, index) => (
        <div key={index} className="rounded-lg border border-border/50 px-2.5 py-2">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="mt-2 h-3 w-full" />
          <Skeleton className="mt-1.5 h-2.5 w-16" />
        </div>
      ))}
    </div>
  );
}
