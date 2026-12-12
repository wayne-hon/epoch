"use client";

import { formatPrice, formatVolume } from "@epoch/core";
import { useI18n } from "@/lib/i18n";

/** Width reserved on each side of the price pane for the auction strips. */
export const AUCTION_STRIP_WIDTH = 140;

interface BookSample {
  at: string;
  bid1Volume?: number;
  ask1Volume?: number;
}

interface AuctionPrintLike {
  price: number;
  volume: number;
  book?: BookSample[];
}

export interface OpenAuctionGeometry {
  /** Price step points in chart-pane pixels (same price axis as the day line). */
  points: Array<{ x: number; y: number }>;
  /** Cumulative matched volume bars; top/edge in chart-pane pixels. */
  bars: Array<{ x: number; top: number; height: number }>;
}

export interface CloseAuctionGeometry {
  point: { x: number; y: number } | null;
  bar: { x: number; top: number; height: number } | null;
}

interface AuctionSideStripProps {
  kind: "open" | "close";
  /** Pixels from the chart pane; y maps to the same price axis as the day line. */
  geometry: OpenAuctionGeometry | CloseAuctionGeometry | null;
  auction: {
    date: string;
    live?: boolean;
    open?: AuctionPrintLike;
    close?: AuctionPrintLike;
  };
  currency: string;
  height: number;
  live: boolean;
}

/**
 * 竞价侧栏（图左开盘 / 图右尾盘），**价格纵坐标与当日分时共用同一条轴**：
 * geometry 里已经是图表像素坐标（priceToCoordinate / volumeToCoordinate 的结果），
 * 所以竞价参考价台阶落在与主图相同的高度，视觉上是一张图而不是两张小图。
 */
export function AuctionSideStrip({
  kind,
  geometry,
  auction,
  currency,
  height,
  live,
}: AuctionSideStripProps) {
  const { t } = useI18n();
  const print = kind === "open" ? auction.open : auction.close;
  const title =
    kind === "open" ? t("symbol.intraday.auctionOpen") : t("symbol.intraday.auctionClose");
  const points = kind === "open" ? ((geometry as OpenAuctionGeometry | null)?.points ?? []) : [];
  const bars = kind === "open" ? ((geometry as OpenAuctionGeometry | null)?.bars ?? []) : [];
  const closeGeometry = kind === "close" ? (geometry as CloseAuctionGeometry | null) : null;
  // 未匹配量柱：与价格无关的成交量维度，放在参考价台阶下方的空带里。
  const books = print?.book ?? [];
  const bookMax = Math.max(
    1,
    ...books.map((sample) => Math.max(sample.ask1Volume ?? 0, sample.bid1Volume ?? 0)),
  );
  const bandY = height * 0.68;
  const bandHalf = height * 0.07;
  const bookBars = books.map((sample, index) => {
    const x =
      6 + (books.length <= 1 ? 0 : (index / (books.length - 1)) * (AUCTION_STRIP_WIDTH - 12));
    return {
      x,
      ask: ((sample.ask1Volume ?? 0) / bookMax) * bandHalf,
      bid: ((sample.bid1Volume ?? 0) / bookMax) * bandHalf,
    };
  });

  return (
    <aside
      aria-label={title}
      className="pointer-events-none absolute top-0 z-10 overflow-hidden border-border/50 bg-surface/85 backdrop-blur-[1px]"
      style={{
        width: AUCTION_STRIP_WIDTH,
        height,
        ...(kind === "open" ? { left: 0 } : { right: 0 }),
      }}
    >
      <div className="flex items-baseline justify-end gap-1 px-1.5 pt-1 text-[8px]">
        {auction.live === true && live ? (
          <span className="text-accent">{t("symbol.intraday.auctionLive")}</span>
        ) : null}
        <span className="num text-faint">{auction.date}</span>
      </div>
      <div className="num flex items-baseline justify-between px-1.5">
        <span className="text-[12px] text-foreground">
          {formatPrice(print?.price ?? 0, currency)}
        </span>
        <span className="text-[8px] text-muted">{formatVolume(print?.volume ?? 0)}</span>
      </div>

      <svg
        viewBox={`0 0 ${AUCTION_STRIP_WIDTH} ${height}`}
        preserveAspectRatio="none"
        className="absolute inset-x-0 top-0 h-full w-full"
        aria-hidden
      >
        {kind === "open"
          ? bars.map((bar, index) => (
              <rect
                key={`bar-${index}`}
                x={bar.x}
                y={bar.top}
                width={1.6}
                height={Math.max(0, bar.height)}
                className="text-warning"
                fill="currentColor"
                opacity={0.5}
              />
            ))
          : null}
        <line
          x1={4}
          y1={bandY}
          x2={AUCTION_STRIP_WIDTH - 4}
          y2={bandY}
          stroke="currentColor"
          className="text-border"
          strokeWidth={0.5}
          strokeDasharray="2 2"
        />
        {bookBars.length === 0
          ? null
          : bookBars.map((bar, index) => (
              <g key={`book-${index}`}>
                {bar.ask > 0 ? (
                  <rect
                    x={bar.x - 1}
                    y={bandY - bar.ask}
                    width={2}
                    height={bar.ask}
                    className="text-down"
                    fill="currentColor"
                    opacity={0.8}
                  />
                ) : null}
                {bar.bid > 0 ? (
                  <rect
                    x={bar.x - 1}
                    y={bandY}
                    width={2}
                    height={bar.bid}
                    className="text-up"
                    fill="currentColor"
                    opacity={0.8}
                  />
                ) : null}
              </g>
            ))}
        {kind === "open" && points.length > 1 ? (
          <path
            d={(() => {
              const first = points[0];
              if (first === undefined) return "";
              let path = `M ${first.x} ${first.y}`;
              for (const point of points.slice(1)) path += ` H ${point.x} V ${point.y}`;
              return path;
            })()}
            fill="none"
            stroke="currentColor"
            className="text-muted"
            strokeWidth={1}
          />
        ) : null}
        {closeGeometry?.bar !== null && closeGeometry?.bar !== undefined ? (
          <rect
            x={closeGeometry.bar.x}
            y={closeGeometry.bar.top}
            width={28}
            height={Math.max(0, closeGeometry.bar.height)}
            className="text-warning"
            fill="currentColor"
            opacity={0.45}
          />
        ) : null}
        {closeGeometry?.point !== null && closeGeometry?.point !== undefined ? (
          <g>
            <line
              x1={6}
              y1={closeGeometry.point.y}
              x2={AUCTION_STRIP_WIDTH - 6}
              y2={closeGeometry.point.y}
              stroke="currentColor"
              className="text-muted"
              strokeWidth={1.2}
              strokeDasharray="3 2"
            />
            <circle
              cx={closeGeometry.point.x}
              cy={closeGeometry.point.y}
              r={3}
              className="text-accent"
              fill="currentColor"
            />
          </g>
        ) : null}
      </svg>
    </aside>
  );
}
