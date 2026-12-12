import { DEMO_UNIVERSE, type InstrumentDescriptorSeed } from "../market/catalog";
import type { MarketInstrumentSeed, MarketModule } from "./types";

const toSeed = (seed: InstrumentDescriptorSeed): MarketInstrumentSeed => ({
  ...seed,
  market: "crypto",
  board: null,
  lotSize: 1,
  priceLimitPct: null,
});

const ETH: InstrumentDescriptorSeed = {
  symbol: "ETH-USD",
  name: "Ethereum",
  exchange: "CRYPTO",
  currency: "USD",
  assetClass: "crypto",
  sector: null,
  country: null,
  sharesOutstanding: 120_000_000,
  description: "Programmable smart-contract blockchain and its native asset, ether.",
  startPrice: 1_200,
  annualDrift: 0.3,
  annualVolatility: 0.7,
  baseVolume: 15_000_000_000,
  tradesWeekends: true,
};

const legacyBtc = DEMO_UNIVERSE.find((seed) => seed.symbol === "BTC-USD");

const HOURS = Array.from({ length: 24 }, (_, index) => index * 60);

export const cryptoMarket: MarketModule = {
  definition: {
    id: "crypto",
    name: "加密市场",
    shortName: "Crypto",
    description: "24/7 交易的数字资产。",
    timezone: "UTC",
    currency: "USD",
    locale: "en-US",
    exchanges: [{ code: "CRYPTO", name: "Crypto", suffix: "" }],
    sessions: [],
    holidays: [],
    indexSymbols: ["BTC-USD"],
    benchmarkSymbol: "BTC-USD",
    featuredSymbols: ["BTC-USD", "ETH-USD"],
    lotSize: 1,
    tPlusOne: false,
    defaultPriceLimitPct: null,
    hourlyUtcMinutes: HOURS,
    alwaysOpen: true,
    sortOrder: 3,
  },
  instruments: [...(legacyBtc ? [toSeed(legacyBtc)] : []), toSeed(ETH)],
};
