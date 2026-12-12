"use client";

import { Badge, Card, cn } from "@epoch/ui";
import { AlertTriangle, Check, CheckCircle2, Clock3, X, XCircle } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { PaperGateResult } from "@/lib/queries";
import {
  checkLabelKey,
  checkValueText,
  gateModeKey,
  gateQuestionKey,
  gateStatusKey,
  gateTone,
  numberOrDash,
  type PaperGateMode,
  percentOrDash,
  pnlToneClass,
  signedPercent,
} from "./format";

const STATUS_ICONS = {
  passed: CheckCircle2,
  failed: XCircle,
  pending: Clock3,
} as const;

interface MetricItem {
  label: string;
  value: string;
  tone?: string;
}

/**
 * One gate card (GATE 02 or GATE 03).
 *
 * Status gets the badge tone from `gateTone`: `passed` up, `failed` down, and
 * `pending` neutral — "not enough evidence" is explained, never painted as a
 * failure. Checks print the measured value and the threshold on the same scale
 * via `checkValueText`, and `reasons` carries the API's own explanation.
 */
export function GateCard({ mode, gate }: { mode: PaperGateMode; gate: PaperGateResult }) {
  const { t } = useI18n();
  const StatusIcon = STATUS_ICONS[gate.status];
  const metrics = gate.metrics;
  const failed = gate.status === "failed";

  const metricItems: MetricItem[] = [
    { label: t("paper.gate.metrics.days"), value: numberOrDash(metrics.days) },
    {
      label: t("paper.gate.metrics.return"),
      value: signedPercent(metrics.cumulativeReturn),
      tone: metrics.cumulativeReturn == null ? undefined : pnlToneClass(metrics.cumulativeReturn),
    },
    { label: t("paper.gate.metrics.drawdown"), value: percentOrDash(metrics.maxDrawdown) },
    { label: t("paper.gate.metrics.winRate"), value: percentOrDash(metrics.dailyWinRate) },
    { label: t("paper.gate.metrics.turnover"), value: percentOrDash(metrics.averageTurnover) },
    { label: t("paper.gate.metrics.deviation"), value: percentOrDash(metrics.backtestDeviation) },
  ];

  return (
    <Card className={cn("min-w-0", failed && "border-down/40")}>
      <div className="border-b border-border/70 px-4 py-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-medium tracking-tight text-foreground">
              {t(gateModeKey(mode))}
            </h2>
            <p className="mt-0.5 text-[10px] leading-relaxed text-muted">
              {t(gateQuestionKey(mode))}
            </p>
          </div>
          <Badge variant={gateTone(gate.status)} className="shrink-0 gap-1">
            <StatusIcon className="size-3" />
            {t(gateStatusKey(gate.status))}
          </Badge>
        </div>
      </div>

      <div className="space-y-3 p-4">
        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {metricItems.map((item) => (
            <div
              key={item.label}
              className="min-w-0 rounded-md border border-border/50 bg-panel/20 px-2.5 py-1.5"
            >
              <dt className="text-[9px] uppercase tracking-[0.12em] text-faint">{item.label}</dt>
              <dd className={cn("num mt-0.5 truncate text-[12px] text-foreground", item.tone)}>
                {item.value}
              </dd>
            </div>
          ))}
        </dl>

        <div>
          <h3 className="text-[10px] uppercase tracking-[0.14em] text-faint">
            {t("paper.gate.checks.title")}
          </h3>
          <ul className="mt-1.5 space-y-1">
            {gate.checks.map((check) => {
              const labelKey = checkLabelKey(check.label);
              return (
                <li
                  key={check.label}
                  className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-md border border-border/50 bg-panel/20 px-2.5 py-1.5"
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-[11px]">
                    {check.passed ? (
                      <Check className="size-3 shrink-0 text-up" aria-hidden />
                    ) : (
                      <X className="size-3 shrink-0 text-down" aria-hidden />
                    )}
                    <span
                      className={cn(
                        "min-w-0 break-words",
                        check.passed ? "text-muted" : "text-foreground",
                      )}
                    >
                      {labelKey ? t(labelKey) : check.label}
                    </span>
                  </span>
                  <span className="num shrink-0 text-[11px] text-foreground">
                    {checkValueText(check.value, check.unit)}
                    <span className="text-faint">
                      {" "}
                      / {checkValueText(check.threshold, check.unit)}
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="border-t border-border/60 pt-3">
          <h3 className="text-[10px] uppercase tracking-[0.14em] text-faint">
            {t("paper.gate.reasons.title")}
          </h3>
          {gate.reasons.length === 0 ? (
            <p className="mt-1 text-[10px] leading-relaxed text-faint">
              {t("paper.gate.reasons.none")}
            </p>
          ) : (
            <ul className="mt-1.5 space-y-1">
              {gate.reasons.map((reason) => (
                <li
                  key={reason}
                  className={cn(
                    "flex gap-1.5 text-[10px] leading-relaxed",
                    failed ? "text-down" : "text-warning",
                  )}
                >
                  <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />
                  <span className="min-w-0 break-words">{reason}</span>
                </li>
              ))}
            </ul>
          )}
          {gate.status === "pending" ? (
            <p className="mt-2 text-[10px] leading-relaxed text-faint">
              {t("paper.gate.pendingNote")}
            </p>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
