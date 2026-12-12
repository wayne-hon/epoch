"use client";

import { cn } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Database } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { useDocumentVisible } from "@/lib/live";
import { datasourceProbesQuery } from "@/lib/queries";

/**
 * Datasource health badge for the desk toolbar.
 *
 * The report is a committed probe sweep (`GET /api/v1/datasource/probes`), so:
 *
 * - it is read at a 60 s cadence — a newer request cannot make the report
 *   newer, and the probe sweep itself is expensive;
 * - the badge is amber as soon as one interface is failing, with the failing
 *   ids and the probed instant one click away;
 * - a missing report is a grey state, not an error: the desk still works when
 *   the datasource admin surface is not deployed.
 */
export function DataSourceHealth() {
  const { t, formatDate } = useI18n();
  const visible = useDocumentVisible();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const query = useQuery(datasourceProbesQuery({ enabled: visible }));
  const data = query.data?.status === "ok" ? query.data.data : null;

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const failures = useMemo(
    () =>
      (data?.interfaces ?? [])
        .filter((entry) => entry.failed > 0)
        .sort((left, right) => right.failed - left.failed || left.id.localeCompare(right.id)),
    [data],
  );
  const degraded = useMemo(
    () => (data?.interfaces ?? []).filter((entry) => entry.degraded > 0),
    [data],
  );

  const tone = !data ? "idle" : failures.length > 0 ? "warning" : "ok";
  const failedSamples = data?.totals.failed ?? 0;
  const probedAt = data?.generatedAt ? formatDate(data.generatedAt) : null;

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls="datasource-health-panel"
        aria-label={t("home.desk.dataSource")}
        title={t("home.desk.dataSourceHint")}
        onClick={() => setOpen((current) => !current)}
        className={cn(
          "inline-flex h-8 items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium transition-colors",
          tone === "warning"
            ? "border-warning/40 bg-warning/10 text-warning hover:bg-warning/15"
            : "border-border/80 bg-background/60 text-muted hover:text-foreground",
        )}
      >
        <Database className="size-3.5 shrink-0" aria-hidden />
        <span className={cn("size-1.5 shrink-0 rounded-full", toneClass(tone))} aria-hidden />
        <span className="hidden sm:inline">{t("home.desk.dataSource")}</span>
        {data ? (
          <span className="num text-[10px] opacity-80">
            {t("home.desk.dataSourceHealthy", { ok: data.totals.ok })}
            {failedSamples > 0
              ? ` · ${t("home.desk.dataSourceFailed", { failed: failedSamples })}`
              : ""}
          </span>
        ) : (
          <span className="num text-[10px] opacity-80">—</span>
        )}
        <ChevronDown
          className={cn("size-3 shrink-0 transition-transform", open && "rotate-180")}
          aria-hidden
        />
      </button>

      {open ? (
        <div
          id="datasource-health-panel"
          role="dialog"
          aria-label={t("home.desk.dataSource")}
          className="absolute right-0 top-full z-50 mt-2 w-80 max-w-[calc(100vw-2.5rem)] rounded-lg border border-border bg-background p-3 shadow-2xl shadow-black/40"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-medium text-foreground">{t("home.desk.dataSource")}</h2>
            <span className="num text-[10px] text-faint">
              {data
                ? t("home.desk.dataSourceEndpoints", { count: data.totals.endpoints })
                : t("home.desk.dataSourceUnavailable")}
            </span>
          </div>

          {data ? (
            <>
              <dl className="mt-2 grid grid-cols-3 gap-2 text-[10px]">
                <div className="rounded-md border border-border/60 bg-surface/50 px-2 py-1.5">
                  <dt className="text-faint">{t("home.desk.dataSourceOk")}</dt>
                  <dd className="num mt-0.5 text-sm text-up">{data.totals.ok}</dd>
                </div>
                <div className="rounded-md border border-border/60 bg-surface/50 px-2 py-1.5">
                  <dt className="text-faint">{t("home.desk.dataSourceDegradedCount")}</dt>
                  <dd className="num mt-0.5 text-sm text-warning">{data.totals.degraded}</dd>
                </div>
                <div className="rounded-md border border-border/60 bg-surface/50 px-2 py-1.5">
                  <dt className="text-faint">{t("home.desk.dataSourceFailures")}</dt>
                  <dd
                    className={cn(
                      "num mt-0.5 text-sm",
                      failedSamples > 0 ? "text-warning" : "text-muted",
                    )}
                  >
                    {failedSamples}
                  </dd>
                </div>
              </dl>

              <div className="mt-2 max-h-52 overflow-y-auto">
                {failures.length === 0 ? (
                  <p className="rounded-md border border-border/60 bg-surface/40 px-2 py-1.5 text-[10px] text-faint">
                    {t("home.desk.dataSourceAllOk")}
                  </p>
                ) : (
                  <>
                    <p className="text-[10px] uppercase tracking-[0.12em] text-faint">
                      {t("home.desk.dataSourceFailures")}
                    </p>
                    <ul className="mt-1 space-y-1">
                      {failures.map((entry) => (
                        <li
                          key={entry.id}
                          className="flex items-center justify-between gap-2 rounded-md border border-warning/25 bg-warning/10 px-2 py-1"
                        >
                          <span className="num min-w-0 break-all text-[10px] text-foreground">
                            {entry.id}
                          </span>
                          <span className="num shrink-0 text-[10px] text-warning">
                            {t("home.desk.dataSourceFailed", { failed: entry.failed })}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {degraded.length > 0 ? (
                  <p className="mt-2 text-[10px] text-warning/90">
                    {t("home.desk.dataSourceDegraded", { degraded: degraded.length })}
                  </p>
                ) : null}
              </div>

              <p className="mt-2 border-t border-border/60 pt-2 text-[10px] text-faint">
                {probedAt ? t("home.desk.dataSourceChecked", { time: probedAt }) : null}
                {data.totals.samples > 0
                  ? ` · ${t("home.desk.dataSourceSamples", { count: data.totals.samples })}`
                  : ""}
              </p>
            </>
          ) : (
            <p className="mt-2 text-[10px] leading-relaxed text-faint">
              {t("home.desk.dataSourceUnavailable")}
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}

function toneClass(tone: "ok" | "warning" | "idle"): string {
  if (tone === "warning") return "bg-warning";
  if (tone === "ok") return "bg-up";
  return "bg-faint";
}
