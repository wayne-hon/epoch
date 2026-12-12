/**
 * Data-quality guard for the ingest path (产品策略 2026-12-07).
 *
 * 策略原文：**以必盈为准；发现明显异常则用备用数据替换；历史综合以我们最终的
 * 数据库为准；实时数据以必盈为准。**
 *
 * 守卫只回答一个问题：这批 bar 里有没有「不可能的行情」。A 股各板的涨跌停是
 * 10% / 20% / 30%，任何超过 50% 的收盘对收盘跳变都不可能是真实成交，只能来自
 * 复权基准混用、停牌口径分歧或供应商脏行。守卫本身不做替换决策——替换由
 * `repair-candles` 与 ingest 的降级链完成；它只负责**不把异常写进库**。
 */

/** 单日收盘涨跌超过这个比例即视为异常（A 股任何板块的涨跌停都远小于它）。 */
export const IMPLAUSIBLE_MOVE = 0.5;

export interface ImplausibleBar {
  /** `YYYY-MM-DD` of the suspicious bar. */
  date: string;
  previousClose: number;
  close: number;
  /** signed ratio, e.g. `0.761` = +76.1% */
  move: number;
}

/**
 * Lists the bars whose close-to-close move exceeds `threshold`.
 *
 * `bars` must be oldest-first (the datasource layer already guarantees that).
 * A non-positive close is skipped rather than reported: a zero price is a
 * different defect, handled by the parsers.
 */
export function detectImplausibleBars(
  bars: readonly { time: string; close: number }[],
  threshold: number = IMPLAUSIBLE_MOVE,
): ImplausibleBar[] {
  const found: ImplausibleBar[] = [];
  for (let index = 1; index < bars.length; index += 1) {
    const previous = bars[index - 1]?.close ?? 0;
    const current = bars[index]?.close ?? 0;
    if (!(previous > 0) || !(current > 0)) continue;
    const move = current / previous - 1;
    if (Math.abs(move) > threshold) {
      found.push({
        date: String(bars[index]?.time ?? "").slice(0, 10),
        previousClose: previous,
        close: current,
        move,
      });
    }
  }
  return found;
}

/**
 * 会把异常 bar 从待写入集合里剔除（保留库里原值），并返回剔除结果。
 *
 * 为什么是「剔除」而不是「整批拒绝」：一次 ingest 往往覆盖一整年，只有 1–2 根
 * 坏行时拒绝整批会让其余真实数据进不了库；而写入坏行会污染筹码/指标/回测。
 * 剔除后库内保留上一次的有效值，并且调用方必须把剔除清单打进日志。
 */
export function withoutImplausibleBars<T extends { time: string; close: number }>(
  bars: readonly T[],
  threshold: number = IMPLAUSIBLE_MOVE,
): { kept: T[]; dropped: ImplausibleBar[] } {
  const bad = detectImplausibleBars(bars, threshold);
  if (bad.length === 0) return { kept: [...bars], dropped: [] };
  const badDates = new Set(bad.map((entry) => entry.date));
  return {
    kept: bars.filter((bar) => !badDates.has(String(bar.time).slice(0, 10))),
    dropped: bad,
  };
}

/** 一行日志：异常 bar 的日期与幅度，供 ingest / repair 输出。 */
export function describeImplausibleBars(dropped: readonly ImplausibleBar[]): string {
  return dropped.map((entry) => `${entry.date} ${(entry.move * 100).toFixed(1)}%`).join(", ");
}
