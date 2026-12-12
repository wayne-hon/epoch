import type { IndustrySyncSummary } from "./sync";

/**
 * Human-readable output for `db:sync-industries`.
 *
 * Kept separate from the run so the log format is testable and the runner stays
 * free of formatting decisions. All lines start with `[industries] `.
 */
export function formatIndustrySyncSummary(summary: IndustrySyncSummary): string {
  const percent = (summary.coverageRatio * 100).toFixed(1);
  const lines = [
    `[industries] coverage: ${summary.coverage.covered}/${summary.coverage.total} (${percent}%) local cn instruments have an industry`,
    `[industries] industry groups in storage: ${summary.coverage.industries}`,
    `[industries] industries: ${summary.industriesSucceeded}/${summary.industriesRequested} ok, members fetched=${summary.membersFetched}, local matches=${summary.membersMatched}, distinct symbols=${summary.symbolsTracked}, rows written=${summary.rowsWritten}${summary.dryRun ? " (dry-run)" : ""}`,
    `[industries] duration: ${(summary.durationMs / 1_000).toFixed(1)}s`,
  ];
  if (summary.failures.length > 0) {
    lines.push(`[industries] ${summary.failures.length} industry group(s) failed:`);
    for (const failure of summary.failures) {
      lines.push(`[industries]   - ${failure.code} ${failure.industry}: ${failure.error}`);
    }
  }
  return lines.join("\n");
}
