import type { EndpointDefinition } from "../definition";
import { type EndpointRegistry, endpointRegistry } from "../registry";
import { annotateEndpoints } from "../vendors";
import { tradeDatesEndpoint } from "./calendar.trade-dates";
import { biyingBseEndpoints } from "./cn.bse-biying";
import { biyingAllQuoteEndpoint } from "./cn.quote-all-biying";
import { biyingIndustryMembersEndpoint } from "./cn.sector-members-biying";
import { biyingIndustryTreeEndpoint } from "./cn.sector-tree-biying";
import { equityAnnouncementsEndpoint } from "./equity.announcements";
import { equityDailyEndpoint } from "./equity.daily";
import { biyingDailyEndpoint } from "./equity.daily-biying";
import { fuyaoDailyEndpoint } from "./equity.daily-fuyao";
import { equityDailyHkTencentEndpoint, equityDailyUsSinaEndpoint } from "./equity.daily-hk-us";
import { tushareDailyEndpoint } from "./equity.daily-tushare";
import { equityDailyTencentEndpoint } from "./equity.daily-tx";
import { biyingDepthEndpoint } from "./equity.depth-biying";
import { biyingExtendedBarsEndpoints } from "./equity.extended-bars-biying";
import { biyingFundamentalEndpoints } from "./equity.fundamentals-biying";
import { biyingIndicatorEndpoints } from "./equity.indicator-biying";
import { equityIntradayTodayEndpoint } from "./equity.intraday-today";
import { equityIntradayTodayTxEndpoint } from "./equity.intraday-today-tx";
import { equityKlineSinaEndpoint } from "./equity.kline-sina";
import { equityMinuteBarsEndpoint } from "./equity.minute-bars";
import { biyingMinuteBarsEndpoint } from "./equity.minute-bars-biying";
import { biyingMoneyflowEndpoint } from "./equity.moneyflow-biying";
import { biyingPoolsEndpoint } from "./equity.pools-biying";
import { biyingQuoteEndpoint } from "./equity.quote-biying";
import { fuyaoQuoteEndpoint } from "./equity.quote-fuyao";
import { quoteHkSinaEndpoint, quoteUsSinaEndpoint } from "./equity.quote-hk-us";
import { biyingRealtimeEndpoint } from "./equity.realtime-biying";
import { biyingSectorsEndpoint } from "./equity.sectors-biying";
import { biyingStoppriceEndpoint } from "./equity.stopprice-biying";
import { biyingTicksEndpoint } from "./equity.ticks-biying";
import { equityUniverseEndpoint } from "./equity.universe";
import { biyingUniverseEndpoint } from "./equity.universe-biying";
import { equityUniverseSinaEndpoint } from "./equity.universe-sina";
import { fundUniverseEndpoint } from "./fund.universe";
import { futuresUniverseEndpoint } from "./futures.universe";
import { indexConstituentsEndpoint } from "./index.constituents";
import { biyingIndexDailyEndpoint } from "./index.daily-biying";
import { biyingIndexQuoteEndpoint } from "./index.quote-biying";
import { indexQuoteTencentEndpoint } from "./index.quote-tencent";
import { indexValuationCsiEndpoint } from "./index.valuation-csi";
import { sseLhbEndpoint } from "./lhb.sse";
import { szseLhbEndpoint } from "./lhb.szse";
import { marginSseEndpoint } from "./margin.sse";
import { marginSzseEndpoint } from "./margin.szse";
import { hsgtDealEndpoint } from "./market.hsgt";
import { biyingLhbEndpoint } from "./market.lhb-biying";
import { biyingLhbRankEndpoints } from "./market.lhb-rank-biying";
import { biyingNewListingsEndpoint } from "./market.new-listings-biying";
import { biyingTipsEndpoint } from "./market.tips-biying";
import { biyingBatchQuoteEndpoint } from "./quote.batch-biying";
import { quoteSinaEndpoint } from "./quote.sina";

/**
 * Built-in endpoint catalog.
 *
 * This file is the only place real upstream interfaces are wired into the
 * process-wide registry. The layer above (API routes, agent tools) never
 * constructs an endpoint itself, which keeps the whitelist closed.
 *
 * Adding an endpoint is three steps:
 *
 * 1. Create `src/endpoints/<id>.ts` exporting `defineEndpoint({ ... })`:
 *    - declarative metadata (category/provider/sourceUrl/rateLimitClass/tier/
 *      cacheTtlSec/notes),
 *    - `params` + `sampleParams` that must parse against `params`,
 *    - `response` describing the *normalised* payload,
 *    - `buildRequest(params)` returning `{ url, headers? }`,
 *    - optional `read` (non-JSON bodies) and `parse` (vendor → normalised).
 * 2. Import it here and append it to `builtinEndpoints`.
 * 3. Probe it (`probeAll([definition], { fetchImpl: fetch })`), then record the
 *    outcome with `setEndpointTier(id, tier)` and keep `notes` in step with the
 *    observed caveats.
 *
 * The first batch (`probe-report.json`, 2026-12-03) is ordered so that the
 * cheapest public sources are registered first. Tiers here already reflect the
 * measured outcome: Eastmoney's two endpoints are `blocked` because the current
 * egress IP is inside a WAF ban — do not retry them in a loop.
 *
 * `builtinEndpoints` is the annotated view of `builtinCatalog`: every definition
 * is stamped with its central `vendor`/`capability` annotation, so business code
 * can call a capability while old endpoint-id calls keep working unchanged.
 */
const builtinCatalog: readonly EndpointDefinition[] = [
  fundUniverseEndpoint,
  futuresUniverseEndpoint,
  tradeDatesEndpoint,
  szseLhbEndpoint,
  sseLhbEndpoint,
  indexConstituentsEndpoint,
  equityUniverseEndpoint,
  equityDailyEndpoint,
  // Alternative sources for the two Eastmoney endpoints above. Kept after them
  // so the probe sweep still exercises (and records) the blocked primary first.
  equityUniverseSinaEndpoint,
  equityDailyTencentEndpoint,
  // Second batch (2026-12-03): quote snapshots, margin totals, index snapshots
  // and the second daily-kline spare tyre. All non-Eastmoney, so no push2
  // cooldown; `cn.equity.kline_sina` sits after `cn.equity.daily_tx` because it
  // is that endpoint's own fallback.
  quoteSinaEndpoint,
  marginSzseEndpoint,
  indexQuoteTencentEndpoint,
  equityKlineSinaEndpoint,
  indexValuationCsiEndpoint,
  // Third batch (2026-12-04): Northbound/Southbound turnover history (Eastmoney
  // datacenter, not the banned push2 hosts), SSE margin detail and CNINFO
  // announcement search. None is `eastmoney_push2`, so the sweep needs only the
  // 350ms floor between them; the cninfo endpoint is the catalog's first POST.
  hsgtDealEndpoint,
  marginSseEndpoint,
  equityAnnouncementsEndpoint,
  // Fourth batch (2026-12-04): paid-vendor placeholder. Registered `blocked`
  // unless `TUSHARE_TOKEN` is set, so it is visible in the catalog but never
  // enters a capability chain or touches the network without credentials.
  tushareDailyEndpoint,
  // Fifth batch (2026-12-04): intraday series + minute bars. The Eastmoney
  // `trends2` feed lives on push2his (the host with the WAF/ban history), so it
  // keeps the `eastmoney_push2` cooldown and declares the Tencent minute feed as
  // its spare tyre; the Sina minute-kline endpoint is an independent source and
  // sits after both so the sweep still exercises the primary first.
  equityIntradayTodayEndpoint,
  equityIntradayTodayTxEndpoint,
  equityMinuteBarsEndpoint,
  // Sixth batch (2026-12-05): non-CN coverage. US daily (Sina US_MinKService)
  // and US/HK quote snapshots (Sina `gb_`/`hk` line feeds) are certified; the HK
  // daily feed is Tencent `hkfqkline` and stays on probation because the same
  // gtimg host answered 501 to A-share fqkline on 2026-12-04. All four are
  // ordinary `sina.com.cn`/`sinajs.cn`/`gtimg.cn` hosts already in the default
  // host-policy table, so no new host rule is needed.
  equityDailyUsSinaEndpoint,
  quoteUsSinaEndpoint,
  quoteHkSinaEndpoint,
  equityDailyHkTencentEndpoint,
  // Seventh batch (2026-12-06): Fuyao (同花顺) OpenAPI — daily bars and quote
  // snapshot. `costTier: free` + late-bound `FUYAO_API_KEY` keep them behind the
  // existing free chain by default; opt in with `VENDOR_PRIORITY=fuyao`.
  fuyaoDailyEndpoint,
  fuyaoQuoteEndpoint,
  // Eighth batch (2026-12-06): Biying (必盈数据) — the intended long-term main
  // source, registered `probation` and last so the default capability chains are
  // unchanged. `VENDOR_PRIORITY=biying` (or `biying,fuyao`) is the explicit
  // opt-in; the licence sits in the request path, so it comes from BY_API_KEY.
  biyingDailyEndpoint,
  biyingStoppriceEndpoint,
  biyingTicksEndpoint,
  biyingQuoteEndpoint,
  biyingUniverseEndpoint,
  // Ninth batch (2026-12-06): Biying minute bars, five-level book and index
  // history. The minute endpoint declares `cn.equity.minute_bars` (Sina) as its
  // fallback, so with a licence it heads `equity.minute_bars.cn` and the
  // certified Sina feed remains the spare; without a key the vendor is excluded
  // and Sina is the primary exactly as before. Depth and index history are the
  // first members of two new capabilities (`quote.depth.cn`, `index.daily.cn`)
  // and declare no fallbacks (there is no other registered source to name).
  biyingMinuteBarsEndpoint,
  biyingDepthEndpoint,
  biyingIndexDailyEndpoint,
  // Tenth batch (2026-12-06): Biying涨跌股池 and板块列表/明细 — the first
  // members of two new capabilities (`equity.pool.cn`, `equity.sector.cn`).
  // Both declare no fallbacks: no other registered source serves those
  // capabilities yet, and the default chains elsewhere are unchanged.
  biyingPoolsEndpoint,
  biyingLhbEndpoint,
  ...biyingLhbRankEndpoints,
  ...biyingExtendedBarsEndpoints,
  biyingMoneyflowEndpoint,
  biyingRealtimeEndpoint,
  ...biyingBseEndpoints,
  ...biyingIndicatorEndpoints,
  ...biyingFundamentalEndpoints,
  biyingTipsEndpoint,
  biyingNewListingsEndpoint,
  biyingSectorsEndpoint,
  // Eleventh batch (2026-12-06): Biying multi-symbol realtime snapshot — the
  // first member of `quote.batch.cn`. One upstream request carries 1–20 bare
  // codes (the licence bills the batch as one call); no fallbacks are declared
  // because no second batch source exists, and a fake fallback would silently
  // split one request into N single-symbol calls.
  biyingBatchQuoteEndpoint,
  // Twelfth batch (2026-12-06): Biying realtime index snapshot — the second
  // member of `index.quote.cn` alongside Tencent and, unlike every other Biying
  // endpoint, one that deliberately heads its capability when licensed: it
  // declares `fallbacks: ["cn.index.quote.tencent"]`, so the richer feed (print
  // clock, volume, turnover) is the chain's primary with the certified Tencent
  // line as its declared spare. Without `BY_API_KEY` the vendor is excluded at
  // resolution and the chain is exactly the Tencent-only chain it was before.
  biyingIndexQuoteEndpoint,
  // Thirteenth batch (2026-12-06): Biying 申万行业分类树 and 行业成分股 — the
  // first members of two new capabilities (`equity.industry.cn`,
  // `equity.industry.members.cn`). They feed the market-map backend through the
  // `db:sync-industries` script (stored in `instrument_industries`), not a
  // per-request live path; both are `probation` and declare no fallbacks.
  biyingIndustryTreeEndpoint,
  biyingIndustryMembersEndpoint,
  // Fourteenth batch (2026-12-07): Bijing whole-market realtime snapshot 鈥?the
  // single request that carries market capitalisation for every listed stock
  // (sz/lt). First member of quote.all.cn; consumed by the market map so
  // tiles can be sized by market cap instead of turnover. No fallbacks: no
  // other source answers the whole market in one call.
  biyingAllQuoteEndpoint,
];

/**
 * Built-in catalog with vendor/capability annotations applied.
 *
 * The annotation table lives in `../vendors.ts` on purpose: migrating a legacy
 * endpoint to a capability is a one-line diff per endpoint instead of editing
 * every endpoint file, and legacy endpoint-id calls keep working unchanged.
 */
export const builtinEndpoints: readonly EndpointDefinition[] = annotateEndpoints(builtinCatalog);

/**
 * Register the built-in catalog into a registry (process-wide by default).
 *
 * Idempotent: only ids not yet present are registered, so importing the API
 * layer twice (tests, HMR) does not hit the duplicate-id guard.
 */
export function registerBuiltinEndpoints(
  registry: EndpointRegistry = endpointRegistry,
): readonly EndpointDefinition[] {
  const missing = builtinEndpoints.filter((definition) => !registry.has(definition.id));
  if (missing.length === 0) return [];
  return registry.registerAll(missing);
}
