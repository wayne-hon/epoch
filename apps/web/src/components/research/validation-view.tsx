"use client";

import type { ValidationReport } from "@epoch/quant";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  cn,
  Input,
  Label,
  Skeleton,
} from "@epoch/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { FlaskConical, Loader2, Play, ShieldCheck, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { ErrorState } from "@/components/ui/error-state";
import { apiError, client } from "@/lib/api";
import { apiErrorStatus } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";
import { instrumentsQuery } from "@/lib/queries";
import { type AsOfIssue, asOfCutoffDay, parseAsOf, shortHash } from "./as-of";

interface FormState {
  symbol: string;
  folds: number;
  capital: number;
  calibrate: boolean;
  /** Raw date-input value (`YYYY-MM-DD`); empty means "latest stored history". */
  asOf: string;
}

/** Request payload: `asOf` is omitted entirely when the user left it empty. */
interface ValidationInput extends Omit<FormState, "asOf"> {
  asOf?: string;
}

/**
 * As-of provenance echoed by `POST /research/validate` when the run was pinned
 * to a day that has a registered snapshot. It lives on the API service rather
 * than in `@epoch/quant`, so it is declared locally instead of widening the
 * engine's report type.
 */
interface ValidationSnapshotRef {
  asOf: string;
  universeHash: string;
  barCount: number;
}

/**
 * The response body: the engine report plus the optional snapshot echo. Typed
 * through `unknown` because the web app may run against an older API build
 * that predates the `snapshot` field.
 */
interface ValidationPayload {
  report: ValidationReport;
  snapshot?: ValidationSnapshotRef;
}

const FAST = [5, 10, 20, 30];
const SLOW = [20, 30, 50, 60];

export function ValidationView({ initialSymbol }: { initialSymbol?: string }) {
  const { t, formatNumber } = useI18n();
  const instruments = useQuery(instrumentsQuery({ market: "cn", limit: 200 }));
  const [form, setForm] = useState<FormState>({
    symbol: initialSymbol?.toUpperCase() ?? "600519.SH",
    folds: 6,
    capital: 1_000_000,
    calibrate: true,
    asOf: "",
  });
  const [asOfIssue, setAsOfIssue] = useState<AsOfIssue | null>(null);

  const mutation = useMutation({
    mutationFn: async (input: ValidationInput): Promise<ValidationPayload> => {
      const response = await client.api.v1.research.validate.$post({
        json: {
          symbol: input.symbol,
          fastPeriods: FAST,
          slowPeriods: SLOW,
          folds: input.folds,
          capital: input.capital,
          calibrate: input.calibrate,
          ...(input.asOf ? { asOf: input.asOf } : {}),
        },
      });
      if (!response.ok) throw await apiError(response);
      return (await response.json()) as unknown as ValidationPayload;
    },
  });

  /**
   * Validates the optional as-of pin before hitting the API. A malformed or
   * future date never leaves the browser: the API would reject a future day as
   * 422 (no snapshot can exist before that close), so it is better to explain
   * it inline than to spend a rate-limited validation run.
   */
  const runValidation = () => {
    const parsed = parseAsOf(form.asOf);
    if (!parsed.ok) {
      setAsOfIssue(parsed.issue);
      return;
    }
    setAsOfIssue(null);
    mutation.mutate({
      symbol: form.symbol,
      folds: form.folds,
      capital: form.capital,
      calibrate: form.calibrate,
      ...(parsed.value ? { asOf: parsed.value } : {}),
    });
  };

  const report = mutation.data?.report;
  const snapshot = mutation.data?.snapshot;
  const requestedAsOf = mutation.variables?.asOf;
  const errorStatus = apiErrorStatus(mutation.error);
  const retry = () => {
    const last = mutation.variables;
    if (last) mutation.mutate(last);
  };

  return (
    <div className="page-shell py-8 lg:py-10">
      <header className="flex flex-wrap items-end justify-between gap-6">
        <div>
          <div className="eyebrow">{t("validation.eyebrow")}</div>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight text-foreground sm:text-[2.5rem]">
            {t("validation.title")}
          </h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted">
            {t("validation.subtitle")}
          </p>
        </div>
        <Badge variant="accent" className="h-6 gap-1.5 px-2.5">
          <ShieldCheck className="size-3" /> {t("validation.badge")}
        </Badge>
      </header>

      <Card className="mt-7">
        <CardHeader>
          <CardTitle>{t("validation.config.title")}</CardTitle>
          <span className="text-[11px] text-faint">
            {t("validation.config.meta", { fast: FAST.length, slow: SLOW.length })}
          </span>
        </CardHeader>
        <CardContent>
          <form
            className="grid gap-4 sm:grid-cols-2 lg:grid-cols-6"
            onSubmit={(event) => {
              event.preventDefault();
              runValidation();
            }}
          >
            <div className="lg:col-span-2">
              <Label htmlFor="validation-symbol">{t("validation.config.instrument")}</Label>
              <select
                id="validation-symbol"
                value={form.symbol}
                onChange={(event) => setForm({ ...form, symbol: event.target.value })}
                className="h-9 w-full rounded-md border border-border bg-background/60 px-3 text-sm text-foreground outline-none transition-colors focus-visible:border-accent/60 focus-visible:ring-2 focus-visible:ring-accent/20"
              >
                {(instruments.data?.instruments ?? []).map((instrument) => (
                  <option key={instrument.symbol} value={instrument.symbol}>
                    {instrument.symbol} — {instrument.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label htmlFor="validation-folds">{t("validation.config.folds")}</Label>
              <Input
                id="validation-folds"
                type="number"
                min={3}
                max={10}
                value={form.folds}
                onChange={(event) => setForm({ ...form, folds: Number(event.target.value) })}
              />
            </div>
            <div>
              <Label htmlFor="validation-capital">{t("validation.config.capital")}</Label>
              <Input
                id="validation-capital"
                type="number"
                min={10_000}
                step={10_000}
                value={form.capital}
                onChange={(event) => setForm({ ...form, capital: Number(event.target.value) })}
              />
            </div>
            <div className="min-w-0">
              <Label htmlFor="validation-asOf">{t("validation.config.asOf")}</Label>
              <Input
                id="validation-asOf"
                type="date"
                value={form.asOf}
                onChange={(event) => {
                  setForm({ ...form, asOf: event.target.value });
                  if (asOfIssue) setAsOfIssue(null);
                }}
                aria-invalid={asOfIssue ? true : undefined}
                aria-describedby={asOfIssue ? "validation-asOf-error" : "validation-asOf-hint"}
              />
              <p
                id={asOfIssue ? "validation-asOf-error" : "validation-asOf-hint"}
                className={cn(
                  "mt-1 text-[10px] leading-relaxed",
                  asOfIssue ? "text-warning" : "text-faint",
                )}
              >
                {asOfIssue === "format"
                  ? t("validation.config.asOfFormat")
                  : asOfIssue === "future"
                    ? t("validation.config.asOfFuture")
                    : t("validation.config.asOfHint")}
              </p>
            </div>
            <div className="flex items-end">
              <label className="flex h-9 items-center gap-2 text-[11px] text-muted">
                <input
                  type="checkbox"
                  checked={form.calibrate}
                  onChange={(event) => setForm({ ...form, calibrate: event.target.checked })}
                  className="size-3.5 accent-[var(--color-accent)]"
                />
                {t("validation.config.calibrate")}
              </label>
            </div>
            <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-6">
              <Button type="submit" variant="accent" disabled={mutation.isPending}>
                {mutation.isPending ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Play className="size-4" />
                )}
                {mutation.isPending ? t("validation.running") : t("validation.run")}
              </Button>
              {report ? (
                <span className="text-[11px] text-faint">
                  {t("validation.summary", {
                    bars: formatNumber(report.window.bars),
                    trials: formatNumber(report.statistics.trials),
                  })}
                </span>
              ) : null}
            </div>
          </form>
        </CardContent>
      </Card>

      {mutation.isError ? (
        <div className="mt-6 space-y-3">
          <ErrorState title={t("validation.error")} error={mutation.error} onRetry={retry} />
          {/* 422 is the API's answer for "as-of conflicts with the candle source
              or the window does not have enough history"; 429 is the validation
              rate limiter. Both need a hint beyond the raw message. */}
          {errorStatus === 422 ? (
            <p className="mx-auto max-w-lg text-center text-[11px] leading-relaxed text-warning">
              {t("validation.error.asOfHint")}
            </p>
          ) : null}
          {errorStatus === 429 ? (
            <p className="mx-auto max-w-lg text-center text-[11px] leading-relaxed text-warning">
              {t("validation.error.rateLimitedHint")}
            </p>
          ) : null}
        </div>
      ) : null}

      {mutation.isPending ? (
        <div className="mt-6 space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, index) => (
              <Skeleton key={index} className="h-24 rounded-xl" />
            ))}
          </div>
          <Skeleton className="h-64 rounded-xl" />
        </div>
      ) : null}

      {!report && !mutation.isPending && !mutation.isError ? <EmptyState /> : null}

      {report ? (
        <ReportPanel report={report} snapshot={snapshot} requestedAsOf={requestedAsOf} />
      ) : null}
    </div>
  );
}

function EmptyState() {
  const { t } = useI18n();
  const cards = [
    { title: t("validation.empty.purged.title"), body: t("validation.empty.purged.body") },
    { title: t("validation.empty.dsr.title"), body: t("validation.empty.dsr.body") },
    {
      title: t("validation.empty.manufacturing.title"),
      body: t("validation.empty.manufacturing.body"),
    },
  ];
  return (
    <div className="mt-6 grid gap-4 md:grid-cols-3">
      {cards.map((item) => (
        <Card key={item.title} className="p-5">
          <h2 className="text-xs font-medium text-foreground">{item.title}</h2>
          <p className="mt-2 text-xs leading-relaxed text-muted">{item.body}</p>
        </Card>
      ))}
    </div>
  );
}

/**
 * As-of provenance card.
 *
 * Rendered only when the API echoes a snapshot back: the run was pinned to a
 * trading day with a registered point-in-time snapshot, which is what makes the
 * measured PIT in the data-quality card meaningful. The hash is shortened for
 * scanning but the full value stays in `title`.
 */
function SnapshotCard({ snapshot }: { snapshot: ValidationSnapshotRef }) {
  const { t, formatNumber } = useI18n();
  const fields = [
    { label: t("validation.snapshot.asOf"), value: snapshot.asOf, title: snapshot.asOf },
    {
      label: t("validation.snapshot.universeHash"),
      value: shortHash(snapshot.universeHash),
      title: snapshot.universeHash,
    },
    {
      label: t("validation.snapshot.barCount"),
      value: formatNumber(snapshot.barCount),
      title: String(snapshot.barCount),
    },
  ];

  return (
    <Card className="border-accent/30 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-xs font-medium text-foreground">{t("validation.snapshot.title")}</h2>
          <p className="mt-1 text-[10px] leading-relaxed text-faint">
            {t("validation.snapshot.subtitle")}
          </p>
        </div>
        <Badge variant="accent" className="gap-1">
          <ShieldCheck className="size-3" /> {t("validation.snapshot.badge")}
        </Badge>
      </div>
      <dl className="mt-3 grid gap-x-4 gap-y-2 sm:grid-cols-3">
        {fields.map((field) => (
          <div key={field.label} className="min-w-0">
            <dt className="text-[10px] uppercase tracking-[0.14em] text-faint">{field.label}</dt>
            <dd className="num mt-0.5 truncate text-[12px] text-foreground" title={field.title}>
              {field.value}
            </dd>
          </div>
        ))}
      </dl>
      <p className="mt-3 border-t border-border/60 pt-3 text-[10px] leading-relaxed text-faint">
        {t("validation.snapshot.note")}
      </p>
    </Card>
  );
}

/**
 * Warning for "as-of requested but no snapshot echoed".
 *
 * No frozen universe is registered for that day, so PIT can only be measured as
 * "no" and GATE 01's data-PIT check will fail. The page states that instead of
 * hiding it: it is the honest answer, not a transport error.
 */
function MissingSnapshotCard({ asOf }: { asOf: string }) {
  const { t } = useI18n();
  return (
    <Card className="border-warning/40 p-4">
      <div className="flex items-start gap-2">
        <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <div className="min-w-0">
          <h2 className="text-xs font-medium text-foreground">
            {t("validation.snapshot.missing.title")}
          </h2>
          <p className="mt-1 text-[10px] leading-relaxed text-warning">
            {t("validation.snapshot.missing.body", { asOf })}
          </p>
        </div>
      </div>
    </Card>
  );
}

/**
 * Data-source capability card.
 *
 * The report is honest about where its candles came from, so this sits above the
 * KPIs: a statistically beautiful report on non-PIT history is not a go-live
 * basis. Old API responses may omit `dataQuality` entirely (the field is
 * normalised in `@epoch/quant` today), so every field degrades to "unknown"
 * instead of the page throwing.
 */
function DataQualityCard({ quality }: { quality: ValidationReport["dataQuality"] | undefined }) {
  const { t, formatDate, formatNumber } = useI18n();
  const source =
    typeof quality?.source === "string" && quality.source
      ? quality.source
      : t("validation.quality.unknown");
  const pointInTime =
    typeof quality?.pointInTime === "boolean"
      ? quality.pointInTime
        ? t("validation.quality.pitYes")
        : t("validation.quality.pitNo")
      : t("validation.quality.unknown");
  const delay =
    typeof quality?.delayMinutes === "number"
      ? t("validation.quality.delayMinutes", { minutes: formatNumber(quality.delayMinutes) })
      : t("validation.quality.unknown");
  /*
   * An as-of run reports the UTC end-of-day boundary it was pinned to. Printing
   * that instant in the visitor's zone would show the next day (e.g. 07:59 on
   * the 5th in UTC+8 while the snapshot day is the 4th), so the measured cut-off
   * is shown as the UTC day it actually pins.
   */
  const qualityAsOf = typeof quality?.asOf === "string" && quality.asOf ? quality.asOf : null;
  const asOf = qualityAsOf
    ? (asOfCutoffDay(qualityAsOf) ?? formatDate(qualityAsOf))
    : t("validation.quality.unknown");
  const degraded = quality?.degraded === true;
  const warnings = Array.isArray(quality?.warnings) ? quality.warnings : [];
  const known = quality != null;

  const fields = [
    { label: t("validation.quality.source"), value: source },
    { label: t("validation.quality.pointInTime"), value: pointInTime },
    { label: t("validation.quality.delay"), value: delay },
    { label: t("validation.quality.asOf"), value: asOf },
  ];

  return (
    <Card className={cn("p-4", degraded && "border-warning/40")}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-xs font-medium text-foreground">{t("validation.quality.title")}</h2>
          <p className="mt-1 text-[10px] leading-relaxed text-faint">
            {t("validation.quality.subtitle")}
          </p>
        </div>
        {!known ? (
          <Badge variant="outline">{t("validation.quality.unknown")}</Badge>
        ) : degraded ? (
          /* Badge has no warning variant, so the token classes are spelled out
             here rather than overriding `variant` with conflicting utilities. */
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-2 py-0.5 text-[11px] font-medium leading-4 tracking-wide text-warning">
            <TriangleAlert className="size-3" />
            {t("validation.quality.degraded")}
          </span>
        ) : (
          <Badge variant="up">{t("validation.quality.healthy")}</Badge>
        )}
      </div>

      <dl className="mt-3 grid gap-x-4 gap-y-2 sm:grid-cols-2 lg:grid-cols-4">
        {fields.map((field) => (
          <div key={field.label} className="min-w-0">
            <dt className="text-[10px] uppercase tracking-[0.14em] text-faint">{field.label}</dt>
            <dd className="num mt-0.5 truncate text-[12px] text-foreground" title={field.value}>
              {field.value}
            </dd>
          </div>
        ))}
      </dl>

      {!known ? (
        <p className="mt-3 border-t border-border/60 pt-3 text-[10px] leading-relaxed text-warning">
          {t("validation.quality.unknownHint")}
        </p>
      ) : null}

      {warnings.length > 0 ? (
        <ul className="mt-3 space-y-1 border-t border-border/60 pt-3">
          {warnings.map((warning) => (
            <li key={warning} className="flex gap-2 text-[10px] leading-relaxed text-warning">
              <TriangleAlert className="mt-0.5 size-3 shrink-0" />
              <span className="min-w-0 break-words">{warning}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {degraded ? (
        <p className="mt-2 text-[10px] leading-relaxed text-warning">
          {t("validation.quality.degradedHint")}
        </p>
      ) : null}

      <p className="mt-3 border-t border-border/60 pt-3 text-[10px] leading-relaxed text-faint">
        {t("validation.quality.note")}
      </p>
    </Card>
  );
}

function ReportPanel({
  report,
  snapshot,
  requestedAsOf,
}: {
  report: ValidationReport;
  snapshot?: ValidationSnapshotRef;
  requestedAsOf?: string;
}) {
  const { t, formatNumber } = useI18n();
  const selected = report.selected;

  const kpis = [
    {
      label: t("validation.kpi.sharpe"),
      value: formatNumber(selected.sharpe, { maximumFractionDigits: 2 }),
      hint: t("validation.kpi.sharpeHint"),
    },
    {
      label: t("validation.kpi.dsr"),
      value: `${(report.statistics.dsr * 100).toFixed(1)}%`,
      hint: t("validation.kpi.hint.trials", {
        trials: formatNumber(report.statistics.trials),
        legs: formatNumber(report.statistics.legs),
      }),
    },
    {
      label: t("validation.kpi.pbo"),
      value: `${(report.statistics.pbo * 100).toFixed(0)}%`,
      hint: t("validation.kpi.hint.combinations", {
        count: formatNumber(report.statistics.pboCombinations),
      }),
    },
    {
      label: t("validation.kpi.manufactured"),
      value: `${(report.manufacturing.manufacturedShare * 100).toFixed(0)}%`,
      hint: t("validation.kpi.hint.zeroAlpha", {
        sharpe: report.manufacturing.manufacturedSharpe.toFixed(2),
      }),
    },
    {
      label: t("validation.kpi.netReturn"),
      value: `${(selected.totalReturn * 100).toFixed(1)}%`,
      hint: t("validation.kpi.hint.annual", {
        value: `${(selected.annualReturn * 100).toFixed(1)}%`,
      }),
    },
    {
      label: t("validation.kpi.maxDrawdown"),
      value: `${(selected.maxDrawdown * 100).toFixed(1)}%`,
      hint: t("validation.kpi.hint.vol", { value: `${(selected.vol * 100).toFixed(1)}%` }),
    },
  ];

  return (
    <div className="mt-6 space-y-6">
      {snapshot ? (
        <SnapshotCard snapshot={snapshot} />
      ) : requestedAsOf ? (
        <MissingSnapshotCard asOf={requestedAsOf} />
      ) : null}

      <DataQualityCard quality={report.dataQuality} />

      <div className="grid gap-3 md:grid-cols-3">
        {report.gates.map((gate) => (
          <Card key={gate.id} className="p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-foreground">{gate.label}</span>
              <Badge
                variant={
                  gate.status === "passed" ? "up" : gate.status === "failed" ? "down" : "outline"
                }
              >
                {t(`validation.status.${gate.status}`)}
              </Badge>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-muted">{gate.reason}</p>
            {gate.checks.length > 0 ? (
              <ul className="mt-2 space-y-1">
                {gate.checks.map((check) => (
                  <li
                    key={check.label}
                    className="flex items-center justify-between gap-2 text-[10px]"
                  >
                    <span className={cn(check.passed ? "text-muted" : "text-down")}>
                      {check.label}
                    </span>
                    <span className="num text-foreground">
                      {check.unit === "probability"
                        ? `${(check.value * 100).toFixed(0)}%`
                        : check.unit === "percent"
                          ? `${(check.value * 100).toFixed(1)}%`
                          : check.value.toFixed(2)}
                      <span className="text-faint">
                        {" "}
                        /{" "}
                        {check.unit === "ratio"
                          ? check.threshold.toFixed(2)
                          : `${(check.threshold * 100).toFixed(0)}%`}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </Card>
        ))}
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
        {kpis.map((kpi) => (
          <Card key={kpi.label} className="p-4">
            <div className="text-[10px] uppercase tracking-[0.14em] text-faint">{kpi.label}</div>
            <div className="num mt-2 text-xl font-medium tracking-tight text-foreground">
              {kpi.value}
            </div>
            <div className="mt-1 text-[10px] text-faint">{kpi.hint}</div>
          </Card>
        ))}
      </div>

      <Card>
        <CardHeader className="items-center">
          <CardTitle>{t("validation.folds.title")}</CardTitle>
          <span className="text-[11px] text-faint">
            {report.window.from} → {report.window.to}
          </span>
        </CardHeader>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-[0.16em] text-faint">
                <th className="px-5 py-2.5 font-medium">#</th>
                <th className="px-5 py-2.5 font-medium">{t("validation.folds.range")}</th>
                <th className="px-5 py-2.5 font-medium">{t("validation.folds.selected")}</th>
                <th className="px-5 py-2.5 text-right font-medium">
                  {t("validation.table.isSharpe")}
                </th>
                <th className="px-5 py-2.5 text-right font-medium">
                  {t("validation.table.outOfSample")}
                </th>
                <th className="px-5 py-2.5 text-right font-medium">
                  {t("validation.folds.blocked")}
                </th>
              </tr>
            </thead>
            <tbody>
              {report.folds.map((fold) => (
                <tr key={fold.index} className="border-t border-border/60">
                  <td className="num px-5 py-2 text-[12px] text-faint">{fold.index}</td>
                  <td className="num px-5 py-2 text-[12px] text-muted">
                    {fold.from} → {fold.to}
                  </td>
                  <td className="px-5 py-2 text-[12px] text-foreground">{fold.selected ?? "—"}</td>
                  <td className="num px-5 py-2 text-right text-[12px] text-muted">
                    {fold.inSampleSharpe == null ? "—" : fold.inSampleSharpe.toFixed(2)}
                  </td>
                  <td
                    className={cn(
                      "num px-5 py-2 text-right text-[12px]",
                      fold.outOfSampleReturn >= 0 ? "text-up" : "text-down",
                    )}
                  >
                    {(fold.outOfSampleReturn * 100).toFixed(2)}%
                  </td>
                  <td className="num px-5 py-2 text-right text-[12px] text-faint">
                    {fold.blockedBuys + fold.blockedSells}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card>
        <CardHeader className="items-center">
          <CardTitle>{t("validation.variants.title")}</CardTitle>
          <span className="text-[11px] text-faint">
            {t("validation.variants.summary", {
              kEffective: report.kEffective.toFixed(2),
              score: report.score.total.toFixed(2),
            })}
          </span>
        </CardHeader>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-[0.16em] text-faint">
                <th className="px-5 py-2.5 font-medium">{t("validation.variants.id")}</th>
                <th className="px-5 py-2.5 text-right font-medium">
                  {t("validation.table.isSharpe")}
                </th>
                <th className="px-5 py-2.5 text-right font-medium">
                  {t("validation.variants.meanFold")}
                </th>
                <th className="px-5 py-2.5 text-right font-medium">
                  {t("validation.variants.selected")}
                </th>
                <th className="px-5 py-2.5 text-right font-medium">
                  {t("validation.variants.blocked")}
                </th>
              </tr>
            </thead>
            <tbody>
              {report.variants.map((variant) => (
                <tr key={variant.id} className="border-t border-border/60">
                  <td className="px-5 py-2 text-[12px] text-foreground">{variant.id}</td>
                  <td className="num px-5 py-2 text-right text-[12px] text-muted">
                    {variant.inSampleSharpe.toFixed(2)}
                  </td>
                  <td
                    className={cn(
                      "num px-5 py-2 text-right text-[12px]",
                      variant.meanFoldReturn >= 0 ? "text-up" : "text-down",
                    )}
                  >
                    {(variant.meanFoldReturn * 100).toFixed(2)}%
                  </td>
                  <td className="num px-5 py-2 text-right text-[12px] text-muted">
                    {variant.timesSelected}
                  </td>
                  <td className="num px-5 py-2 text-right text-[12px] text-faint">
                    {variant.blockedBuys + variant.blockedSells}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card className="p-5">
        <h2 className="text-xs font-medium text-foreground">{t("validation.notes.title")}</h2>
        <ul className="mt-2 space-y-1.5">
          {report.notes.map((note) => (
            <li key={note} className="flex gap-2 text-[11px] leading-relaxed text-muted">
              <FlaskConical className="mt-0.5 size-3 shrink-0 text-faint" />
              {note}
            </li>
          ))}
        </ul>
        <p className="mt-3 border-t border-border/60 pt-3 text-[10px] text-faint">
          {t("validation.disclaimer")}
        </p>
      </Card>
    </div>
  );
}
