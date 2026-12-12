"use client";

import type { BacktestResult } from "@epoch/core";
import { formatCompact, formatPercent, formatPrice, formatSigned } from "@epoch/core";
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
import { FlaskConical, Loader2, Play, RotateCcw } from "lucide-react";
import dynamic from "next/dynamic";
import { useState } from "react";
import { ErrorState } from "@/components/ui/error-state";
import { apiError, client } from "@/lib/api";
import { formatRatio } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { instrumentsQuery } from "@/lib/queries";

const EquityChart = dynamic(
  () => import("@/components/charts/equity-chart").then((module) => module.EquityChart),
  { ssr: false, loading: () => <Skeleton className="h-[280px] w-full rounded-lg" /> },
);

interface FormState {
  symbol: string;
  fast: number;
  slow: number;
  capital: number;
  feeBps: number;
}

export function BacktestView({ initialSymbol }: { initialSymbol?: string }) {
  const { t } = useI18n();
  const instruments = useQuery(instrumentsQuery({ market: "cn", limit: 200 }));
  const [form, setForm] = useState<FormState>({
    symbol: initialSymbol?.toUpperCase() ?? "600519.SH",
    fast: 20,
    slow: 50,
    capital: 1_000_000,
    feeBps: 5,
  });

  const mutation = useMutation({
    mutationFn: async (input: FormState): Promise<BacktestResult> => {
      const response = await client.api.v1.backtests.$post({
        json: {
          symbol: input.symbol,
          interval: "1d",
          strategy: { type: "sma_cross", fast: input.fast, slow: input.slow },
          initialCapital: input.capital,
          feeBps: input.feeBps,
          slippageBps: 2,
        },
      });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
  });

  const valid = form.fast >= 2 && form.slow > form.fast;
  const result = mutation.data;

  return (
    <div className="page-shell py-8 lg:py-10">
      <header className="flex flex-wrap items-end justify-between gap-6">
        <div>
          <div className="eyebrow">{t("research.eyebrow")}</div>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight text-foreground sm:text-[2.5rem]">
            {t("research.title")}
          </h1>
          <p className="mt-2 max-w-xl text-sm leading-relaxed text-muted">
            {t("research.subtitle")}
          </p>
        </div>
        <Badge variant="accent" className="h-6 gap-1.5 px-2.5">
          <FlaskConical className="size-3" /> {t("research.badge")}
        </Badge>
      </header>

      <Card className="mt-7">
        <CardHeader>
          <CardTitle>{t("research.config.title")}</CardTitle>
          <span className="text-[11px] text-faint">{t("research.config.meta")}</span>
        </CardHeader>
        <CardContent>
          <form
            className="grid gap-4 sm:grid-cols-2 lg:grid-cols-6"
            onSubmit={(event) => {
              event.preventDefault();
              if (valid) mutation.mutate(form);
            }}
          >
            <div className="lg:col-span-2">
              <Label htmlFor="symbol">{t("research.form.instrument")}</Label>
              <select
                id="symbol"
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
              <Label htmlFor="fast">{t("research.form.fast")}</Label>
              <Input
                id="fast"
                type="number"
                min={2}
                max={200}
                value={form.fast}
                onChange={(event) => setForm({ ...form, fast: Number(event.target.value) })}
              />
            </div>
            <div>
              <Label htmlFor="slow">{t("research.form.slow")}</Label>
              <Input
                id="slow"
                type="number"
                min={3}
                max={400}
                value={form.slow}
                onChange={(event) => setForm({ ...form, slow: Number(event.target.value) })}
              />
            </div>
            <div>
              <Label htmlFor="capital">{t("research.form.capital")}</Label>
              <Input
                id="capital"
                type="number"
                min={1_000}
                step={1_000}
                value={form.capital}
                onChange={(event) => setForm({ ...form, capital: Number(event.target.value) })}
              />
            </div>
            <div>
              <Label htmlFor="fee">{t("research.form.fee")}</Label>
              <Input
                id="fee"
                type="number"
                min={0}
                max={100}
                value={form.feeBps}
                onChange={(event) => setForm({ ...form, feeBps: Number(event.target.value) })}
              />
            </div>
            <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-6">
              <Button type="submit" variant="accent" disabled={!valid || mutation.isPending}>
                {mutation.isPending ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Play className="size-4" />
                )}
                {mutation.isPending ? t("research.form.running") : t("research.form.run")}
              </Button>
              {result ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => mutation.reset()}
                  className="text-muted"
                >
                  <RotateCcw className="size-3.5" /> {t("research.form.clear")}
                </Button>
              ) : null}
              {!valid ? (
                <span className="text-[11px] text-down">{t("research.form.invalid")}</span>
              ) : null}
            </div>
          </form>
        </CardContent>
      </Card>

      {mutation.isError ? (
        <div className="mt-6">
          <ErrorState
            title={t("research.error")}
            error={mutation.error}
            onRetry={() => mutation.mutate(form)}
          />
        </div>
      ) : null}

      {mutation.isPending ? (
        <div className="mt-6 space-y-4">
          <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {Array.from({ length: 6 }).map((_, index) => (
              <Skeleton key={index} className="h-20 rounded-xl" />
            ))}
          </div>
          <Skeleton className="h-80 rounded-xl" />
        </div>
      ) : null}

      {!result && !mutation.isPending && !mutation.isError ? <EmptyState /> : null}

      {result ? <ResultPanel result={result} /> : null}
    </div>
  );
}

function EmptyState() {
  const { t } = useI18n();
  const cards = [
    {
      title: t("research.empty.noLookAhead.title"),
      body: t("research.empty.noLookAhead.body"),
    },
    {
      title: t("research.empty.frictions.title"),
      body: t("research.empty.frictions.body"),
    },
    {
      title: t("research.empty.benchmark.title"),
      body: t("research.empty.benchmark.body"),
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

function ResultPanel({ result }: { result: BacktestResult }) {
  const { t, formatDate } = useI18n();
  const metrics: Array<{ label: string; value: string; tone?: "up" | "down" }> = [
    {
      label: t("research.results.totalReturn"),
      value: formatPercent(result.metrics.totalReturn),
      tone: result.metrics.totalReturn >= 0 ? "up" : "down",
    },
    {
      label: t("research.results.cagr"),
      value: formatPercent(result.metrics.cagr),
      tone: result.metrics.cagr >= 0 ? "up" : "down",
    },
    { label: t("research.results.sharpe"), value: result.metrics.sharpe.toFixed(2) },
    {
      label: t("research.results.maxDrawdown"),
      value: formatPercent(result.metrics.maxDrawdown),
      tone: "down",
    },
    {
      label: t("research.results.winRate"),
      value: formatRatio(result.metrics.winRate, 0),
    },
    {
      label: t("research.results.exposure"),
      value: formatRatio(result.metrics.exposure, 0),
    },
  ];

  const finalEquity = result.equityCurve.at(-1)?.equity ?? 0;

  return (
    <div className="mt-6 space-y-6">
      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {metrics.map((metric) => (
          <Card key={metric.label} className="p-4">
            <div className="text-[10px] uppercase tracking-[0.14em] text-faint">{metric.label}</div>
            <div
              className={cn(
                "num mt-2 text-xl font-medium tracking-tight",
                metric.tone === "up" && "text-up",
                metric.tone === "down" && "text-down",
                !metric.tone && "text-foreground",
              )}
            >
              {metric.value}
            </div>
          </Card>
        ))}
      </div>

      <Card>
        <CardHeader className="flex-wrap items-center gap-3">
          <div>
            <CardTitle>{t("research.results.equityCurve")}</CardTitle>
            <p className="mt-1 text-[11px] text-faint">
              {result.symbol} · {result.strategy.name} ·{" "}
              {t("research.results.period", {
                from: formatDate(result.period.from, { dateStyle: "medium", timeStyle: undefined }),
                to: formatDate(result.period.to, { dateStyle: "medium", timeStyle: undefined }),
                bars: result.period.bars,
              })}
            </p>
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-4 text-[11px]">
            <span className="text-muted">
              {t("research.results.final")}{" "}
              <span className="num text-foreground">
                {formatCompact(finalEquity, result.currency)}
              </span>
            </span>
            <Badge variant={result.metrics.totalReturn >= 0 ? "up" : "down"}>
              {formatSigned(result.metrics.totalReturn * 100)}%
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="pt-4">
          <EquityChart result={result} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="items-center">
          <CardTitle>{t("research.table.title")}</CardTitle>
          <span className="text-[11px] text-faint">
            {t("research.results.fills", {
              count: result.trades.length,
              from: formatDate(result.period.from, { dateStyle: "medium", timeStyle: undefined }),
              to: formatDate(result.period.to, { dateStyle: "medium", timeStyle: undefined }),
            })}
          </span>
        </CardHeader>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-sm">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-[0.16em] text-faint">
                <th className="px-5 py-2.5 font-medium">{t("research.table.side")}</th>
                <th className="px-5 py-2.5 font-medium">{t("research.table.date")}</th>
                <th className="px-5 py-2.5 text-right font-medium">{t("research.table.price")}</th>
                <th className="px-5 py-2.5 text-right font-medium">
                  {t("research.table.quantity")}
                </th>
                <th className="px-5 py-2.5 text-right font-medium">
                  {t("research.table.notional")}
                </th>
                <th className="px-5 py-2.5 text-right font-medium">{t("research.table.fee")}</th>
              </tr>
            </thead>
            <tbody>
              {result.trades
                .slice(-12)
                .reverse()
                .map((trade, index) => (
                  <tr
                    key={`${trade.time}-${trade.side}-${index}`}
                    className="border-t border-border/60"
                  >
                    <td className="px-5 py-2.5">
                      <span
                        className={cn(
                          "rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide",
                          trade.side === "buy" ? "bg-up/10 text-up" : "bg-down/10 text-down",
                        )}
                      >
                        {trade.side === "buy" ? t("research.side.buy") : t("research.side.sell")}
                      </span>
                    </td>
                    <td className="num px-5 py-2.5 text-[12px] text-muted">
                      {formatDate(trade.time, { dateStyle: "medium", timeStyle: undefined })}
                    </td>
                    <td className="num px-5 py-2.5 text-right text-[12px]">
                      {formatPrice(trade.price, result.currency)}
                    </td>
                    <td className="num px-5 py-2.5 text-right text-[12px] text-muted">
                      {trade.quantity.toFixed(2)}
                    </td>
                    <td className="num px-5 py-2.5 text-right text-[12px]">
                      {formatCompact(trade.notional, result.currency)}
                    </td>
                    <td className="num px-5 py-2.5 text-right text-[12px] text-faint">
                      {formatPrice(trade.fee, result.currency)}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </Card>

      {result.trades.length === 0 ? (
        <p className="text-center text-xs text-faint">{t("research.empty")}</p>
      ) : null}
      <p className="text-center text-[11px] text-faint">{t("research.disclaimer")}</p>
    </div>
  );
}
