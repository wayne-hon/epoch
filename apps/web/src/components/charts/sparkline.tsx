import { cn } from "@epoch/ui";

interface SparklineProps {
  values: number[];
  positive: boolean;
  className?: string;
  strokeWidth?: number;
  ariaLabel?: string;
}

/**
 * Dependency-free inline sparkline. Rendered as a plain SVG path so it can be
 * used from server components and inside dense tables without extra weight.
 */
export function Sparkline({
  values,
  positive,
  className,
  strokeWidth = 1.6,
  ariaLabel,
}: SparklineProps) {
  const points = values.filter((value) => Number.isFinite(value));
  if (points.length < 2) {
    return <div className={cn("h-full w-full rounded bg-panel/40", className)} />;
  }

  const min = Math.min(...points);
  const max = Math.max(...points);
  const range = max - min || 1;
  const flat = max === min;
  const step = 100 / (points.length - 1);

  const coordinates = points.map((value, index) => {
    const x = index * step;
    const y = flat ? 16 : 30 - ((value - min) / range) * 28 - 1;
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });

  const line = `M${coordinates.join(" L")}`;
  const area = `${line} L100,32 L0,32 Z`;

  return (
    <svg
      viewBox="0 0 100 32"
      preserveAspectRatio="none"
      className={cn("h-full w-full", positive ? "text-up" : "text-down", className)}
      role="img"
      aria-label={ariaLabel ?? (positive ? "Trending up" : "Trending down")}
    >
      <path d={area} fill="currentColor" opacity={0.08} />
      <path
        d={line}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
