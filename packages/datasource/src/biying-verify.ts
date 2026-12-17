import { requestTimeout } from "./biying-schedule";
import { countRows, type EndpointDefinition, type EndpointParams } from "./definition";
import { biyingManifest, routeId } from "./endpoints/biying-manifest";
import { DatasourceError, type DatasourceErrorCode } from "./errors";
import { type ExecuteOptions, executeEndpoint } from "./execute";
import { createHostGovernor } from "./host-policy";

const variants: Record<number, EndpointParams> = {
  15: { pool: "limit_down", date: "2026-12-15" },
  16: { pool: "strong", date: "2026-12-15" },
  17: { pool: "new", date: "2026-12-15" },
  18: { pool: "broken", date: "2026-12-15" },
  290: { level: "detail", sector: "TFG板块趋势" },
  293: { symbol: "920547.BJ", from: "2026-12-09", to: "2026-12-15", limit: 5 },
  302: { symbol: "000001.SZ", date: "2026-12-15" },
};
export function biyingCases(catalog: readonly EndpointDefinition[]) {
  const endpoints = catalog.filter((e) => e.vendor === "biying");
  const cases = biyingManifest.flatMap((route) => {
    if (route[4] === "enterprise" || route[4] === "pro") return [];
    const doc = route[0];
    const definition = endpoints.find((e) => e.id === routeId(route));
    if (!definition) throw new Error(`Missing BY adapter #${doc}`);
    return [{ doc, definition, params: variants[doc] ?? definition.sampleParams }];
  });
  for (const definition of endpoints) {
    if (cases.some((c) => c.definition.id === definition.id)) continue;
    if (definition.sourceUrl !== "https://api.biyingapi.com/hsstock/history")
      throw new Error(`Missing BY document mapping: ${definition.id}`);
    cases.push({ doc: 247, definition, params: definition.sampleParams });
    cases.push({
      doc: 293,
      definition,
      params: { symbol: "920547.BJ", to: "2026-12-15", limit: 5 },
    });
  }
  return cases;
}

interface VerificationResult {
  doc: number;
  id: string;
  params: EndpointParams;
  at: string;
  http?: number;
  latencyMs?: number;
  state: "ok" | "empty" | "failed" | DatasourceErrorCode;
  issue?: string;
  count?: number;
  skipped?: number;
  received?: number;
  truncated?: boolean;
}

export async function checkBiying(
  cases: ReturnType<typeof biyingCases>,
  options: Pick<ExecuteOptions, "fetchImpl" | "signal"> = {},
  onResult?: (row: VerificationResult) => void,
) {
  const governor = createHostGovernor();
  const results = [];
  for (const { doc, definition, params } of cases) {
    options.signal?.throwIfAborted();
    const base = { doc, id: definition.id, params, at: new Date().toISOString() };
    let row: VerificationResult;
    try {
      const { data, httpStatus, latencyMs } = await executeEndpoint(definition, params, {
        ...options,
        governor,
        timeoutMs: Math.max(60000, requestTimeout(definition.id)),
      });
      const body = data as Record<string, unknown>;
      const count = Array.isArray(body.quotes)
        ? body.quotes.length
        : Array.isArray(body.categories)
          ? body.categories.length
          : countRows(data);
      row = {
        ...base,
        http: httpStatus,
        latencyMs,
        state: count ? "ok" : "empty",
        count,
        skipped: typeof body.skipped === "number" ? body.skipped : 0,
        received: typeof body.received === "number" ? body.received : undefined,
        truncated: typeof body.truncated === "boolean" ? body.truncated : undefined,
      };
    } catch (e) {
      const err = e instanceof DatasourceError ? e : null;
      const issue = err?.issues?.[0];
      row = {
        ...base,
        state: err?.code ?? "failed",
        http: err?.httpStatus,
        issue:
          issue &&
          [
            "licence_rejected",
            "entitlement_denied",
            "data_missing",
            "not_found",
            "vendor_limit",
            "vendor_parameters",
          ].includes(issue)
            ? issue
            : undefined,
      };
    }
    results.push(row);
    onResult?.(row);
    if (
      ["rate_limited", "aborted", "invalid_request"].includes(row.state) ||
      ("issue" in row && row.issue === "licence_rejected")
    )
      break;
  }
  return results;
}
