"use client";

import type {
  TeamFinding,
  TeamHypothesisSpec,
  TeamReplication,
  TeamRunResult,
  TeamStrategySpec,
} from "@epoch/core";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, cn, Skeleton } from "@epoch/ui";
import { RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { ErrorState } from "@/components/ui/error-state";
import { apiErrorStatus } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";
import { CategoryBadge, SeverityBadge, StatusBadge, VerdictBadge } from "./badges";
import { decimalOrDash, gateKey, percentOrDash, stageKey, type TeamRunDetail } from "./format";
import { GateForm } from "./gate-form";

const SHORT_DATE = { dateStyle: "short", timeStyle: "short" } as const;

/**
 * The right-hand audit panel: states first, then one card per artifact.
 *
 * The API detail payload carries the complete `TeamRunResult`, so nothing here
 * is derived from client state — an approval reloads the same document the API
 * persisted, which is what makes the desk auditable.
 */
export function RunDetailPanel({
  runId,
  run,
  isLoading,
  error,
  onRetry,
  onChanged,
}: {
  runId: string | null;
  run: TeamRunDetail | undefined;
  isLoading: boolean;
  error: unknown;
  onRetry: () => void;
  onChanged: (runId: string) => void;
}) {
  const { t, formatDate } = useI18n();

  if (!runId) return <EmptyDetail />;
  if (isLoading) return <RunDetailSkeleton />;

  if (error || !run) {
    const status = apiErrorStatus(error);
    const message =
      status === 401
        ? t("team.detail.unauthorized")
        : status === 404
          ? t("team.detail.notFound")
          : undefined;
    return (
      <ErrorState
        title={t("team.detail.error")}
        message={message}
        error={message === undefined ? (error ?? undefined) : undefined}
        onRetry={onRetry}
      />
    );
  }

  const result = run.result;

  return (
    <div className="min-w-0 space-y-3">
      <Card className="min-w-0">
        <CardHeader className="flex-wrap items-start gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusBadge status={run.status} />
              <VerdictBadge verdict={run.verdict} />
              <Badge variant="outline">{t(stageKey(run.stage))}</Badge>
            </div>
            <div className="num mt-2 break-all text-[10px] text-faint">{run.runId}</div>
          </div>
          <div className="flex shrink-0 items-center gap-2 text-[10px] text-faint">
            <span className="num">{formatDate(run.createdAt, SHORT_DATE)}</span>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onRetry}
              aria-label={t("team.detail.refresh")}
              title={t("team.detail.refresh")}
            >
              <RefreshCw className="size-3.5" />
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-[0.14em] text-faint">
              {t("team.detail.question")}
            </div>
            <h2 className="mt-1 break-words text-sm font-medium leading-relaxed text-foreground">
              {run.question}
            </h2>
          </div>
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-[0.14em] text-faint">
              {t("team.detail.reason")}
            </div>
            <p className="mt-1 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-muted">
              {result.reason}
            </p>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-faint">
            {run.hypothesisId ? (
              <span className="num min-w-0 break-all">
                {t("team.detail.hypothesisId")}: {run.hypothesisId}
              </span>
            ) : null}
            <span>{t("team.detail.roleCalls", { count: result.roleCalls })}</span>
          </div>
        </CardContent>
      </Card>

      <HypothesisSection hypothesis={result.hypothesis} />
      <StrategySection strategy={result.strategy} />
      <FindingsSection findings={result.findings} />
      <ReplicationSection replication={result.replication} />
      <GatesSection gates={result.gates} />
      <GateForm runId={run.runId} onDecided={onChanged} />
    </div>
  );
}

function Section({
  title,
  meta,
  children,
}: {
  title: string;
  meta?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card className="min-w-0">
      <CardHeader className="flex-wrap items-center gap-2">
        <CardTitle>{title}</CardTitle>
        {meta ? (
          <span className="max-w-full break-words text-[10px] leading-relaxed text-faint">
            {meta}
          </span>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-2.5">{children}</CardContent>
    </Card>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[10px] uppercase tracking-[0.14em] text-faint">{label}</div>
      <div className="mt-1 break-words text-[12px] leading-relaxed text-foreground">{children}</div>
    </div>
  );
}

function BulletList({ items }: { items: readonly string[] }) {
  return (
    <ul className="space-y-1">
      {items.map((item, index) => (
        <li
          key={`${index}-${item}`}
          className="flex gap-1.5 break-words text-[12px] leading-relaxed"
        >
          <span className="mt-[0.4rem] size-1 shrink-0 rounded-full bg-faint" aria-hidden />
          <span className="min-w-0">{item}</span>
        </li>
      ))}
    </ul>
  );
}

function HypothesisSection({ hypothesis }: { hypothesis: TeamHypothesisSpec | null }) {
  const { t } = useI18n();
  if (!hypothesis) {
    return (
      <Section title={t("team.hypothesis.title")}>
        <p className="text-[11px] leading-relaxed text-muted">{t("team.hypothesis.empty")}</p>
      </Section>
    );
  }

  return (
    <Section title={t("team.hypothesis.title")}>
      <Field label={t("team.hypothesis.claim")}>{hypothesis.economicClaim}</Field>
      <div className="grid gap-2.5 sm:grid-cols-2">
        <Field label={t("team.hypothesis.dependent")}>{hypothesis.dependentVariable}</Field>
        <Field label={t("team.hypothesis.sample")}>
          {t("team.hypothesis.sampleValue", {
            universe: hypothesis.sample.universe,
            start: hypothesis.sample.start,
            end: hypothesis.sample.end,
            frequency: hypothesis.sample.frequency,
          })}
        </Field>
      </div>
      <Field label={t("team.hypothesis.predictors")}>
        <span className="flex flex-wrap gap-1">
          {hypothesis.predictors.map((predictor) => (
            <Badge key={predictor} variant="outline">
              {predictor}
            </Badge>
          ))}
        </span>
      </Field>
      <Field label={t("team.hypothesis.null")}>{hypothesis.nullHypothesis}</Field>
      {hypothesis.falsificationTest ? (
        <Field label={t("team.hypothesis.falsification")}>{hypothesis.falsificationTest}</Field>
      ) : null}
    </Section>
  );
}

function StrategySection({ strategy }: { strategy: TeamStrategySpec | null }) {
  const { t } = useI18n();
  if (!strategy) {
    return (
      <Section title={t("team.strategy.title")}>
        <p className="text-[11px] leading-relaxed text-muted">{t("team.strategy.empty")}</p>
      </Section>
    );
  }

  const parameters = Object.entries(strategy.parameters);

  return (
    <Section title={t("team.strategy.title")} meta={strategy.name}>
      <Field label={t("team.strategy.thesis")}>{strategy.thesis}</Field>
      <div className="grid gap-2.5 sm:grid-cols-2">
        <Field label={t("team.strategy.entry")}>
          <BulletList items={strategy.entryRules} />
        </Field>
        <Field label={t("team.strategy.exit")}>
          <BulletList items={strategy.exitRules} />
        </Field>
      </div>
      {parameters.length > 0 ? (
        <Field label={t("team.strategy.parameters")}>
          <span className="flex flex-wrap gap-1">
            {parameters.map(([name, value]) => (
              <Badge key={name} variant="neutral">
                <span className="num">
                  {name}={String(value)}
                </span>
              </Badge>
            ))}
          </span>
        </Field>
      ) : null}
      {strategy.riskControls.length > 0 ? (
        <Field label={t("team.strategy.risk")}>
          <BulletList items={strategy.riskControls} />
        </Field>
      ) : null}
    </Section>
  );
}

function FindingsSection({ findings }: { findings: readonly TeamFinding[] }) {
  const { t } = useI18n();
  return (
    <Section
      title={t("team.findings.title")}
      meta={t("team.findings.count", { count: findings.length })}
    >
      {findings.length === 0 ? (
        <p className="text-[11px] leading-relaxed text-muted">{t("team.findings.empty")}</p>
      ) : (
        <ul className="space-y-2">
          {findings.map((finding, index) => (
            <li
              key={`${finding.category}-${index}`}
              className="min-w-0 rounded-lg border border-border/60 px-2.5 py-2"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <CategoryBadge category={finding.category} />
                <SeverityBadge severity={finding.severity} />
              </div>
              <p className="mt-1.5 break-words text-[12px] leading-relaxed text-foreground">
                {finding.statement}
              </p>
              <div className="mt-1.5 text-[10px] uppercase tracking-[0.14em] text-faint">
                {t("team.findings.evidence")}
              </div>
              <p className="mt-0.5 break-words text-[11px] leading-relaxed text-muted">
                {finding.evidence}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function ReplicationSection({ replication }: { replication: TeamReplication | null }) {
  const { t } = useI18n();
  if (!replication) {
    return (
      <Section title={t("team.replication.title")}>
        <p className="text-[11px] leading-relaxed text-muted">{t("team.replication.empty")}</p>
      </Section>
    );
  }

  const roundTrip = replication.roundTripResult;
  const metrics = [
    { label: t("team.replication.bars"), value: decimalOrDash(roundTrip.bars, 0) },
    { label: t("team.replication.trades"), value: decimalOrDash(roundTrip.trades, 0) },
    { label: t("team.replication.sharpe"), value: decimalOrDash(roundTrip.sharpe, 2) },
    { label: t("team.replication.totalReturn"), value: percentOrDash(roundTrip.totalReturn, 2) },
  ];

  return (
    <Section title={t("team.replication.title")}>
      <div className="grid gap-2 sm:grid-cols-3">
        <BooleanRow label={t("team.replication.reproduced")} value={replication.reproduced} />
        <BooleanRow
          label={t("team.replication.consistent")}
          value={replication.consistentWithImplementer}
        />
        <BooleanRow label={t("team.replication.evidence")} value={replication.evidenceSufficient} />
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {metrics.map((metric) => (
          <div
            key={metric.label}
            className="min-w-0 rounded-lg border border-border/60 px-2.5 py-2"
          >
            <div className="truncate text-[10px] text-faint">{metric.label}</div>
            <div className="num mt-0.5 text-sm text-foreground">{metric.value}</div>
          </div>
        ))}
      </div>

      {roundTrip.notes ? (
        <Field label={t("team.replication.notes")}>{roundTrip.notes}</Field>
      ) : null}

      {replication.refutations.length > 0 ? (
        <Field label={t("team.replication.refutations")}>
          <ul className="space-y-1.5">
            {replication.refutations.map((refutation) => (
              <li key={`${refutation.category}-${refutation.reason}`} className="min-w-0">
                <CategoryBadge category={refutation.category} />
                <p className="mt-1 break-words text-[11px] leading-relaxed text-muted">
                  {refutation.reason}
                </p>
              </li>
            ))}
          </ul>
        </Field>
      ) : null}
    </Section>
  );
}

function BooleanRow({ label, value }: { label: string; value: boolean }) {
  const { t } = useI18n();
  return (
    <div className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border/60 px-2.5 py-1.5">
      <span className="min-w-0 truncate text-[10px] text-muted">{label}</span>
      <Badge variant={value ? "up" : "down"}>
        {value ? t("team.replication.yes") : t("team.replication.no")}
      </Badge>
    </div>
  );
}

function GatesSection({ gates }: { gates: TeamRunResult["gates"] }) {
  const { t } = useI18n();
  return (
    <Section title={t("team.gates.title")}>
      {gates.length === 0 ? (
        <p className="text-[11px] leading-relaxed text-muted">{t("team.gates.empty")}</p>
      ) : (
        <ol className="relative space-y-3 border-l border-border/70 pl-4">
          {gates.map((gate, index) => (
            <li
              key={`${gate.gate}-${gate.approved ? "approved" : "rejected"}-${index}`}
              className="relative min-w-0"
            >
              <span
                className={cn(
                  "absolute -left-[1.32rem] top-1.5 size-2 rounded-full",
                  gate.approved ? "bg-up" : "bg-down",
                )}
                aria-hidden
              />
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="num text-[10px] text-faint">
                  {String(index + 1).padStart(2, "0")}
                </span>
                <span className="min-w-0 break-words text-[11px] font-medium text-foreground">
                  {t(gateKey(gate.gate))}
                </span>
                <Badge variant={gate.approved ? "up" : "down"}>
                  {gate.approved ? t("team.gates.approved") : t("team.gates.rejected")}
                </Badge>
              </div>
              <p className="mt-1 break-words text-[11px] leading-relaxed text-muted">
                {gate.reason.trim() ? gate.reason : t("team.gates.reasonFallback")}
              </p>
            </li>
          ))}
        </ol>
      )}
    </Section>
  );
}

function EmptyDetail() {
  const { t } = useI18n();
  return (
    <Card className="min-w-0">
      <CardContent className="flex flex-col items-center justify-center px-5 py-12 text-center">
        <div className="grid size-10 place-items-center rounded-xl border border-border/70 bg-panel/40 text-faint">
          <RefreshCw className="size-4" aria-hidden />
        </div>
        <h2 className="mt-3 text-sm font-medium text-foreground">{t("team.detail.empty")}</h2>
        <p className="mt-1.5 max-w-sm text-[11px] leading-relaxed text-muted">
          {t("team.detail.emptyBody")}
        </p>
      </CardContent>
    </Card>
  );
}

function RunDetailSkeleton() {
  return (
    <div className="space-y-3" aria-hidden>
      <Card className="min-w-0 p-4">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="mt-3 h-6 w-3/4" />
        <Skeleton className="mt-3 h-14 w-full" />
        <Skeleton className="mt-2 h-3 w-2/3" />
      </Card>
      <Card className="min-w-0 p-4">
        <Skeleton className="h-3 w-24" />
        <Skeleton className="mt-3 h-16 w-full" />
        <Skeleton className="mt-2 h-10 w-full" />
      </Card>
      <Card className="min-w-0 p-4">
        <Skeleton className="h-3 w-20" />
        <Skeleton className="mt-3 h-24 w-full" />
      </Card>
    </div>
  );
}
