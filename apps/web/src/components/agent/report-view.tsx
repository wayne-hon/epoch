import type { JsonValue } from "@epoch/agent";
import { type ReportTable, reportSchema } from "@epoch/agent/report";
import { ArrowDown, ArrowUp, ArrowUpDown, ChartLine } from "lucide-react";
import { useState } from "react";
import { useI18n } from "@/lib/i18n";

export function ReportView({
  details,
  onResearch,
}: {
  details?: JsonValue;
  onResearch?: (query: string) => void;
}) {
  const { t } = useI18n();
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const parsed = reportSchema.safeParse(details.report);
  if (!parsed.success) return null;
  const { source, from, to, blocks, comparison, notice } = parsed.data;
  const filters = comparison?.filters;
  const criteria = filters
    ? [
        t(`agent.discovery.rank.${filters.rank}`),
        filters.sector,
        filters.minVolumeRatio !== undefined &&
          `${t("agent.discovery.volumeRatio")} ≥ ${filters.minVolumeRatio}×`,
        filters.minReturn !== undefined &&
          `${t("agent.discovery.return20")} ≥ ${Number((filters.minReturn * 100).toFixed(4))}%`,
        filters.maxLoss !== undefined &&
          `${t("agent.discovery.drawdown")} ≥ −${Number((filters.maxLoss * 100).toFixed(4))}%`,
        filters.aboveAverage && t("agent.discovery.above"),
        filters.risingToday && t("agent.discovery.rising"),
        filters.breakout && t("agent.discovery.newHigh"),
      ].filter(Boolean)
    : [];
  return (
    <section className="border-t border-border/60 text-[11px]">
      <div className="flex flex-wrap justify-between gap-1 px-3 py-2 text-muted">
        <span>{source}</span>
        <span>
          {from || t("agent.report.empty")}
          {from !== to ? ` → ${to}` : ""}
        </span>
      </div>
      {parsed.data.incompleteWindows ? (
        <p className="mx-3 mb-2 border-l-2 border-warning px-2 text-warning">
          {t("agent.report.incompleteRegime")}
        </p>
      ) : null}
      {notice ? (
        <p className="mx-3 mb-3 rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-warning">
          {notice}
        </p>
      ) : null}
      {comparison ? (
        <div className="mx-3 mb-3 space-y-1 rounded-md border border-border bg-panel/40 px-3 py-2 text-muted">
          <p className="font-medium text-foreground">
            {t("agent.discovery.context", {
              median:
                comparison.baseline === null ? "—" : `${(comparison.baseline * 100).toFixed(2)}%`,
            })}
          </p>
          <p>{t("agent.discovery.exclude", comparison.excluded)}</p>
          {criteria.length ? (
            <div className="flex flex-wrap gap-1 pt-1">
              {criteria.map((criterion, i) => (
                <span
                  key={i}
                  className="rounded border border-border bg-surface px-1.5 py-1 text-foreground"
                >
                  {criterion}
                </span>
              ))}
            </div>
          ) : null}
          {comparison.tied ? <p className="text-warning">{t("agent.discovery.tie")}</p> : null}
        </div>
      ) : null}
      {blocks.map((block, index) =>
        block.kind === "candles" ? (
          <CandlePlot key={index} block={block} />
        ) : block.kind === "table" ? (
          <Table key={index} block={block} onResearch={onResearch} />
        ) : (
          <Series key={index} values={block.values} label={block.label} />
        ),
      )}
      {comparison && blocks.length === 1 && blocks[0]?.kind === "table" && blocks[0].matched > 0 ? (
        <p className="px-3 pb-2 text-muted">{t("agent.discovery.noGroups")}</p>
      ) : null}
    </section>
  );
}

function CandlePlot({
  block,
}: {
  block: Extract<import("@epoch/agent/report").Report["blocks"][number], { kind: "candles" }>;
}) {
  const { bars, interval } = block;
  const [cursor, setCursor] = useState<number | null>(null);
  const bar = bars[cursor ?? bars.length - 1] ?? bars[0];
  if (!bar) return null;
  const hi = Math.max(...bars.map((b) => b.high)),
    lo = Math.min(...bars.map((b) => b.low)),
    vol = Math.max(1, ...bars.map((b) => b.volume));
  const y = (n: number) => (hi === lo ? 76 : 8 + (136 * (hi - n)) / (hi - lo));
  const step = 600 / bars.length;
  return (
    <figure className="mx-3 mb-3">
      <figcaption className="num flex flex-wrap gap-x-3 text-muted">
        <strong>
          {interval} · {bar.time}
        </strong>
        <span>O {bar.open}</span>
        <span>H {bar.high}</span>
        <span>L {bar.low}</span>
        <span>C {bar.close}</span>
        <span>V {bar.volume.toLocaleString()}</span>
      </figcaption>
      <svg
        role="img"
        aria-label={`OHLCV ${interval}`}
        viewBox="0 0 600 190"
        preserveAspectRatio="none"
        className="h-48 w-full"
        onPointerLeave={() => setCursor(null)}
        onPointerMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          setCursor(Math.floor(((e.clientX - box.left) * bars.length) / box.width));
        }}
      >
        <title>OHLCV</title>
        {bars.map((b, i) => {
          const x = (i + 0.5) * step;
          const width = Math.min(step * 0.72, 16);
          return (
            <g
              key={b.time}
              className={b.close >= b.open ? "text-up" : "text-down"}
              fill="currentColor"
            >
              {cursor === i && <rect x={x - step / 2} width={step} height={190} opacity={0.15} />}
              <line x1={x} x2={x} y1={y(b.high)} y2={y(b.low)} stroke="currentColor" />
              <rect
                x={x - width / 2}
                y={y(Math.max(b.open, b.close))}
                width={width}
                height={Math.max(1, Math.abs(y(b.open) - y(b.close)))}
              />
              <rect
                x={x - width / 2}
                width={width}
                y={190 - (36 * b.volume) / vol}
                height={(36 * b.volume) / vol}
                opacity={0.55}
              />
            </g>
          );
        })}
      </svg>
    </figure>
  );
}

function Table({
  block,
  onResearch,
}: {
  block: ReportTable;
  onResearch?: (query: string) => void;
}) {
  const { t, locale } = useI18n();
  const [sort, setSort] = useState({ index: -1, asc: false });
  const rows = [...block.rows];
  if (sort.index >= 0)
    rows.sort((a, b) => {
      const x = a[sort.index],
        y = b[sort.index];
      if (x == null || y == null) return Number(x == null) - Number(y == null);
      return (
        (sort.asc ? 1 : -1) *
        (typeof x === "number" && typeof y === "number"
          ? x - y
          : String(x).localeCompare(String(y)))
      );
    });
  const names: Record<string, string> = {
    symbol: t("agent.report.symbol"),
    sessionDate: t("agent.report.sessionDate"),
    activeDelta: t("agent.report.activeDelta"),
    pressure: t("agent.report.pressure"),
    matchPrice: t("agent.report.matchPrice"),
    auctionShares: t("agent.report.auctionShares"),
    firstPressure: t("agent.report.firstPressure"),
    secondPressure: t("agent.report.secondPressure"),
    firstResponse: t("agent.report.firstResponse"),
    secondResponse: t("agent.report.secondResponse"),
    strongGap: t("agent.report.strongGap"),
    strongMove: t("agent.report.strongMove"),
    weakMove: t("agent.report.weakMove"),
    flatMove: t("agent.report.flatMove"),
    strongFade: t("agent.report.strongFade"),
    strongLoss: t("agent.report.strongLoss"),
    coveragePair: t("agent.report.coveragePair"),
    groupCoverage: t("agent.report.groupCoverage"),
    priorWeight: t("agent.report.priorWeight"),
    recentWeight: t("agent.report.recentWeight"),
    weightShift: t("agent.report.weightShift"),
    activityChange: t("agent.report.activityChange"),
    recentPrice: t("agent.report.recentPrice"),
    largeDelta: t("agent.report.largeDelta"),
    largePressure: t("agent.report.largePressure"),
    smallDelta: t("agent.report.smallDelta"),
    capProxyCny: t("agent.report.capProxyCny"),
    control: t("agent.report.control"),
    sameDirection: t("agent.report.sameDirection"),
    opposite: t("agent.report.opposite"),
    pattern: t("agent.report.pattern"),
    planned: t("agent.report.planned"),
    observed: t("agent.report.observed"),
    within: t("agent.report.within"),
    below: t("agent.report.below"),
    above: t("agent.report.above"),
    medianClose: t("agent.report.medianClose"),
    lowGap: t("agent.report.lowGap"),
    highGap: t("agent.report.highGap"),
    openToClose: t("agent.report.openToClose"),
    priorReturn: t("agent.report.priorReturn"),
    segment: t("agent.report.segment"),
    cohort: t("agent.report.cohort"),
    filledDays: t("agent.report.filledDays"),
    closedTrades: t("agent.report.closedTrades"),
    gross: t("agent.report.gross"),
    net: t("agent.report.net"),
    stressNet: t("agent.report.stressNet"),
    maxDD: t("agent.report.maxDD"),
    winRate: t("agent.report.winRate"),
    pending: t("agent.report.pending"),
    matchedSessions: t("agent.report.matchedSessions"),
    scheduledSessions: t("agent.report.scheduledSessions"),
    strongVsFlat: t("agent.report.strongVsFlat"),
    weakVsFlat: t("agent.report.weakVsFlat"),
    strongExBest: t("agent.report.strongExBest"),
    weakExBest: t("agent.report.weakExBest"),
    bestStrongDay: t("agent.report.bestStrongDay"),
    blockedEntries: t("agent.report.blockedEntries"),
    delayedExits: t("agent.report.delayedExits"),
    worstSymbol: t("agent.report.worstSymbol"),
    worstLoss: t("agent.report.worstLoss"),
    openingMove: t("agent.report.openingMove"),
    offHigh: t("agent.report.offHigh"),
    firstFromOpen: t("agent.report.firstFromOpen"),
    lastFromOpen: t("agent.report.lastFromOpen"),
    secondMove: t("agent.report.secondMove"),
    anchorReturn: t("agent.report.anchorReturn"),
    paired: t("agent.report.paired"),
    strongCount: t("agent.report.strongCount"),
    weakCount: t("agent.report.weakCount"),
    controlStrong: t("agent.report.controlStrong"),
    controlWeak: t("agent.report.controlWeak"),
    medianSpread: t("agent.report.medianSpread"),
    sampleGroup: t("agent.report.sampleGroup"),
    periodGroup: t("agent.report.periodGroup"),
    observations: t("agent.report.observations"),
    strongRate: t("agent.report.strongRate"),
    weakRate: t("agent.report.weakRate"),
    nextPositive: t("agent.report.nextPositive"),
    attention: t("agent.report.attention"),
    matched: t("agent.report.matched"),
    smallest: t("agent.report.smallest"),
    largest: t("agent.report.largest"),
    nextObserved: t("agent.report.nextObserved"),
    nextMedian: t("agent.report.nextMedian"),
    group: t("agent.report.group"),
    firstStrongDay: t("agent.report.firstStrongDay"),
    leadSessions: t("agent.report.leadSessions"),
    syncUpDays: t("agent.report.syncUpDays"),
    gap: t("agent.report.gap"),
    gapVsMedian: t("agent.report.gapVsMedian"),
    volumeMultiple: t("agent.report.volumeMultiple"),
    floatTurnover: t("agent.report.floatTurnover"),
    totalTurnover: t("agent.report.totalTurnover"),
    amountCny: t("agent.report.amountCny"),
    priorDayVolumeShare: t("agent.report.priorDayVolumeShare"),
    height: t("agent.report.height"),
    firstSeal: t("agent.report.firstSeal"),
    lastSeal: t("agent.report.lastSeal"),
    brokenCount: t("agent.report.brokenCount"),
    dailyVolumeMultiple: t("agent.report.dailyVolumeMultiple"),
    sealAmountCny: t("agent.report.sealAmountCny"),
    beforeMove: t("agent.report.beforeMove"),
    afterMove: t("agent.report.afterMove"),
    name: t("agent.report.name"),
    change: t("agent.chip.change"),
    volume: t("agent.report.volume"),
    sector: t("agent.report.sector"),
    price: t("agent.chip.last"),
    currency: t("agent.report.currency"),
    volumeRatio: t("agent.discovery.volumeRatio"),
    return5: t("agent.discovery.return5"),
    return20: t("agent.discovery.return20"),
    relative: t("agent.discovery.relative"),
    maGap: t("agent.discovery.maGap"),
    breakoutGap: t("agent.discovery.breakoutGap"),
    drawdown: t("agent.discovery.drawdown"),
    size: t("agent.discovery.size"),
    hits: t("agent.discovery.hits"),
    breadth: t("agent.discovery.breadth"),
    median20: t("agent.discovery.median20"),
  };
  return (
    <>
      {block.topic ? (
        <h4 className="border-t border-border/60 px-3 pb-1 pt-3 text-xs font-medium">
          {t(`agent.discovery.${block.topic}`)}
        </h4>
      ) : null}
      <div className="px-3 pb-2 text-muted">
        {t("agent.report.coverage", {
          total: block.total,
          excluded: block.total - block.eligible,
          matched: block.matched,
          count: rows.length,
        })}
      </div>
      {!rows.length ? (
        <p className="px-3 pb-3">{t("agent.report.empty")}</p>
      ) : (
        <div className="max-h-80 overflow-auto">
          <table className="w-full whitespace-nowrap text-right tabular-nums">
            <thead className="sticky top-0 z-10 bg-panel text-muted">
              <tr>
                {block.columns.map(({ label }, index) => {
                  const current = index === sort.index;
                  const Icon = current ? (sort.asc ? ArrowUp : ArrowDown) : ArrowUpDown;
                  return (
                    <th
                      key={label}
                      aria-sort={current ? (sort.asc ? "ascending" : "descending") : "none"}
                      className={
                        index === 0 && (label === "sessionDate" || label === "symbol")
                          ? "sticky left-0 z-10 border-r border-border bg-panel px-2 py-1.5 font-medium"
                          : "px-2 py-1.5 font-medium"
                      }
                    >
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 hover:text-foreground"
                        onClick={() => setSort({ index, asc: current ? !sort.asc : false })}
                      >
                        {names[label] ?? label}
                        <Icon className="size-3" />
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={JSON.stringify(row)}
                  className="border-t border-border/50 hover:bg-panel/50"
                >
                  {block.columns.map(({ label, format }, i) => {
                    const value = row[i];
                    const query = t(
                      block.topic === "candidates"
                        ? "agent.discovery.review"
                        : "agent.report.inspect",
                      { symbol: String(value) },
                    );
                    return (
                      <td
                        key={label}
                        className={
                          (format === "symbol" || label === "sessionDate") && i === 0
                            ? "sticky left-0 border-r border-border bg-surface px-2 py-1.5"
                            : "px-2 py-1.5"
                        }
                      >
                        {(label === "sampleGroup" || label === "periodGroup") &&
                        typeof value === "string" &&
                        ["attention", "matched", "smallest", "largest"].includes(value) ? (
                          names[value]
                        ) : format === "symbol" && typeof value === "string" ? (
                          <button
                            type="button"
                            title={query}
                            disabled={!onResearch}
                            onClick={() => onResearch?.(query)}
                            className="inline-flex items-center gap-1 font-mono text-accent disabled:text-muted"
                          >
                            <ChartLine className="size-3" />
                            {value}
                          </button>
                        ) : format === "multiple" && typeof value === "number" ? (
                          <span className="font-medium text-accent">{value.toFixed(2)}×</span>
                        ) : format === "share" && typeof value === "number" ? (
                          <span>{(value * 100).toFixed(1)}%</span>
                        ) : (format === "percent" || format === "points") &&
                          typeof value === "number" ? (
                          <span className={value > 0 ? "text-up" : value < 0 ? "text-down" : ""}>
                            {(value * 100).toFixed(2)}
                            {format === "percent" ? "%" : ""}
                          </span>
                        ) : label === "segment" && typeof value === "string" ? (
                          t(value === "holdout" ? "agent.report.holdout" : "agent.report.early")
                        ) : label === "cohort" &&
                          (value === "strong" || value === "flat" || value === "weak") ? (
                          t(`agent.report.cohort.${value}`)
                        ) : typeof value === "number" ? (
                          value.toLocaleString(locale, { maximumFractionDigits: 6 })
                        ) : (
                          (value ?? "·")
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function Series({ values, label }: { values: number[]; label: string }) {
  const { t } = useI18n();
  const cohort = label.startsWith("relay.") ? label.slice(6) : null;
  const translatedLabel =
    cohort === "strong" || cohort === "flat" || cohort === "weak"
      ? `${t("agent.report.holdout")} · ${t(`agent.report.cohort.${cohort}`)} · CNY`
      : label;
  const min = Math.min(...values),
    max = Math.max(...values);
  const points = values
    .map(
      (v, i) =>
        `${(i * 600) / (values.length - 1)},${max === min ? 50 : 96 - (92 * (v - min)) / (max - min)}`,
    )
    .join(" ");
  return (
    <figure className="px-3 pb-3">
      <figcaption className="flex justify-between text-muted">
        <span>
          {label === "close"
            ? t("agent.report.close")
            : label === "equity"
              ? t("agent.report.equity")
              : label === "benchmark"
                ? t("agent.report.benchmark")
                : translatedLabel}{" "}
          · {values.length}
        </span>
        <span className="font-mono">
          {min} – {max}
        </span>
      </figcaption>
      <svg viewBox="0 0 600 100" preserveAspectRatio="none" className="h-24 w-full text-accent">
        <title>{label}</title>
        <polyline
          points={points}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </figure>
  );
}
