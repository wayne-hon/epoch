"use client";

import { useMemo } from "react";
import { rowsThatFit } from "./desk-layout";
import { useElementHeight } from "./use-element-height";

/**
 * Number of compact table rows that fit into a measured panel area.
 *
 * The desk is a fixed-height screen, so how many pool/industry rows are visible
 * depends on the viewport: twelve rows fit at 900px but not at 720px, and a
 * taller screen may fit more than the contract's cap. The caller passes the row
 * height and the table-head height (both already in the density contract), this
 * hook does the division and clamps it to `[min, max]`.
 *
 * On the phone layout the panel is content-sized: the observer then measures the
 * rows it just rendered, so the count converges on the first pass and stays put.
 * A `fallback` keeps the server render deterministic.
 */
export function useDeskRowCount({
  fallback,
  min = 3,
  max = 12,
  rowHeight,
  headerHeight = 0,
  reserve = 0,
}: {
  fallback: number;
  min?: number;
  max?: number;
  rowHeight: number;
  headerHeight?: number;
  /** Space kept for a footer/legend inside the measured box. */
  reserve?: number;
}): [React.RefObject<HTMLDivElement | null>, number] {
  const [ref, height] = useElementHeight<HTMLDivElement>();
  const rows = useMemo(() => {
    if (height === null) return fallback;
    return rowsThatFit({
      availableHeight: height - headerHeight - reserve,
      rowHeight,
      min,
      max,
    });
  }, [height, fallback, min, max, rowHeight, headerHeight, reserve]);
  return [ref, rows];
}
