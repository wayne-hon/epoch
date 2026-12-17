import { ledgerCommand, ledgerName, memoryCommand } from "../capabilities";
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
      const text = composeAnswer(toolResults, /[\u4e00-\u9fff]/.test(lastUser.content));
      yield* streamText(text, delayMs);
      return;
    }

    if (last?.role === "assistant") {
      yield* streamText("I have the results. Ask a follow-up or start a new analysis.", delayMs);
      return;
    }

    const previous = request.messages.at(-2);
    const prior =
      previous?.role === "tool" && previous.name === "ask_user"
        ? request.messages.slice(0, -1).findLast((message) => message.role === "user")
        : undefined;
    const userText =
      prior && !memoryCommand(lastUser.content)
        ? `${prior.content} ${lastUser.content}`
        : lastUser.content;
    const market = detectMarket(userText, defaultMarket);
    const previousAnswer = request.messages.findLast(
      (message) => message.role === "assistant" && message.content.trim(),
    );
    const team = request.tools.find((t) => t.name === collaborationName);
    const goal = teamCommand.exec(userText.trim())?.[1];
    const planned: PlannedCall[] =
      team && goal
        ? [
            {
              name: collaborationName,
              args: Object.fromEntries(
                Object.keys(team.parameters.properties ?? {}).map((key) => [
                  key,
                  `${key}: ${goal.slice(0, 450)}`,
                ]),
              ),
            },
          ]
        : /^(保存报告|save report)$/i.test(lastUser.content.trim()) &&
            request.tools.some((tool) => tool.name === "save_report") &&
            previousAnswer
          ? [{ name: "save_report", args: { name: "research", content: previousAnswer.content } }]
          : planCalls(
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
  for (const ticker of upper.match(/\b(?:\d{6}\.(?:SH|SZ|BJ)|\d{4,5}\.HK|[A-Z]+-USD)\b/g) ?? [])
    if (!mentioned.includes(ticker)) mentioned.push(ticker);
  for (const [alias, symbol] of Object.entries(aliases)) {
    if (text.includes(alias) && !mentioned.includes(symbol)) mentioned.push(symbol);
  }
  const uniqueMentioned = [...new Set(mentioned)].slice(0, 3);
  const lower = text.toLowerCase();
  const has = (name: string) => toolNames.includes(name);
  if (ledgerCommand.test(text.trim()))
    return has(ledgerName) ? [{ name: ledgerName, args: {} }] : [];
  const fallbackSymbol = MARKET_DEFAULT_SYMBOL[market] ?? "600519.SH";
  if (/^(压缩上下文|compact context)$/i.test(text.trim()))
    return has("compact_context") ? [{ name: "compact_context", args: {} }] : [];
  const finding = /^(?:提炼知识|propose finding)[:：\s]+(.+)$/i.exec(text.trim());
  if (finding) {
    const [body = "", evidence = "", scope = ""] = finding[1]!
      .split(/[|｜]/)
      .map((part) => part.trim());
    return has("propose_finding")
      ? [{ name: "propose_finding", args: { title: body.slice(0, 42), body, evidence, scope } }]
      : [];
  }
  const lookup = /^(?:查知识库|知识库|search knowledge|library)[:：\s]+(.+)$/i.exec(text.trim());
  if (lookup)
    return has("search_knowledge")
      ? [{ name: "search_knowledge", args: { query: lookup[1]!.trim() } }]
      : [];
  const command = memoryCommand(text);
  if (command)
    return has("research_memory")
      ? [{ name: "research_memory", args: { action: command.action } }]
      : [];
  if (/团队审查|团队研究|多.?agent|team review/i.test(text))
    return has("team_review") ? [{ name: "team_review", args: { question: text } }] : [];
  if (
    !uniqueMentioned.length &&
    /短线环境|市场环境|市场风格|market regime/.test(lower) &&
    !/回测|backtest|竞价|auction/.test(lower)
  ) {
    const end = lower.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    const width = lower.match(/(?:每段|每窗|window)\s*(\d+)/)?.[1];
    return has("review_market_regime")
      ? [
          {
            name: "review_market_regime",
            args: {
              ...(end && { end }),
              ...(width && { window: Number(width) }),
              ...(/当时可知|as_known/.test(lower) && { timing: "as_known" }),
            },
          },
        ]
      : [];
  }
  if (
    !uniqueMentioned.length &&
    /接力|弱股修复|弱势反转|relay/.test(lower) &&
    /回测|验证|有效|优势|backtest|edge/.test(lower)
  ) {
    if (!has("backtest_relay") || /竞价|分时|题材|auction|intraday/.test(lower)) return [];
    const sessions = lower.match(/(\d+)\s*(?:个交易日|sessions)/)?.[1];
    const end = lower.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    return [
      {
        name: "backtest_relay",
        args: {
          ...(sessions && { sessions: Number(sessions) }),
          ...(end && { end }),
          ...(/当时可知|as_known/.test(lower) && { timing: "as_known" }),
        },
      },
    ];
  }
  const review = /^(?:复核量价|review factors)\s+([\w.-]+)$/i.exec(text.trim());
  if (review) {
    const symbol = review[1]!.toUpperCase();
    return ["get_candles", "get_indicators"]
      .filter(has)
      .map((name) => ({ name, args: { symbol, interval: "1d" } }));
  }
  if (
    /多因子|放量|突破前(?:20日)?(?:收盘)?高|行业宽度|量价异动|factor scan|volume surge|sector breadth/i.test(
      text,
    )
  ) {
    if (!has("discover_market")) return [];
    const ratio = lower.match(
      /(?:放量|量比|volume surge)\s*(?:至少|>=|at least)?\s*(\d+(?:\.\d+)?)\s*(?:倍|x)/,
    )?.[1];
    const loss = lower.match(/(?:回撤|drawdown)\s*(?:不超过|<=|at most)?\s*(\d+(?:\.\d+)?)%/)?.[1];
    const limit = lower.match(/(?:前|top)\s*(\d+)(?!\d|\s*日)/)?.[1];
    const minReturn = lower.match(
      /20\s*日(?:涨幅|涨跌幅|收益率)\s*(?:至少|>=|不低于)\s*(-?\d+(?:\.\d+)?)%/,
    )?.[1];
    const volume = /放量|volume surge/.test(lower);
    const breakout = /突破|breakout/.test(lower);
    return [
      {
        name: "discover_market",
        args: {
          market,
          rank: breakout
            ? "breakout"
            : /低回撤|low drawdown/.test(lower)
              ? "resilience"
              : volume
                ? "volume"
                : "relative",
          breakout,
          aboveAverage: /均线之上|站上|走强|above average/.test(lower),
          risingToday: /上涨|走强|rising/.test(lower),
          ...(ratio || volume ? { minVolumeRatio: ratio ? Number(ratio) : 1.5 } : {}),
          ...(minReturn ? { minReturn: Number(minReturn) / 100 } : {}),
          ...(loss ? { maxLoss: Number(loss) / 100 } : {}),
          ...(limit ? { limit: Number(limit) } : {}),
        },
      },
    ];
  }
  if (/筛选|选股|涨幅榜|跌幅榜|screen market|top gainers|top losers/i.test(text)) {
    const limit = lower.match(/(?:前|top\s*)(\d+)/)?.[1];
    const min = lower.match(/(?:至少|不低于|>=|at least)\s*(-?\d+(?:\.\d+)?)\s*%/)?.[1];
    return has("screen_market")
      ? [
          {
            name: "screen_market",
            args: {
              market,
              rank: /跌幅|losers/.test(lower)
                ? "losers"
                : /成交量|volume/.test(lower)
                  ? "volume"
                  : "gainers",
              limit: limit ? Number(limit) : 10,
              ...(min ? { minChange: Number(min) / 100 } : {}),
            },
          },
        ]
      : [];
  }
  if (has("get_candles") && /收盘价走势|close history/i.test(text)) {
    const symbol = text.match(/(?:收盘价走势|close history)\s*([\w.-]+)/i)?.[1];
    if (symbol) return [{ name: "get_candles", args: { symbol, interval: "1d", limit: 60 } }];
  }
  if (has("ask_user") && !uniqueMentioned.length && /backtest|回测|技术面|technical/.test(lower)) {
    const backtest = /backtest|回测/.test(lower);
    const zh = /[\u4e00-\u9fff]/.test(text);
    const action = zh
      ? backtest
        ? "回测"
        : "技术面分析"
      : backtest
        ? "Backtest"
        : "Technical analysis";
    const options = [...new Set([fallbackSymbol, ...symbols])].filter((symbol) =>
      market === "cn"
        ? /\.(SH|SZ|BJ)$/.test(symbol)
        : market === "hk"
          ? symbol.endsWith(".HK")
          : market === "crypto"
            ? symbol.includes("-")
            : /^[A-Z]+$/.test(symbol),
    );
    if (options.length < 2) return [];
    return [
      {
        name: "ask_user",
        args: {
          question: zh ? `${action}哪个标的？` : `${action}: which instrument?`,
          choices: options.slice(0, 3),
        },
      },
    ];
  }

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

function composeAnswer(results: Array<{ name: string; content: string }>, zh: boolean): string {
  if (results.length === 0) return "The tool returned no data.";

  const sections: string[] = [];
  for (const result of results) {
    const value = parseJson(result.content);
    if (Object.keys(value).length === 0) {
      sections.push(truncate(result.content, 600));
      continue;
    }
    switch (result.name) {
      case "search_knowledge": {
        const hits = Array.isArray(value.hits) ? value.hits.map(asRecord) : [];
        sections.push(
          hits.length
            ? hits
                .map(
                  (hit) =>
                    `[${String(hit.title).replace(/[[\]]/g, "")}](${hit.url}) · ${hit.version}`,
                )
                .join("\n\n")
            : "未找到相关知识 / No matching sources.",
        );
        break;
      }
      case collaborationName: {
        const rows = Array.isArray(value.members) ? value.members.map(asRecord) : [];
        sections.push(
          zh ? "**模拟协作汇总**" : "**Demo team summary**",
          ...rows.map((r) => `- ${r.name} · ${r.focus}: ${r.report || r.status}`),
        );
        break;
      }
      case "team_review":
        sections.push(`${value.status} · ${value.verdict}: ${value.reason}`);
        break;
      case "discover_market":
        sections.push(describeDiscovery(value, zh));
        break;
      case "get_candles":
        sections.push(
          `**${value.symbol}** · ${value.from} → ${value.to} · ${value.bars} bars · ${formatPercent(value.changePercent)}`,
        );
        break;
      case "screen_market":
        sections.push(
          `${value.source} · ${value.date || "N/A"} · ${value.matched} / ${value.eligible}`,
        );
        break;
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
      case "review_market_regime": {
        sections.push(
          zh
            ? "短线环境 · 开盘至收盘价格观察，非交易收益"
            : "Market environment · price observations only",
        );
        for (const period of [value.previous, value.recent].map(asRecord)) {
          if (!period.from) continue;
          sections.push(
            `${period.from} → ${period.to} · ${period.paired}/${asRecord(value.config).window} · ${zh ? "强组减平组" : "Strong vs flat"} ${period.strongSpread == null ? "—" : formatPercent(period.strongSpread)} · ${zh ? "弱组减平组" : "Weak vs flat"} ${period.weakSpread == null ? "—" : formatPercent(period.weakSpread)}`,
          );
        }
        if (!value.shift)
          sections.push(
            zh ? "配对日不完整，无法判断环境变化。" : "Incomplete samples; no shift inferred.",
          );
        break;
      }
      case "backtest_relay": {
        const h = asRecord(value.holdout);
        sections.push(
          zh
            ? `接力回测 · ${value.status} · 日线模拟，非完整时点验证`
            : `Relay · ${value.status} · daily proxy, not PIT`,
        );
        if (h.from) sections.push(`${h.from} → ${h.to} · ${h.matched}/${h.scheduled}`);
        if (value.status === "insufficient_data")
          sections.push(zh ? "数据不足，不作收益判断。" : "Insufficient data.");
        else if (Array.isArray(h.groups))
          for (const g of h.groups.map(asRecord))
            sections.push(
              `${g.group} · net ${g.net == null ? "—" : formatPercent(g.net)} · open ${g.open}`,
            );
        break;
      }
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

function describeDiscovery(data: Record<string, unknown>, zh: boolean) {
  const rows = Array.isArray(data.rows) ? data.rows.map(asRecord) : [];
  const group = Array.isArray(data.groups) ? asRecord(data.groups[0]) : {};
  const header = `**${data.from || "—"} → ${data.to || "—"}** · ${zh ? "可比样本" : "Aligned"} ${data.eligible}/${data.total} · ${zh ? "命中" : "Matches"} ${data.matched}`;
  if (!data.eligible)
    return (
      header +
      (zh
        ? "\n\n缺少日期一致的 21 根有效日线，无法判断强弱。"
        : "\n\nNo comparable 21-bar window. Evidence is insufficient.")
    );
  if (!rows.length)
    return (
      header +
      (zh
        ? "\n\n没有标的同时满足条件。可逐项放宽条件再比对。"
        : "\n\nNo match. Relax one condition at a time.")
    );
  const lines = [header];
  for (const row of rows.slice(0, 3)) {
    const risk =
      Number(row.return5) < 0
        ? zh
          ? "近 5 日走弱"
          : "negative 5-session return"
        : Number(row.breakoutGap) <= 0
          ? zh
            ? "未突破前 20 日收盘高点"
            : "below or at prior closing high"
          : zh
            ? "突破能否持续仍需验证"
            : "breakout persistence untested";
    lines.push(
      `- **${row.symbol}** · ${formatNumber(row.volumeRatio)}× · 20D ${formatPercent(row.return20)} · ${zh ? "最大回撤" : "MDD"} ${formatPercent(row.drawdown)} — ${risk}`,
    );
  }
  if (group.sector)
    lines.push(
      zh
        ? `命中数最多的行业：${group.sector}（${group.hits}/${group.size}）。当日上涨占比 ${(Number(group.breadth) * 100).toFixed(1)}%，命中数不代表行业整体强弱。`
        : `Most matches: ${group.sector} (${group.hits}/${group.size}). Advancing: ${(Number(group.breadth) * 100).toFixed(1)}%. Counts depend on group size.`,
    );
  return lines.join("\n\n");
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

import { collaborationName, teamCommand } from "../capabilities";
