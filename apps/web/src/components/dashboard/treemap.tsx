"use client";

import { formatPercent } from "@epoch/core";
import { cn } from "@epoch/ui";
import Link from "next/link";
import { type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import {
  changeBucket,
  layoutTreemap,
  TILE_SURFACE_CLASS,
  TILE_TEXT_CLASS,
  type TreemapGroupInput,
  type TreemapGroupLayout,
  type TreemapNodeInput,
  treemapTooltipRows,
} from "./treemap-model";

/**
 * Minimum tile sizes for the labels.
 *
 * The whole-market map packs ≈300 stocks into the middle column, so the average
 * tile is smaller than the old pool heatmap's: the name is the one label that
 * must survive (requirement: a small square only shows its name), while the
 * change/symbol line only appears where there is genuinely room for it.
 */
const NAME_MIN_WIDTH = 26;
const CHANGE_MIN_WIDTH = 58;
const CHANGE_MIN_HEIGHT = 26;
const SYMBOL_MIN_HEIGHT = 52;

interface HoverState {
  node: TreemapNodeInput;
  x: number;
  y: number;
}

/**
 * The market heatmap.
 *
 * Sizing is measured from the container (`ResizeObserver`) and the geometry is
 * computed by the pure `layoutTreemap` function, so the component only paints
 * absolutely positioned links: no chart library, no canvas, and the same layout
 * math the unit tests verify.
 *
 * The colour bucket is A-share aware — rising tiles use the red token — and the
 * text inside a tile is dropped before it can overflow (small squares only show
 * the instrument name). Every tile is a real link to the symbol page, and the
 * hover/focus tooltip is the only floating element.
 */
export function Treemap({
  groups,
  className,
  emptyLabel,
  headerHeight = 18,
}: {
  groups: readonly TreemapGroupInput[];
  className?: string;
  emptyLabel: string;
  headerHeight?: number;
}) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [hovered, setHovered] = useState<HoverState | null>(null);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const update = () => {
      const rect = element.getBoundingClientRect();
      setSize((current) =>
        current.width === rect.width && current.height === rect.height
          ? current
          : { width: rect.width, height: rect.height },
      );
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const layout = useMemo(
    () =>
      layoutTreemap(groups, {
        width: size.width,
        height: size.height,
        headerHeight,
        gap: 2,
      }),
    [groups, size.width, size.height, headerHeight],
  );

  const showTooltip = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, node: TreemapNodeInput) => {
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      setHovered({
        node,
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      });
    },
    [],
  );

  const empty = groups.length === 0;

  return (
    <div
      ref={containerRef}
      className={cn("relative min-h-0 w-full overflow-hidden rounded-xl bg-surface/30", className)}
    >
      {empty ? (
        <div className="grid h-full min-h-44 place-items-center px-4 text-center text-xs text-muted">
          {emptyLabel}
        </div>
      ) : size.width <= 0 || size.height <= 0 ? (
        <div
          role="status"
          aria-busy="true"
          aria-label={t("home.desk.heatmapLoading")}
          className="grid h-full min-h-44 place-items-center text-xs text-faint"
        >
          {t("home.desk.heatmapLoading")}
        </div>
      ) : (
        <>
          {layout.groups.map((group) => (
            <GroupFrame
              key={group.key}
              group={group}
              onHover={showTooltip}
              onLeave={() => setHovered(null)}
            />
          ))}
          {hovered ? <Tooltip hover={hovered} containerWidth={size.width} /> : null}
        </>
      )}
    </div>
  );
}

function GroupFrame({
  group,
  onHover,
  onLeave,
}: {
  group: TreemapGroupLayout;
  onHover: (event: MouseEvent<HTMLAnchorElement>, node: TreemapNodeInput) => void;
  onLeave: () => void;
}) {
  const { t } = useI18n();
  const label = group.labelKey ? t(group.labelKey) : group.label;
  const showHeader = group.headerRect.width >= 64 && group.headerRect.height >= 10;

  return (
    <div className="contents">
      {showHeader ? (
        <div
          className="pointer-events-none absolute flex items-center justify-between gap-1 overflow-hidden text-[10px] font-medium leading-none"
          style={{
            left: group.headerRect.x,
            top: group.headerRect.y,
            width: group.headerRect.width,
            height: group.headerRect.height,
          }}
        >
          <span className="truncate text-foreground/90">{label}</span>
          <span
            className={cn(
              "num shrink-0 text-[10px]",
              group.averageChange > 0
                ? "text-down"
                : group.averageChange < 0
                  ? "text-up"
                  : "text-faint",
            )}
          >
            {formatPercent(group.averageChange)}
          </span>
        </div>
      ) : null}

      {group.tiles.map(({ node, rect }) => {
        const bucket = changeBucket(node.changePercent);
        const showChange = rect.width >= CHANGE_MIN_WIDTH && rect.height >= CHANGE_MIN_HEIGHT;
        const showSymbol = rect.height >= SYMBOL_MIN_HEIGHT;
        return (
          <Link
            key={node.symbol}
            href={`/symbols/${encodeURIComponent(node.symbol)}`}
            aria-label={`${node.name} ${formatPercent(node.changePercent)}`}
            onMouseMove={(event) => onHover(event, node)}
            onMouseLeave={onLeave}
            className={cn(
              "absolute overflow-hidden border border-background/40 p-0.5 transition-[filter] duration-150 hover:brightness-110 focus-visible:z-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent",
              TILE_SURFACE_CLASS[bucket],
            )}
            style={{
              left: rect.x,
              top: rect.y,
              width: rect.width,
              height: rect.height,
            }}
          >
            <span className="flex h-full min-w-0 flex-col justify-between gap-0.5">
              <span
                className={cn(
                  "block truncate text-[10px] font-medium leading-tight",
                  TILE_TEXT_CLASS[bucket],
                  rect.width < NAME_MIN_WIDTH && "text-[9px]",
                )}
              >
                {node.name}
              </span>
              {showChange ? (
                <span
                  className={cn(
                    "num block truncate text-[9px] leading-tight opacity-90",
                    TILE_TEXT_CLASS[bucket],
                  )}
                >
                  {showSymbol ? `${node.symbol} · ` : ""}
                  {formatPercent(node.changePercent)}
                </span>
              ) : null}
            </span>
          </Link>
        );
      })}
    </div>
  );
}

function Tooltip({ hover, containerWidth }: { hover: HoverState; containerWidth: number }) {
  const { t } = useI18n();
  const width = 196;
  const left = Math.max(4, Math.min(containerWidth - width - 4, hover.x + 14));
  const top = Math.max(4, hover.y + 14);
  const { node } = hover;
  return (
    <div
      role="status"
      className="pointer-events-none absolute z-20 rounded-lg border border-border-strong bg-background/95 p-2 shadow-xl"
      style={{ left, top, width }}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-[11px] font-medium text-foreground">{node.name}</span>
        <span className="num shrink-0 text-[10px] text-faint">{node.symbol}</span>
      </div>
      <dl className="mt-1.5 space-y-0.5 text-[10px]">
        {treemapTooltipRows(node).map((row) => (
          <div key={row.key} className="flex items-center justify-between gap-2">
            <dt className="text-faint">{t(row.labelKey)}</dt>
            <dd
              className={cn(
                "num",
                row.kind === "change"
                  ? node.changePercent > 0
                    ? "text-down"
                    : node.changePercent < 0
                      ? "text-up"
                      : "text-muted"
                  : "text-foreground",
              )}
            >
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
      <p className="mt-1.5 border-t border-border/60 pt-1 text-[10px] text-faint">
        {t("home.desk.tooltipOpen")}
      </p>
    </div>
  );
}
