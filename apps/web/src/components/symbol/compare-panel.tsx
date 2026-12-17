"use client";

import { formatPercent } from "@epoch/core";
import { cn } from "@epoch/ui";
import { useQueries, useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
import { CompareChart } from "@/components/charts/compare-chart";
import { useI18n } from "@/lib/i18n";
import { candlesQuery, instrumentProfileQuery, instrumentQuery } from "@/lib/queries";
import {
  addCompareSymbol,
  buildCompareSeries,
  COMPARE_MAX_SYMBOLS,
  COMPARE_WINDOW_BARS,
  type CompareSeries,
  normalizeSymbolInput,
  removeCompareSymbol,
} from "./compare-model";
import { inferShares } from "./metrics-model";
import { PricePanel } from "./price-panel";
import { PanelChip } from "./symbol-panel";
import { quoteToneClass } from "./tone";

/**
 * Legend swatches, in the same order as `chart-palette.series` (accent, warning,
 * red token, green token) — the chart resolves the same tokens, so the legend and
 * the lines always agree.
 */
const SERIES_CLASSES = ["bg-accent", "bg-warning", "bg-down", "bg-up"] as const;

/**
 * Overlay compare tab (`对比`): the page's own symbol plus up to three more,
 * each normalised to cumulative % change by `compare-model.ts`.
 *
 * A series that fails to load (unknown symbol / no stored bars) keeps its legend
 * row with an explicit 「未找到该标的」 state and a remove button; it never
 * disappears silently, and no synthetic series is drawn for it.
 */
export function ComparePanel({ symbol, height }: { symbol: string; height: number }) {
  const { t } = useI18n();
  const [compareSymbols, setCompareSymbols] = useState<string[]>([]);
  const [split, setSplit] = useState(true);

  const [input, setInput] = useState("");
  const [feedback, setFeedback] = useState<"invalid" | "full" | null>(null);

  const symbols = useMemo(() => [symbol, ...compareSymbols], [symbol, compareSymbols]);
  const results = useQueries({
    queries: symbols.map((entry) => candlesQuery(entry, "1d", COMPARE_WINDOW_BARS)),
  });

  const rows = symbols.map((entry, index) => {
    const result = results[index];
    const candles = result?.data?.candles ?? [];
    const series: CompareSeries | null =
      candles.length > 0 ? buildCompareSeries({ symbol: entry, candles }) : null;
    return {
      symbol: entry,
      series,
      base: index === 0,
      pending: result?.isPending ?? true,
      failed: !result?.isPending && series === null,
    };
  });
  const chartSeries = rows.flatMap((row) => (row.series ? [row.series] : []));
  const anyPending = rows.some((row) => row.pending);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const normalized = normalizeSymbolInput(input);
    if (normalized === null || normalized === symbol) {
      setFeedback("invalid");
      return;
    }
    if (compareSymbols.length >= COMPARE_MAX_SYMBOLS - 1) {
      setFeedback(compareSymbols.includes(normalized) ? null : "full");
      return;
    }
    setCompareSymbols((current) => addCompareSymbol(current, normalized));
    setInput("");
    setFeedback(null);
  };

  const windowBars = rows[0]?.series?.points.length ?? 0;

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className="rounded border border-border px-2 py-1 text-xs"
          onClick={() => setSplit(!split)}
        >
          {split ? t("agent.compare.overlay") : t("agent.compare.split")}
        </button>
        <form onSubmit={submit} className="flex min-w-0 flex-1 items-center gap-1">
          <input
            value={input}
            onChange={(event) => {
              setInput(event.target.value);
              setFeedback(null);
            }}
            placeholder={t("sym.compare.placeholder")}
            aria-label={t("sym.compare.inputLabel")}
            className="h-6 min-w-0 flex-1 rounded-sm border border-border/70 bg-background/60 px-1.5 text-[11px] text-foreground placeholder:text-faint focus:border-accent/60 focus:outline-none"
            maxLength={16}
          />
          <button
            type="submit"
            className="h-6 shrink-0 rounded-sm border border-border/80 px-1.5 text-[10px] text-muted transition-colors hover:text-foreground"
          >
            {t("sym.compare.add")}
          </button>
        </form>
        <PanelChip tone={feedback === null ? "neutral" : "warning"}>
          {feedback === "invalid"
            ? t("sym.compare.invalid")
            : feedback === "full"
              ? t("sym.compare.full")
              : t("sym.compare.max")}
        </PanelChip>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {rows.map((row, index) => (
          <span
            key={row.symbol}
            className={cn(
              "inline-flex h-5 min-w-0 items-center gap-1 rounded-sm border border-border/60 px-1 text-[10px]",
              row.failed && "opacity-60",
            )}
          >
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                SERIES_CLASSES[index % SERIES_CLASSES.length],
              )}
              aria-hidden
            />
            <span className="num text-foreground">{row.symbol}</span>
            {row.series ? (
              <span className={cn("num", quoteToneClass(row.series.change))}>
                {formatPercent(row.series.change / 100)}
              </span>
            ) : row.pending ? (
              <span className="text-faint">{t("sym.compare.loading")}</span>
            ) : (
              <span className="text-warning">{t("sym.compare.invalid")}</span>
            )}
            {row.base ? (
              <span className="text-faint">· {t("sym.compare.base")}</span>
            ) : (
              <button
                type="button"
                aria-label={t("sym.compare.remove", { symbol: row.symbol })}
                onClick={() =>
                  setCompareSymbols((current) => removeCompareSymbol(current, row.symbol))
                }
                className="grid size-3.5 place-items-center rounded-sm text-faint transition-colors hover:text-foreground"
              >
                <X className="size-2.5" />
              </button>
            )}
          </span>
        ))}
      </div>

      {split ? (
        <div className="grid min-w-0 grid-cols-1 gap-2 2xl:grid-cols-2">
          {symbols.map((code) => (
            <section key={code} data-compare-symbol={code} className="min-w-0">
              <ComparisonStock code={code} height={height} />
            </section>
          ))}
          {symbols.length === 1 && (
            <p className="grid place-items-center rounded border border-dashed border-border p-6 text-xs text-muted">
              {t("agent.compare.addAnotherSymbolAbove")}
            </p>
          )}
        </div>
      ) : chartSeries.length === 0 ? (
        <div
          className="flex flex-col items-center justify-center rounded-sm border border-border/60 text-center"
          style={{ minHeight: Math.min(height, 220) }}
          role="status"
        >
          <p className="text-xs text-muted">
            {anyPending ? t("sym.compare.loading") : t("sym.compare.unavailable")}
          </p>
          <p className="mt-1 text-[10px] text-faint">{t("sym.compare.hint")}</p>
        </div>
      ) : (
        <CompareChart series={chartSeries} height={height} />
      )}

      {!split && (
        <p className="text-[9px] leading-relaxed text-faint">
          {t("sym.compare.normalize")} · {t("sym.compare.window", { count: windowBars })} ·{" "}
          {t("sym.compare.axisLabel")}
        </p>
      )}
    </div>
  );
}
function ComparisonStock({ code, height }: { code: string; height: number }) {
  const { data } = useQuery(instrumentQuery(code));
  const profile = useQuery(instrumentProfileQuery(code)).data;
  const stats = profile?.stats?.status === "ok" ? profile.stats.data : undefined;
  const price =
    (profile?.quote?.status === "ok" ? profile.quote.data?.price : undefined) ?? data?.quote.price;
  const floatShares = inferShares(stats?.floatMarketCap, price);
  return (
    <>
      <strong className="block px-2 py-1 text-xs">
        {data?.name ?? profile?.instrument.name} · {code}
      </strong>
      <PricePanel
        compact
        symbol={code}
        currency={data?.currency ?? "CNY"}
        floatShares={floatShares}
        height={Math.max(260, Math.min(height, 360))}
      />
    </>
  );
}
