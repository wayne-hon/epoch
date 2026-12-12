import { registerAgentRoutes } from "./agent";
import { registerAnalyticsRoutes } from "./analytics";
import { registerAuditRoutes } from "./audit";
import { registerBacktestRoutes } from "./backtests";
import { registerDailyRoutes } from "./daily";
import { registerDatasourceRoutes } from "./datasource";
import { registerDatasourceConsoleRoutes } from "./datasource-console";
import { registerHealthRoutes } from "./health";
import { registerInstrumentRoutes } from "./instruments";
import { registerJobsRoutes } from "./jobs";
import { registerMarketRoutes } from "./market";
import { registerMcpRoutes } from "./mcp";
import { registerPackRoutes } from "./packs";
import { registerPaperRoutes } from "./paper";
import { registerPortfolioRoutes } from "./portfolio";
import { registerQuoteRoutes } from "./quotes";
import { registerRegistryRoutes } from "./registry";
import { registerResearchRoutes } from "./research";
import { registerRiskRoutes } from "./risk";
import { registerScreenerRoutes } from "./screener";
import { registerStrategyRoutes } from "./strategy";
import { registerSystemConfigRoutes } from "./system-config";
import type { ApiApp, Schema } from "./types";
import { registerWatchlistRoutes } from "./watchlists";

/**
 * Single place that defines the HTTP surface order.
 *
 * Rules:
 * 1. Literal paths must be registered before parametric ones (`/market/overview`
 *    before `/instruments/{symbol}` style collisions).
 * 2. Each domain exposes `register*Routes` and returns the extended app, so the
 *    RPC type keeps accumulating without `as` casts.
 * 3. Adding a domain is one import + one call; `app.ts` stays wiring-only.
 */
export function registerApiRoutes<S extends Schema, B extends string>(app: ApiApp<S, B>) {
  const withHealth = registerHealthRoutes(app);
  const withDaily = registerDailyRoutes(withHealth);
  const withPaper = registerPaperRoutes(withDaily);
  const withPortfolio = registerPortfolioRoutes(withPaper);
  const withInstruments = registerInstrumentRoutes(withPortfolio);
  // `/api/v1/quotes` is a sibling of the instrument routes (same "instruments"
  // tag) but a literal path, so it is registered before any parametric path can
  // shadow it.
  const withQuotes = registerQuoteRoutes(withInstruments);
  const withMarket = registerMarketRoutes(withQuotes);
  // The screener is a sibling of the market routes (it reads the same whole-market
  // snapshot through the interface layer) and adds no middleware ordering
  // constraints, so it sits right after them.
  const withScreener = registerScreenerRoutes(withMarket);
  const withBacktests = registerBacktestRoutes(withScreener);
  const withResearch = registerResearchRoutes(withBacktests);
  // Registry + strategy routes live under `/api/v1/research/*`, so they are
  // registered after the research module installed its auth middleware: Hono
  // runs handlers in registration order, and only middleware registered first
  // can gate them.
  const withRegistry = registerRegistryRoutes(withResearch);
  const withStrategy = registerStrategyRoutes(withRegistry);
  const withAudit = registerAuditRoutes(withStrategy);
  const withRisk = registerRiskRoutes(withAudit);
  const withWatchlists = registerWatchlistRoutes(withRisk);
  const withPacks = registerPackRoutes(withWatchlists);
  const withDatasource = registerDatasourceRoutes(withPacks);
  // Scheduled data jobs: control plane only (read ledger + manual trigger).
  const withConsole = registerDatasourceConsoleRoutes(withDatasource);
  const withSystemConfig = registerSystemConfigRoutes(withConsole);
  const withJobs = registerJobsRoutes(withSystemConfig);
  const withAnalytics = registerAnalyticsRoutes(withJobs);
  const withAgent = registerAgentRoutes(withAnalytics);
  // The MCP endpoint is a JSON-RPC transport, not a REST resource: it is
  // registered last so its literal path can never shadow a domain route, and
  // its internal dispatcher sees the fully composed app at request time.
  return registerMcpRoutes(withAgent);
}
