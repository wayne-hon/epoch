import { z } from "zod";
import { isLargeFeed } from "../biying-schedule";
import { BROKER_BOOK_ID, BROKER_BOOK_LIMIT } from "../broker-opening";
import { defineEndpoint, type EndpointParams } from "../definition";
import {
  type BiyingRoute,
  routeCapability,
  routeId,
  routeOrigin,
  supplementalRoutes,
} from "./biying-manifest";
import {
  type BiyingCredentialOptions,
  createBiyingKeyResolver,
  requireBiyingKey,
  toBiyingDate,
} from "./equity.daily-biying";
import { asRecord, RESEARCH_USER_AGENT } from "./shared";

const mainland = z
  .string()
  .toUpperCase()
  .regex(/^(?:6\d{5}\.SH|(?:00|30)\d{4}\.SZ)$/);
const index = z
  .string()
  .toUpperCase()
  .regex(/^\d{6}\.(?:SH|SZ)$/);
const beijing = z
  .string()
  .toUpperCase()
  .regex(/^(?:[48]\d{5}|920\d{3})\.BJ$/);
const fund = z.string().regex(/^\d{6}$/);
const year = z.coerce.number().int().min(1990).max(2100);
const quarter = z.coerce.number().int().min(1).max(4);
const range = { from: z.iso.date(), to: z.iso.date() };
const sampleRange = { from: "2025-01-01", to: "2025-12-31" };
const period = z.enum(["d", "w", "m", "y"]);
const largeLimit = 5000;
const fundClass = (id: number) =>
  id === 204
    ? "kfsjj_hbxjj_hba"
    : [205, 208, 211, 214].includes(id)
      ? "kfsjj_fbqy_ctfj"
      : [209, 212, 215].includes(id)
        ? "kfsjj_fjgs_wjzqx"
        : "kfsjj_gpxjj_zsx";

function spec(route: BiyingRoute): { shape: z.ZodRawShape; sample: EndpointParams } {
  const [id, , market, , kind] = route;
  const symbol =
    market === "bse"
      ? beijing
      : market === "index"
        ? index
        : market === "star"
          ? z.string().regex(/^68[89]\d{3}\.SH$/)
          : mainland;
  const ticker =
    market === "bse"
      ? "920547.BJ"
      : market === "index"
        ? "000001.SH"
        : market === "star"
          ? "688001.SH"
          : "000001.SZ";
  switch (kind) {
    case "none":
      return { shape: {}, sample: {} };
    case "stock":
    case "instrument":
      return { shape: { symbol }, sample: { symbol: ticker } };
    case "bjIndex":
      return { shape: { code: z.string().regex(/^899\d{3}$/) }, sample: { code: "899050" } };
    case "intradayMetrics":
      return {
        shape: { symbol, ...range },
        sample: { symbol: ticker, from: "2026-12-15", to: "2026-12-15", limit: 250 },
      };
    case "financial":
      return {
        shape: { symbol, ...range },
        sample: { symbol: market === "equity" ? "600519.SH" : ticker, ...sampleRange },
      };
    case "dayFlow":
      return {
        shape: { symbol, date: z.iso.date() },
        sample: { symbol: ticker, date: "2026-12-15" },
      };
    case "stage":
      return { shape: { stage: z.enum(["1", "6", "12", "all"]) }, sample: { stage: "1" } };
    case "days":
      return { shape: { days: z.enum(["3", "5", "10", "20"]) }, sample: { days: "5" } };
    case "period":
      return {
        shape: { period: z.enum(["d", "3", "5", "10", "m", "q", "y"]) },
        sample: { period: "d" },
      };
    case "quarter":
    case "fundQuarter":
      return { shape: { year, quarter }, sample: { year: 2025, quarter: 4 } };
    case "fundCode":
      return {
        shape: { code: fund },
        sample: {
          code:
            ({ 283: "510300", 167: "165705", 168: "150001" } as Record<number, string>)[id] ??
            "000001",
        },
      };
    case "fundClass":
      return {
        shape: { category: z.string().regex(/^kfsjj_[a-z0-9_]{2,40}$/) },
        sample: { category: fundClass(id) },
      };
    case "agency":
      return { shape: { category: z.string().regex(/^[a-z]{2,10}$/) }, sample: { category: "yh" } };
    case "fundBars":
      return {
        shape: { code: fund, period: z.enum(["d", "w", "m", "Day", "Week", "Month"]) },
        sample: { code: "510300", period: "d" },
      };
    case "latest":
      return {
        shape: {
          symbol,
          period: z.enum(["5", "15", "30", "60", "d", "w", "m", "y"]),
          adjust: z.enum(["n", "f", "b", "fr", "br"]).optional(),
        },
        sample: { symbol: ticker, period: "d" },
      };
    case "indicator":
      return {
        shape: { symbol, period, ...range },
        sample: { symbol: ticker, period: "d", ...sampleRange },
      };
    default:
      throw new Error("Not a supplemental route");
  }
}

function requestParts([, , , , kind]: BiyingRoute, p: EndpointParams, isIndex: boolean) {
  const symbol = String(p.symbol),
    code = symbol.slice(0, 6);
  const query = new URLSearchParams();
  if (p.from && p.to) {
    query.set("st", toBiyingDate(String(p.from)));
    query.set("et", toBiyingDate(String(p.to)));
  }
  if (["indicator", "latest"].includes(kind)) query.set("lt", String(p.limit));

  const path = () => {
    switch (kind) {
      case "none":
        return [];
      case "stock":
        return [code];
      case "intradayMetrics":
      case "financial":
      case "instrument":
        return [symbol];
      case "dayFlow":
        return [toBiyingDate(String(p.date)), code];
      case "bjIndex":
      case "fundCode":
        return [p.code];
      case "fundBars":
        return [p.code, p.period];
      case "fundClass":
      case "agency":
        return [p.category];
      case "quarter":
        return [p.year, p.quarter];
      case "fundQuarter":
        return [`${p.year}_${p.quarter}`];
      case "period":
        return [p.period];
      case "stage":
        return [p.stage];
      case "days":
        return [p.days];
      case "indicator":
        return [symbol, p.period];
      case "latest":
        return isIndex ? [symbol, p.period] : [symbol, p.period, p.adjust ?? "n"];
      default:
        throw new Error("Unsupported route");
    }
  };
  return {
    suffix: path()
      .map((v) => `/${encodeURIComponent(String(v))}`)
      .join(""),
    query: query.size ? `?${query}` : "",
  };
}

const exchangeDate = z.iso.date();
const response = z.object({
  documentId: z.number().int(),
  units: z.literal("vendor"),
  received: z.number().int(),
  skipped: z.number().int(),
  truncated: z.boolean(),
  rows: z.array(z.record(z.string(), z.unknown())).max(BROKER_BOOK_LIMIT),
});
export function createBiyingCatalog(options: BiyingCredentialOptions = {}) {
  const key = createBiyingKeyResolver(options);
  return supplementalRoutes.map((route) => {
    const [doc, title, market, path, kind, columns] = route;
    const id = routeId(route);
    const sourceUrl = routeOrigin(doc) + path;
    const maxRows =
      id === BROKER_BOOK_ID
        ? BROKER_BOOK_LIMIT
        : kind === "latest"
          ? 5
          : isLargeFeed(id)
            ? largeLimit
            : 500;
    const { shape, sample } = spec(route);
    const params = z
      .strictObject({
        ...shape,
        limit: z.coerce.number().int().min(1).max(maxRows).default(Math.min(maxRows, 100)),
      })
      .refine((p) => {
        const v = p as EndpointParams;
        if (v.from && v.to) {
          const days = (Date.parse(String(v.to)) - Date.parse(String(v.from))) / 86400000;
          if (days < 0 || days > (kind === "intradayMetrics" ? 1 : 3652)) return false;
        }
        return (
          !v.adjust ||
          v.adjust === "n" ||
          (market !== "index" && period.safeParse(v.period).success)
        );
      }, "Invalid date range or adjustment");
    const fields = columns.split(" ");
    return defineEndpoint({
      id,
      title: `必盈 · ${title} #${doc}`,
      provider: "biying",
      vendor: "biying",
      category: market === "star" || market === "bse" ? "equity" : market,
      capability: routeCapability(route),
      sourceUrl,
      params,
      sampleParams: sample,
      response,
      rateLimitClass: "vendor",
      authRequired: true,
      tier: "probation",
      cacheTtlSec: kind === "latest" || [245, 283, 286, 287, 278].includes(doc) ? 30 : 300,
      notes: `BY #${doc} · ${market} · 供应商原始字段与单位，非标准行情。返回最多 ${maxRows} 行，按原顺序；truncated 标记截断。不参加常规探针。`,
      buildRequest: (values) => {
        const p = params.parse(values);
        const { suffix, query } = requestParts(route, p, market === "index");
        return {
          url: `${sourceUrl}${suffix}/${requireBiyingKey(key, id)}${query}`,
          headers: { Accept: "application/json", "User-Agent": RESEARCH_USER_AGENT },
        };
      },
      read: async (r, p) => {
        const body = await r.json();
        const list = Array.isArray(body) ? body : [body];
        const rows = [];
        let skipped = 0;
        for (const item of list) {
          const row = asRecord(item);
          if (
            !row ||
            row.error !== undefined ||
            fields.filter((f) => Object.hasOwn(row, f)).length < 2 ||
            !fields.some((f) => row[f] != null && row[f] !== "")
          ) {
            skipped++;
            continue;
          }
          if (kind === "intradayMetrics" || kind === "indicator") {
            const day = String(kind === "intradayMetrics" ? row.time : row.t).slice(0, 10);
            if (
              !exchangeDate.safeParse(day).success ||
              (p.from && day < String(p.from)) ||
              (p.to && day > String(p.to)) ||
              (p.year && day.slice(0, 4) !== String(p.year))
            )
              throw new Error("Wrong time range");
          }
          if (kind === "latest") {
            const [o, h, l, c, v] = [row.o, row.h, row.l, row.c, row.v].map((value) =>
              typeof value === "number" || (typeof value === "string" && value.trim())
                ? Number(value)
                : Number.NaN,
            ) as [number, number, number, number, number];
            if (
              !row.t ||
              ![o, h, l, c, v].every(Number.isFinite) ||
              l <= 0 ||
              v < 0 ||
              l > Math.min(o, c) ||
              h < Math.max(o, c)
            )
              throw new Error("Invalid OHLCV");
          }
          if (kind === "dayFlow" && String(row.t).slice(0, 10) !== p.date)
            throw new Error("Wrong session");
          if (rows.length < Number(p.limit)) rows.push(row);
        }
        if (list.length && !rows.length) throw new Error("Unrecognised document shape");
        // Never return credential echoes, including nested metadata in a valid row.
        const credential = requireBiyingKey(key, id);
        const payload = JSON.stringify(rows);
        if (
          payload.includes(credential) ||
          /https?:\/\/(?:api|vip)\.biyingapi\.com\/|"(?:licen[cs]e|api[_-]?key|authorization|__proto__)":/i.test(
            payload,
          )
        )
          throw new Error("Unexpected credential echo");
        return {
          documentId: doc,
          units: "vendor",
          received: list.length,
          skipped,
          truncated: !!r.prefixOnly || list.length - skipped > rows.length,
          rows,
        };
      },
    });
  });
}
