import { DEMO_UNIVERSE, type InstrumentDescriptorSeed } from "../market/catalog";
import type { MarketInstrumentSeed, MarketModule } from "./types";

const US_EXCHANGES = new Set(["NASDAQ", "NYSE", "NYSE Arca", "INDEX"]);

const US_HOLIDAYS = [
  // 2022
  "2022-01-17",
  "2022-02-21",
  "2022-04-15",
  "2022-05-30",
  "2022-06-20",
  "2022-07-04",
  "2022-09-05",
  "2022-11-24",
  "2022-12-26",
  // 2023
  "2023-01-02",
  "2023-01-16",
  "2023-02-20",
  "2023-04-07",
  "2023-05-29",
  "2023-06-19",
  "2023-07-04",
  "2023-09-04",
  "2023-11-23",
  "2023-12-25",
  // 2024
  "2024-01-01",
  "2024-01-15",
  "2024-02-19",
  "2024-03-29",
  "2024-05-27",
  "2024-06-19",
  "2024-07-04",
  "2024-09-02",
  "2024-11-28",
  "2024-12-25",
  // 2025
  "2025-01-01",
  "2025-01-20",
  "2025-02-17",
  "2025-04-18",
  "2025-05-26",
  "2025-06-19",
  "2025-07-04",
  "2025-09-01",
  "2025-11-27",
  "2025-12-25",
  // 2026
  "2026-01-01",
  "2026-01-19",
  "2026-02-16",
  "2026-04-03",
  "2026-05-25",
  "2026-06-19",
  "2026-07-03",
  "2026-09-07",
  "2026-11-26",
  "2026-12-25",
];

const toSeed = (seed: InstrumentDescriptorSeed): MarketInstrumentSeed => ({
  ...seed,
  market: "us",
  board: seed.assetClass === "index" ? "index" : seed.assetClass === "etf" ? "etf" : "main",
  lotSize: 1,
  priceLimitPct: null,
});

export const usMarket: MarketModule = {
  definition: {
    id: "us",
    name: "美国市场",
    shortName: "US",
    description: "NASDAQ、NYSE 与 NYSE Arca 的股票、ETF 与指数。",
    timezone: "America/New_York",
    currency: "USD",
    locale: "en-US",
    exchanges: [
      { code: "NASDAQ", name: "Nasdaq", suffix: "" },
      { code: "NYSE", name: "New York Stock Exchange", suffix: "" },
      { code: "NYSE Arca", name: "NYSE Arca", suffix: "" },
      { code: "INDEX", name: "US Index", suffix: "" },
    ],
    sessions: [{ start: "09:30", end: "16:00" }],
    holidays: US_HOLIDAYS,
    indexSymbols: ["SPX", "SPY", "QQQ"],
    benchmarkSymbol: "SPX",
    featuredSymbols: ["AAPL", "NVDA", "MSFT", "TSLA", "SPY", "QQQ"],
    lotSize: 1,
    tPlusOne: false,
    defaultPriceLimitPct: null,
    hourlyUtcMinutes: [810, 870, 930, 990, 1050, 1110, 1170],
    sortOrder: 1,
  },
  instruments: DEMO_UNIVERSE.filter((seed) => US_EXCHANGES.has(seed.exchange)).map(toSeed),
};
