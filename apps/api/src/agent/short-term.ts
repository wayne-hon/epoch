import type { JsonValue } from "@epoch/agent";
import type { Report, ReportTable } from "@epoch/agent/report";
import { cnMarket, marketTradingDays, nextTradingDay } from "@epoch/core";
import { DatasourceError } from "@epoch/datasource";
import { z } from "zod";
import { shanghaiDateString } from "../services/auction-live-window";

export const shanghaiDay = (ms: number) => shanghaiDateString(new Date(ms));

/** Never copy a vendor error message, a response body or an arbitrary issue into the transcript. */
export function feedIssue(error: unknown) {
  if (!(error instanceof DatasourceError))
    return { code: "invalid_or_missing_feed", httpStatus: null };
  const reason = error.issues?.[0];
  return {
    code: error.code,
    httpStatus: error.httpStatus ?? null,
    ...(reason &&
      [
        "licence_rejected",
        "entitlement_denied",
        "data_missing",
        "not_found",
        "vendor_limit",
        "vendor_parameters",
      ].includes(reason) && { reason }),
  };
}
export { stopFeed } from "@epoch/datasource";

/** Exchange dates, including `end` only when it is a session. */
export function sessionsThrough(end: string, count: number) {
  const last = Date.parse(`${end}T00:00:00Z`);
  return marketTradingDays(
    new Date(last - Math.max(45, count * 2 + 14) * 86400000),
    new Date(last),
    cnMarket.definition,
  )
    .map((d) => d.toISOString().slice(0, 10))
    .slice(-count);
}

export function nextSession(date: string) {
  return nextTradingDay(new Date(`${date}T00:00:00Z`), cnMarket.definition)
    .toISOString()
    .slice(0, 10);
}

export function closedSessions(date: string | undefined, now: number, count: number) {
  const days = sessionsThrough(date ?? shanghaiDay(now), count + 1)
    .filter((d) => Date.parse(`${d}T15:00:00+08:00`) <= now)
    .slice(-count);
  return date && days.at(-1) !== date ? [] : days;
}

export const cnSymbol = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^\d{6}\.(SH|SZ|BJ)$/);
export const codes = z.array(cnSymbol).min(1).max(100);
export const basketInput = z.object({
  theme: z.string().trim().min(1).max(60),
  symbols: codes,
  evidence: z.string().trim().min(1).max(250),
});

export function median(xs: number[]) {
  const a = xs.slice().sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return a.length ? (a[mid]! + a[Math.floor((a.length - 1) / 2)]!) / 2 : null;
}

/** Keep table rendering out of model context; preserve the evidence on replay. */
export function researchResult(data: object, report?: Report) {
  return {
    content: JSON.stringify(data),
    details: { ...data, ...(report && { report }) } as JsonValue,
  };
}

export function evidenceTable(
  source: string,
  from: string,
  to: string,
  total: number,
  matched: number,
  columns: ReportTable["columns"],
  rows: ReportTable["rows"],
): Report {
  return {
    version: 1,
    source,
    from,
    to,
    blocks: [{ kind: "table", total, eligible: matched, matched, columns, rows }],
  };
}
