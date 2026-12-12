import type { ChatMessage, CompletionRequest, Model, StreamEvent, StreamFn, Usage } from "../types";

export const MOCK_MODEL: Model = {
  provider: "epoch",
  id: "epoch-demo",
  label: "Epoch Demo",
  contextWindow: 32_000,
  maxTokens: 2_048,
};

export interface MockProviderOptions {
  symbols?: string[];
  /** Map user language (e.g. 茅台) to a symbol. */
  aliases?: Record<string, string>;
  defaultMarket?: string;
  /** Delay between streamed chunks. 0 makes tests deterministic and instant. */
  delayMs?: number;
}

const DEFAULT_SYMBOLS = [
  "600519.SH",
  "300750.SZ",
  "601318.SH",
  "000858.SZ",
  "000001.SH",
  "510300.SH",
  "AAPL",
  "MSFT",
  "NVDA",
  "AMZN",
  "GOOGL",
  "META",
  "TSLA",
  "AMD",
  "AVGO",
  "JPM",
  "XOM",
  "LLY",
  "SPY",
  "QQQ",
  "SPX",
  "0700.HK",
  "9988.HK",
  "BTC-USD",
  "ETH-USD",
];

const MARKET_DEFAULT_SYMBOL: Record<string, string> = {
  cn: "600519.SH",
  us: "AAPL",
  hk: "0700.HK",
  crypto: "BTC-USD",
};

interface PlannedCall {
  name: string;
  args: Record<string, unknown>;
}

/**
 * Deterministic stand-in for a real model.
 *
 * It plans one or more tool calls from the user's text, then turns the tool
 * results into a short analyst answer. This keeps the whole harness (including
 * streaming, tools and SSE) runnable without an API key.
 */
export function createMockProvider(options: MockProviderOptions = {}): StreamFn {
  const symbols = options.symbols ?? DEFAULT_SYMBOLS;
  const aliases = options.aliases ?? {};
  const defaultMarket = options.defaultMarket ?? "cn";
  const delayMs = options.delayMs ?? 8;
  let callCounter = 0;

  return async function* stream(request: CompletionRequest): AsyncGenerator<StreamEvent> {
    const last = request.messages[request.messages.length - 1];
    const lastUser = findLast(request.messages, (message) => message.role === "user");

    if (!lastUser) {
      yield* streamText(
        "Ask me about a ticker, the market, a technical setup, or a backtest.",
        delayMs,
      );
      return;
    }

    if (last?.role === "tool") {
      const toolResults = collectToolResults(request.messages);
      const text = composeAnswer(toolResults);
      yield* streamText(text, delayMs);
      return;
    }

    if (last?.role === "assistant") {
      yield* streamText("I have the results. Ask a follow-up or start a new analysis.", delayMs);
      return;
    }

    const userText = lastUser.content;
    const market = detectMarket(userText, defaultMarket);
    const planned = planCalls(
      userText,
      symbols,
      aliases,
      request.tools.map((tool) => tool.name),
      market,
    );

    if (planned.length === 0 || request.tools.length === 0) {
      yield* streamText(
        "I could not map that request to a market tool. Try a ticker (AAPL), a backtest, or a market briefing.",
        delayMs,
      );
      return;
    }

    const inputChars = request.messages.reduce(
      (total, message) => total + message.content.length,
      0,
    );

    for (const call of planned) {
      const id = `mock_call_${++callCounter}`;
      const serialized = JSON.stringify(call.args);
      const split = Math.max(1, Math.floor(serialized.length / 2));

      yield { type: "tool_call_start", index: callCounter, id, name: call.name };
      if (delayMs > 0) await sleep(delayMs);
      yield {
        type: "tool_call_delta",
        index: callCounter,
        argumentsDelta: serialized.slice(0, split),
      };
      if (delayMs > 0) await sleep(delayMs);
      yield {
        type: "tool_call_delta",
        index: callCounter,
        argumentsDelta: serialized.slice(split),
      };
      yield { type: "tool_call_end", index: callCounter, arguments: serialized };
    }

    yield {
      type: "done",
      stopReason: "toolUse",
      usage: {
        input: Math.ceil(inputChars / 4),
        output: 0,
        totalTokens: Math.ceil(inputChars / 4),
      },
    };
  };
}

function planCalls(
  text: string,
  symbols: string[],
  aliases: Record<string, string>,
  toolNames: string[],
  market: string,
): PlannedCall[] {
  const upper = text.toUpperCase();
  const mentioned = symbols.filter((symbol) => upper.includes(symbol));
  for (const [alias, symbol] of Object.entries(aliases)) {
    if (text.includes(alias) && !mentioned.includes(symbol)) mentioned.push(symbol);
  }
  const uniqueMentioned = [...new Set(mentioned)].slice(0, 3);
  const lower = text.toLowerCase();
  const has = (name: string) => toolNames.includes(name);
  const fallbackSymbol = MARKET_DEFAULT_SYMBOL[market] ?? "600519.SH";

  if (has("run_backtest") && /backtest|回测|策略回测/.test(lower)) {
    const period = text.match(/(\d{1,3})\s*[/ ]\s*(\d{1,3})/);
    return [
      {
        name: "run_backtest",
        args: {
          symbol: uniqueMentioned[0] ?? fallbackSymbol,
          fast: period ? Number(period[1]) : 20,
          slow: period ? Number(period[2]) : 50,
        },
      },
    ];
  }

  if (has("get_indicators") && /indicator|rsi|macd|sma|technical|指标|技术面/.test(lower)) {
    return [
      {
        name: "get_indicators",
        args: { symbol: uniqueMentioned[0] ?? fallbackSymbol, interval: "1d" },
      },
    ];
  }

  if (has("compare_instruments") && /compare|对比/.test(lower) && uniqueMentioned.length >= 2) {
    return [{ name: "compare_instruments", args: { symbols: uniqueMentioned.slice(0, 3) } }];
  }

  if (uniqueMentioned.length >= 2 && has("get_instrument")) {
    return uniqueMentioned.map((symbol) => ({ name: "get_instrument", args: { symbol } }));
  }

  if (uniqueMentioned.length === 1 && has("get_instrument")) {
    return [{ name: "get_instrument", args: { symbol: uniqueMentioned[0] } }];
  }

  if (has("get_watchlist") && /watchlist|自选/.test(lower)) {
    return [{ name: "get_watchlist", args: { market } }];
  }

  if (has("get_market_overview")) {
    return [{ name: "get_market_overview", args: { market } }];
  }

  return [];
}

function detectMarket(text: string, fallback: string): string {
  if (/港股|香港|恒生|\.HK\b/i.test(text)) return "hk";
  if (/美股|纳斯达克|标普|道琼斯|\bUS\b/i.test(text)) return "us";
  if (/加密|比特币|以太|BTC|ETH/i.test(text)) return "crypto";
  if (/A\s*股|沪深|沪市|深市|创业板|科创板|北交所|上证|深证/i.test(text)) return "cn";
  return fallback;
}

function collectToolResults(messages: ChatMessage[]): Array<{ name: string; content: string }> {
  const results: Array<{ name: string; content: string }> = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) break;
    if (message.role === "user") break;
    if (message.role === "tool") {
      results.unshift({ name: message.name, content: message.content });
    }
  }
  return results;
}

function composeAnswer(results: Array<{ name: string; content: string }>): string {
  if (results.length === 0) return "The tool returned no data.";

  const sections: string[] = [];
  for (const result of results) {
    const value = parseJson(result.content);
    if (Object.keys(value).length === 0) {
      sections.push(truncate(result.content, 600));
      continue;
    }
    switch (result.name) {
      case "get_market_overview":
        sections.push(describeOverview(value));
        break;
      case "get_instrument":
        sections.push(describeInstrument(value));
        break;
      case "get_indicators":
        sections.push(describeIndicators(value));
        break;
      case "run_backtest":
        sections.push(describeBacktest(value));
        break;
      case "search_instruments":
        sections.push(describeSearch(value));
        break;
      case "get_watchlist":
        sections.push(describeWatchlist(value));
        break;
      default:
        sections.push(truncate(result.content, 600));
    }
  }

  sections.push("_Synthetic demo data. Hypothetical results, not investment advice._");
  return sections.join("\n\n");
}

function describeOverview(value: Record<string, unknown>): string {
  const indices = Array.isArray(value.indices) ? value.indices : [];
  const indexLines = indices
    .map((item) => {
      const row = asRecord(item);
      return `- **${String(row.symbol)}** ${formatNumber(row.price)} (${formatPercent(row.changePercent)})`;
    })
    .join("\n");

  const breadth = asRecord(value.breadth);
  const movers = asRecord(value.movers);
  const gainers = Array.isArray(movers.gainers) ? movers.gainers.slice(0, 3) : [];
  const losers = Array.isArray(movers.losers) ? movers.losers.slice(0, 3) : [];

  return [
    `**Market pulse** — ${String(asRecord(value.session).label ?? "session")}.`,
    indexLines,
    `Breadth: ${String(breadth.advancing ?? 0)} advancing vs ${String(
      breadth.declining ?? 0,
    )} declining (A/D ${Number(breadth.advanceDeclineRatio ?? 0).toFixed(2)}).`,
    gainers.length
      ? `Leaders: ${gainers
          .map(
            (item) =>
              `${String(asRecord(item).symbol)} ${formatPercent(asRecord(item).changePercent)}`,
          )
          .join(", ")}.`
      : "",
    losers.length
      ? `Laggards: ${losers
          .map(
            (item) =>
              `${String(asRecord(item).symbol)} ${formatPercent(asRecord(item).changePercent)}`,
          )
          .join(", ")}.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function describeInstrument(value: Record<string, unknown>): string {
  return [
    `**${String(value.symbol)}** — ${String(value.name)} (${String(value.exchange)}).`,
    `Last ${formatNumber(value.price)} ${String(value.currency)}, ${formatPercent(
      value.changePercent,
    )} on the day.`,
    `52-week range ${formatRange(value.fiftyTwoWeekRange)}. 30-day annualised volatility ${formatPercent(
      value.volatility30d,
    )}.`,
  ].join("\n");
}

function describeIndicators(value: Record<string, unknown>): string {
  const macd = asRecord(value.macd);
  return [
    `**${String(value.symbol)} technicals** (${String(value.interval)}).`,
    `Close ${formatNumber(value.close)}. SMA20 ${formatNumber(value.sma20)}, SMA50 ${formatNumber(
      value.sma50,
    )}, SMA200 ${formatNumber(value.sma200)}.`,
    `RSI14 ${formatNumber(value.rsi14)}. MACD histogram ${formatNumber(
      macd.histogram,
    )}. Trend: ${String(value.trend)}.`,
  ].join("\n");
}

function describeBacktest(value: Record<string, unknown>): string {
  const metrics = asRecord(value.metrics);
  return [
    `**Backtest: ${String(value.symbol)} — ${String(value.strategy)}.**`,
    `Total return ${formatPercent(metrics.totalReturn)}, CAGR ${formatPercent(
      metrics.cagr,
    )}, Sharpe ${formatNumber(metrics.sharpe)}, max drawdown ${formatPercent(
      metrics.maxDrawdown,
    )}.`,
    `${String(metrics.tradeCount)} fills, ${(Number(metrics.winRate) * 100).toFixed(
      1,
    )}% win rate, final equity ${formatNumber(value.finalEquity)}.`,
  ].join("\n");
}

function describeSearch(value: Record<string, unknown>): string {
  const results = Array.isArray(value.results) ? value.results : [];
  if (results.length === 0) return "No instruments matched that search.";
  return [
    "**Matching instruments**",
    ...results.map((item) => {
      const row = asRecord(item);
      return `- ${String(row.symbol)} — ${String(row.name)} (${formatPercent(row.changePercent)})`;
    }),
  ].join("\n");
}

function describeWatchlist(value: Record<string, unknown>): string {
  const symbols = Array.isArray(value.symbols) ? value.symbols : [];
  return [
    `**${String(value.name ?? "Featured")} watchlist**`,
    ...symbols.map((item) => {
      const row = asRecord(item);
      return `- ${String(row.symbol)} ${formatNumber(row.price)} (${formatPercent(row.changePercent)})`;
    }),
  ].join("\n");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseJson(text: string): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return {};
  }
}

function formatNumber(value: unknown): string {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return number.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function formatPercent(value: unknown): string {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return `${number >= 0 ? "+" : ""}${(number * 100).toFixed(2)}%`;
}

function formatRange(value: unknown): string {
  const range = Array.isArray(value) ? value : [];
  return `${formatNumber(range[0])} – ${formatNumber(range[1])}`;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

async function* streamText(text: string, delayMs: number): AsyncGenerator<StreamEvent> {
  const chunks = text.match(/[\s\S]{1,28}/g) ?? [text];
  for (const chunk of chunks) {
    if (delayMs > 0) await sleep(delayMs);
    yield { type: "text_delta", delta: chunk };
  }
  const output: Usage = {
    input: 0,
    output: Math.ceil(text.length / 4),
    totalTokens: Math.ceil(text.length / 4),
  };
  yield { type: "done", stopReason: "stop", usage: output };
}

function findLast<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item !== undefined && predicate(item)) return item;
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
