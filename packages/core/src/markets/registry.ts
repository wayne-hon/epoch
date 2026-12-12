import { cnMarket } from "./cn";
import { cryptoMarket } from "./crypto";
import { hkMarket } from "./hk";
import { marketSessionStatus } from "./session";
import type {
  MarketDefinition,
  MarketInstrumentSeed,
  MarketModule,
  MarketSessionStatus,
} from "./types";
import { usMarket } from "./us";

/**
 * Market registry.
 *
 * A market module bundles its exchange metadata, trading calendar, session
 * windows, rules and instrument catalog. Import a new market by implementing
 * `MarketModule` and registering it here; API and UI read the list dynamically.
 */
export class MarketRegistry {
  private readonly modules = new Map<string, MarketModule>();

  register(module: MarketModule): this {
    if (this.modules.has(module.definition.id)) {
      throw new Error(`Market "${module.definition.id}" is already registered`);
    }
    this.modules.set(module.definition.id, module);
    return this;
  }

  get(id: string): MarketModule | undefined {
    return this.modules.get(id);
  }

  require(id: string): MarketModule {
    const module = this.get(id);
    if (!module) throw new Error(`Unknown market "${id}"`);
    return module;
  }

  has(id: string): boolean {
    return this.modules.has(id);
  }

  list(): MarketModule[] {
    return [...this.modules.values()].sort(
      (a, b) => a.definition.sortOrder - b.definition.sortOrder,
    );
  }

  definitions(): MarketDefinition[] {
    return this.list().map((module) => module.definition);
  }

  instruments(market?: string): MarketInstrumentSeed[] {
    if (market) return [...this.require(market).instruments];
    return this.list().flatMap((module) => [...module.instruments]);
  }

  symbols(market?: string): string[] {
    return this.instruments(market).map((instrument) => instrument.symbol);
  }

  findInstrument(symbol: string): MarketInstrumentSeed | undefined {
    for (const module of this.modules.values()) {
      const found = module.instruments.find((instrument) => instrument.symbol === symbol);
      if (found) return found;
    }
    return undefined;
  }

  sessionStatus(id: string, now = new Date()): MarketSessionStatus {
    return marketSessionStatus(now, this.require(id).definition);
  }

  get defaultMarket(): string {
    return this.list()[0]?.definition.id ?? "cn";
  }
}

export const marketRegistry = new MarketRegistry()
  .register(cnMarket)
  .register(usMarket)
  .register(hkMarket)
  .register(cryptoMarket);

/** All demo instruments, across every registered market. */
export const DEMO_UNIVERSE: readonly MarketInstrumentSeed[] = marketRegistry.instruments();
export const SYMBOLS = marketRegistry.symbols();

export function getMarketDefinition(id: string): MarketDefinition {
  return marketRegistry.require(id).definition;
}

export function getMarketSessionStatus(id: string, now = new Date()): MarketSessionStatus {
  return marketRegistry.sessionStatus(id, now);
}

export function isMarketId(value: string): boolean {
  return marketRegistry.has(value);
}
