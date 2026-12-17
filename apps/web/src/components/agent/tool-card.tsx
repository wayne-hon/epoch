"use client";

import type { JsonValue, ToolCallContent, ToolResultMessage } from "@epoch/agent";
import { claimSchema } from "@epoch/agent/knowledge";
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
import { SaveNote } from "../knowledge/save-note";
import { CollaborationView } from "./collaboration";
import { ReportView } from "./report-view";

const TOOL_META: Record<
  string,
  { labelKey: TranslationKey; icon: typeof Globe2; tone: "accent" | "default" }
> = {
  discover_market: { labelKey: "agent.discovery.title", icon: Activity, tone: "accent" },
  compare_attention_cohort: { labelKey: "agent.tool.attention", icon: BarChart3, tone: "accent" },
  inspect_active_flow: { labelKey: "agent.tool.pressure", icon: Activity, tone: "accent" },
  short_term_ledger: { labelKey: "agent.tool.ledger", icon: BarChart3, tone: "default" },
  review_limit_ladder: { labelKey: "agent.tool.ladder", icon: BarChart3, tone: "accent" },
  review_participation: { labelKey: "agent.tool.participation", icon: Activity, tone: "accent" },
  replay_opening_pressure: { labelKey: "agent.tool.openingReplay", icon: Activity, tone: "accent" },
  backtest_relay: { labelKey: "agent.tool.relay", icon: FlaskConical, tone: "accent" },
  review_market_regime: { labelKey: "agent.tool.regime", icon: BarChart3, tone: "accent" },
  compare_intraday_event: { labelKey: "agent.tool.intraday", icon: Activity, tone: "accent" },
  scan_opening_auction: { labelKey: "agent.tool.auction", icon: BarChart3, tone: "accent" },
  find_theme_leaders: { labelKey: "agent.tool.leaders", icon: Search, tone: "default" },
  team_collaborate: { labelKey: "agent.collaborate", icon: Activity, tone: "accent" },
  team_review: { labelKey: "agent.teamAction", icon: Activity, tone: "default" },
  screen_market: { labelKey: "agent.tool.screen", icon: Search, tone: "accent" },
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
  onResearch,
  onAnswer,
  call,
  result,
  live,
}: {
  call: ToolCallContent;
  onResearch?: (query: string) => void;
  onAnswer?: (answer: string) => void;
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

      <ResearchResult details={details} onAnswer={onAnswer} />
      {call.name === "team_collaborate" && <CollaborationView details={details} />}
      <ReportView details={details} onResearch={onResearch} />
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

function ResearchResult({
  details,
  onAnswer,
}: {
  details?: JsonValue;
  onAnswer?: (answer: string) => void;
}) {
  const { t } = useI18n();
  if (
    !details ||
    typeof details !== "object" ||
    Array.isArray(details) ||
    typeof details.title !== "string"
  )
    return null;
  const { kind, title, choices, lines, status, stage, roleCalls, verdict } = details;
  const style = "space-y-2 border-t border-border/60 px-3 py-2 text-xs leading-relaxed break-words";
  if (kind === "finding") {
    const claim = claimSchema.safeParse(details);
    if (!claim.success) return null;
    return (
      <div className={style}>
        <strong>{title}</strong>
        <p>{claim.data.body}</p>
        <p className="text-muted">
          {claim.data.evidence} · {claim.data.scope}
        </p>
        <SaveNote claim={claim.data} />
      </div>
    );
  }
  if (kind === "knowledge" && Array.isArray(details.hits))
    return (
      <div className={style}>
        <strong>
          {t("nav.knowledge")} · {title}
        </strong>
        {!details.hits.length ? <p className="text-muted">{t("kb.empty")}</p> : null}
        {details.hits.map((hit) => {
          if (
            !hit ||
            typeof hit !== "object" ||
            Array.isArray(hit) ||
            typeof hit.url !== "string" ||
            !hit.url.startsWith("/knowledge?") ||
            typeof hit.title !== "string" ||
            typeof hit.excerpt !== "string"
          )
            return null;
          return (
            <a
              key={hit.url}
              href={hit.url}
              target="_blank"
              rel="noreferrer"
              className="block rounded-md border border-border p-2 hover:border-accent/50"
            >
              <span className="text-accent">{hit.title} ↗</span>{" "}
              <code className="text-faint">
                {typeof hit.version === "string" ? hit.version : null}
              </code>
              <p className="line-clamp-2 text-muted">{hit.excerpt}</p>
              {typeof hit.evidence === "string" && hit.evidence ? (
                <p className="text-faint">
                  {t("kb.evidence")} · {hit.evidence}
                </p>
              ) : null}
              {typeof hit.scope === "string" && hit.scope ? (
                <p className="text-faint">
                  {t("kb.scope")} · {hit.scope}
                </p>
              ) : null}
            </a>
          );
        })}
      </div>
    );
  if (kind === "question" && Array.isArray(choices))
    return (
      <div className={style}>
        <p className="font-medium">{title}</p>
        <div className="flex flex-wrap gap-2">
          {choices.map((choice) =>
            typeof choice === "string" ? (
              <button
                type="button"
                key={choice}
                disabled={!onAnswer}
                onClick={() => onAnswer?.(choice)}
                className="max-w-full rounded border border-accent/30 px-2 py-1 text-left text-accent enabled:hover:bg-accent/10 disabled:border-border disabled:text-muted"
              >
                {choice}
              </button>
            ) : null,
          )}
        </div>
      </div>
    );
  if (!Array.isArray(lines)) return null;
  const list = lines.map((line) =>
    typeof line === "string" ? (
      <p key={line} className="text-muted">
        {line}
      </p>
    ) : null,
  );
  if (kind === "memory" && (title === "save" || title === "forget" || title === "list"))
    return (
      <div className={style}>
        <strong>{t(`agent.memory.${title}`)}</strong>
        {lines.length ? list : t("agent.memory.empty")}
      </div>
    );
  if (kind === "review" && (status === "completed" || status === "failed" || status === "halted"))
    return (
      <div className={style}>
        <div className="flex flex-wrap justify-between gap-1">
          <strong>{t("agent.review", { count: Number(roleCalls) })}</strong>
          <span className="text-muted">{t(`agent.review.${status}`)}</span>
        </div>
        <div className="font-mono text-[11px] text-accent">
          {String(stage)} · {String(verdict)}
        </div>
        <p>{title}</p>
        {list}
      </div>
    );
  return null;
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
  const participation = record.summary;
  if (
    participation &&
    typeof participation === "object" &&
    !Array.isArray(participation) &&
    typeof participation.underwaterFirst === "number" &&
    typeof participation.observed === "number" &&
    participation.observed > 0
  ) {
    chips.push(
      {
        label: t("agent.chip.aboveOpen"),
        value: `${participation.aboveOpen}/${participation.observed}`,
      },
      {
        label: t("agent.chip.secondUp"),
        value: `${participation.secondUp}/${participation.observed}`,
      },
      {
        label: t("agent.chip.reclaimed"),
        value: participation.underwaterFirst
          ? `${participation.reclaimedOpen}/${participation.underwaterFirst}`
          : "·",
      },
      { label: t("agent.chip.newlyUnderwater"), value: String(participation.newlyUnderwater) },
    );
  }
  const failure =
    record.feedFailure ?? (Array.isArray(record.failures) ? record.failures[0] : null);
  if (failure && typeof failure === "object" && !Array.isArray(failure))
    chips.push({
      label: t("agent.chip.feedIssue"),
      value:
        failure.reason === "licence_rejected"
          ? t("agent.chip.licenceRejected")
          : failure.reason === "entitlement_denied"
            ? t("agent.chip.permissionDenied")
            : failure.reason === "data_missing"
              ? t("agent.chip.missingFeed")
              : failure.code === "rate_limited"
                ? t("agent.chip.limitedFeed")
                : typeof failure.httpStatus === "number"
                  ? `HTTP ${failure.httpStatus}`
                  : String(failure.code),
    });
  else if (record.status === "unavailable" && record.covered === 0)
    chips.push({ label: t("agent.tool.auction"), value: t("agent.chip.noAuction") });
  const landscape = record.landscape;
  if (landscape && typeof landscape === "object" && !Array.isArray(landscape)) {
    for (const [field, key] of [
      ["market", "agent.chip.allGap"],
      ["priorTop", "agent.chip.topGap"],
      ["priorBottom", "agent.chip.bottomGap"],
    ] as const) {
      const sample = landscape[field];
      if (
        sample &&
        typeof sample === "object" &&
        !Array.isArray(sample) &&
        typeof sample.medianGap === "number"
      )
        chips.push({
          label: t(key),
          value: `${(sample.medianGap * 100).toFixed(2)}% · ${sample.observed}/${sample.members}`,
        });
    }
  }

  if (
    typeof record.covered === "number" &&
    typeof record.universe === "number" &&
    record.universe > 0
  )
    chips.push({
      label: t("agent.chip.auctionCoverage"),
      value: `${record.covered}/${record.universe}`,
    });
  if (typeof record.rankable === "number")
    chips.push({ label: t("agent.chip.rankable"), value: String(record.rankable) });
  const cohort = record.priorCohort;
  if (cohort && typeof cohort === "object" && !Array.isArray(cohort)) {
    chips.push({
      label: t("agent.chip.comparable"),
      value: `${cohort.comparable}/${cohort.priorSeals}`,
    });
    if (typeof cohort.comparable === "number" && cohort.comparable > 0) {
      chips.push({
        label: t("agent.chip.declines"),
        value: `${cohort.negativeCloses}/${cohort.comparable}`,
      });
      for (const [field, key] of [
        ["openGapMedian", "agent.chip.gapMedian"],
        ["closeReturnMedian", "agent.chip.closeMedian"],
        ["openToCloseMedian", "agent.chip.intradayMedian"],
      ] as const) {
        const value = cohort[field];
        if (typeof value === "number")
          chips.push({ label: t(key), value: `${(value * 100).toFixed(2)}%` });
      }
    }
  }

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
