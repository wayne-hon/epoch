/**
 * `@epoch/core` — the isomorphic heart of Epoch.
 *
 * Pure domain logic only: schemas, indicators, market-data abstractions and the
 * backtesting engine. No I/O, no framework imports, safe in Node, the browser,
 * edge workers and tests.
 */

export * from "./automations";
export * from "./backtest";
export * from "./daily";
export * from "./indicators";
export * from "./market";
export * from "./research";
export * from "./schemas";
export * from "./team";
export * from "./utils/format";
export * from "./utils/math";
export * from "./utils/time";
