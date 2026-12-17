export function disposeChart(chart: import("lightweight-charts").IChartApi): void {
  requestAnimationFrame(() => {
    try {
      chart.remove();
    } catch {
      // Already disposed (or the container vanished) — nothing left to release.
    }
  });
}
