import { z } from "zod";

/**
 * Agent automation contracts.
 *
 * Two trigger kinds are supported:
 * - `schedule`: a daily wall-clock time (optionally restricted to weekdays);
 * - `condition`: an edge-triggered market condition (price / change percent
 *   crossing a threshold). It fires once when the condition becomes true, then
 *   re-arms after it turns false again — a permanently-true condition must not
 *   start a new agent session on every scheduler tick.
 */

export const AutomationKindSchema = z.enum(["schedule", "condition"]);
export type AutomationKind = z.infer<typeof AutomationKindSchema>;

/** `time` is local wall-clock `HH:MM`; `daysOfWeek` is 0=Sunday … 6=Saturday. */
export const AutomationScheduleSchema = z.object({
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Expected HH:MM in 24-hour local time"),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).default([0, 1, 2, 3, 4, 5, 6]),
});
export type AutomationSchedule = z.infer<typeof AutomationScheduleSchema>;

export const AutomationMetricSchema = z.enum(["price", "changePercent"]);
export type AutomationMetric = z.infer<typeof AutomationMetricSchema>;

export const AutomationOperatorSchema = z.enum(["gte", "lte"]);
export type AutomationOperator = z.infer<typeof AutomationOperatorSchema>;

/**
 * `changePercent` is expressed in **percent** (`5` = +5%), matching the UI;
 * the quote itself stores it as a ratio (`0.05`).
 */
export const AutomationConditionSchema = z.object({
  symbol: z.string().trim().min(1).max(32),
  metric: AutomationMetricSchema,
  operator: AutomationOperatorSchema,
  value: z.number(),
});
export type AutomationCondition = z.infer<typeof AutomationConditionSchema>;

export const AutomationRunStatusSchema = z.enum(["running", "completed", "failed", "skipped"]);
export type AutomationRunStatus = z.infer<typeof AutomationRunStatusSchema>;

export interface QuoteSample {
  price: number;
  changePercent: number;
}

/**
 * Next occurrence of the schedule strictly after `from`, in local time.
 *
 * Walks at most eight days: allowing "today" plus one full week guarantees a
 * result for any non-empty `daysOfWeek`, and a once-per-day task never needs a
 * longer horizon.
 */
export function nextDailyRun(schedule: AutomationSchedule, from: Date): Date {
  const [hour, minute] = schedule.time.split(":").map(Number) as [number, number];
  for (let offset = 0; offset <= 7; offset += 1) {
    const candidate = new Date(from);
    candidate.setDate(from.getDate() + offset);
    candidate.setHours(hour, minute, 0, 0);
    if (!schedule.daysOfWeek.includes(candidate.getDay())) continue;
    if (candidate.getTime() > from.getTime()) return candidate;
  }
  // Unreachable for a valid schedule, but never return a past instant.
  const fallback = new Date(from);
  fallback.setDate(from.getDate() + 1);
  fallback.setHours(hour, minute, 0, 0);
  return fallback;
}

/** Metric in the unit the user typed (percent for change%, price for price). */
export function conditionMetricValue(condition: AutomationCondition, quote: QuoteSample): number {
  return condition.metric === "price" ? quote.price : quote.changePercent * 100;
}

export function matchesCondition(condition: AutomationCondition, quote: QuoteSample): boolean {
  const actual = conditionMetricValue(condition, quote);
  return condition.operator === "gte" ? actual >= condition.value : actual <= condition.value;
}
