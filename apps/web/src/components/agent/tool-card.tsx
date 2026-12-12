"use client";

import type { JsonValue, ToolCallContent, ToolResultMessage } from "@epoch/agent";
import { Badge, cn } from "@epoch/ui";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CandlestickChart,
  Check,
  ChevronRight,
  FlaskConical,
  Globe2,
  Loader2,
  Search,
  Star,
} from "lucide-react";
import type { LiveToolRun } from "@/lib/agent";
import { type TranslationKey, useI18n } from "@/lib/i18n";

const TOOL_META: Record<
  string,
  { labelKey: TranslationKey; icon: typeof Globe2; tone: "accent" | "default" }
> = {
  get_market_overview: {
    labelKey: "agent.tool.get_market_overview",
    icon: Globe2,
    tone: "accent",
  },
  search_instruments: { labelKey: "agent.tool.search_instruments", icon: Search, tone: "default" },
  get_instrument: { labelKey: "agent.tool.get_instrument", icon: BarChart3, tone: "accent" },
  get_candles: { labelKey: "agent.tool.get_candles", icon: CandlestickChart, tone: "default" },
  get_indicators: { labelKey: "agent.tool.get_indicators", icon: Activity, tone: "default" },
  run_backtest: { labelKey: "agent.tool.run_backtest", icon: FlaskConical, tone: "accent" },
  get_watchlist: { labelKey: "agent.tool.get_watchlist", icon: Star, tone: "default" },
};

export function ToolCard({
  call,
  result,
  live,
}: {
  call: ToolCallContent;
  result?: ToolResultMessage;
  live?: LiveToolRun;
}) {
  const { t } = useI18n();
  const meta = TOOL_META[call.name] ?? {
    labelKey: null,
    icon: ChevronRight,
    tone: "default" as const,
  };
  const label = meta.labelKey ? t(meta.labelKey) : call.name;
  const Icon = meta.icon;
  const status = live?.status ?? (result ? (result.isError ? "error" : "done") : "running");
  const content = live?.content ?? result?.content;
  const details = live?.details ?? result?.details;
  const durationMs = live?.durationMs ?? result?.durationMs;
  const argsText = compactJson(call.arguments);
  const chips = summaryChips(details, t);

  return (
    <div
      className={cn(
        "mt-3 overflow-hidden rounded-lg border bg-background/40",
        status === "error" ? "border-down/30" : "border-border/70",
      )}
    >
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <span
          className={cn(
            "grid size-6 place-items-center rounded border",
            meta.tone === "accent"
              ? "border-accent/25 bg-accent/10 text-accent"
              : "border-border/80 bg-panel/60 text-muted",
          )}
        >
          <Icon className="size-3" />
        </span>
        <span className="text-[11px] font-medium text-foreground">{label}</span>
        <code className="rounded bg-panel/60 px-1 py-0.5 font-mono text-[9px] text-faint">
          {call.name}
        </code>
        {argsText ? (
          <code className="max-w-[280px] truncate rounded bg-panel/40 px-1.5 py-0.5 font-mono text-[9px] text-muted">
            {argsText}
          </code>
        ) : null}
        <span className="ml-auto flex items-center gap-2">
          {durationMs != null ? (
            <span className="font-mono text-[9px] text-faint">{durationMs}ms</span>
          ) : null}
          <StatusBadge status={status} />
        </span>
      </div>

      {chips.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 border-t border-border/60 px-3 py-2">
          {chips.map((chip) => (
            <span
              key={chip.label}
              className="rounded border border-border/70 bg-panel/40 px-1.5 py-0.5 text-[10px] text-muted"
            >
              {chip.label} <span className="font-mono text-foreground">{chip.value}</span>
            </span>
          ))}
        </div>
      ) : null}

      {content ? (
        <details className="group border-t border-border/60">
          <summary className="flex cursor-pointer list-none items-center gap-1 px-3 py-1.5 text-[10px] text-faint transition-colors hover:text-muted">
            <ChevronRight className="size-3 transition-transform group-open:rotate-90" />
            {status === "error" ? t("agent.tool.error") : t("agent.tool.result")}
          </summary>
          <pre className="max-h-64 overflow-auto border-t border-border/50 bg-background/50 px-3 py-2 font-mono text-[10px] leading-relaxed text-muted">
            {details ? JSON.stringify(details, null, 2) : content}
          </pre>
        </details>
      ) : null}
    </div>
  );
}

function StatusBadge({ status }: { status: "running" | "done" | "error" }) {
  const { t } = useI18n();
  if (status === "running") {
    return (
      <Badge variant="neutral" className="gap-1 border-border/70">
        <Loader2 className="size-2.5 animate-spin" /> {t("agent.tool.running")}
      </Badge>
    );
  }
  if (status === "error") {
    return (
      <Badge variant="down" className="gap-1">
        <AlertTriangle className="size-2.5" /> {t("agent.tool.error")}
      </Badge>
    );
  }
  return (
    <Badge variant="up" className="gap-1">
      <Check className="size-2.5" /> {t("agent.tool.done")}
    </Badge>
  );
}

function compactJson(value: JsonValue): string {
  if (value == null) return "";
  if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) {
    return "";
  }
  const text = JSON.stringify(value);
  return text.length > 64 ? `${text.slice(0, 64)}…` : text;
}

function summaryChips(
  details: JsonValue | undefined,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string,
): Array<{ label: string; value: string }> {
  if (details == null || typeof details !== "object" || Array.isArray(details)) return [];
  const record = details as Record<string, JsonValue>;
  const chips: Array<{ label: string; value: string }> = [];

  if (typeof record.price === "number") {
    chips.push({
      label: t("agent.chip.last"),
      value: record.price.toLocaleString(undefined, { maximumFractionDigits: 2 }),
    });
  }
  if (typeof record.changePercent === "number") {
    chips.push({
      label: t("agent.chip.change"),
      value: `${record.changePercent >= 0 ? "+" : ""}${(record.changePercent * 100).toFixed(2)}%`,
    });
  }
  if (typeof record.trend === "string") {
    chips.push({ label: t("agent.chip.trend"), value: record.trend });
  }
  if (typeof record.rsi14 === "number") {
    chips.push({ label: "RSI", value: record.rsi14.toFixed(1) });
  }
  const metrics = record.metrics;
  if (metrics != null && typeof metrics === "object" && !Array.isArray(metrics)) {
    const values = metrics as Record<string, JsonValue>;
    if (typeof values.totalReturn === "number") {
      chips.push({
        label: t("agent.chip.return"),
        value: `${values.totalReturn >= 0 ? "+" : ""}${(values.totalReturn * 100).toFixed(1)}%`,
      });
    }
    if (typeof values.maxDrawdown === "number") {
      chips.push({
        label: t("agent.chip.maxDrawdown"),
        value: `${(values.maxDrawdown * 100).toFixed(1)}%`,
      });
    }
    if (typeof values.tradeCount === "number") {
      chips.push({ label: t("agent.chip.fills"), value: String(values.tradeCount) });
    }
  }
  return chips.slice(0, 5);
}
