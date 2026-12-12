import type { Locale } from "./i18n";

/**
 * Bilingual text for the generated OpenAPI document.
 *
 * English is the source language: operation summaries/descriptions live on the
 * route contracts themselves, so an untranslated operation automatically keeps
 * its English text. This module only carries the Chinese overlay, plus the
 * English/Chinese info and tag copy used to build the document.
 *
 * The overlay is keyed by `operationId` (not by path/method), so moving a route
 * or renaming its path does not invalidate the translation; a renamed
 * `operationId` simply falls back to English until the entry is renamed too.
 * `docs/subsystems/api-i18n.md` documents the maintenance rule.
 */
export interface OperationText {
  summary: string;
  description?: string;
}

export interface OpenApiText {
  title: string;
  description: string;
  tags: Record<string, string>;
  operations: Record<string, OperationText>;
}

/** Sidebar order; the document lists tags in this order. */
export const OPENAPI_TAG_ORDER = [
  "system",
  "market",
  "screener",
  "instruments",
  "research",
  "backtests",
  "portfolio",
  "paper",
  "risk",
  "analytics",
  "watchlists",
  "audit",
  "packs",
  "datasource",
  "agent",
] as const;

export const OPENAPI_EN: OpenApiText = {
  title: "Epoch API",
  description: "Market data, analysis primitives and backtesting for the Epoch platform.",
  tags: {
    system: "Health and dependency checks.",
    market: "Market modules, session state, dashboards and board statistics.",
    screener: "Whole-market stock screening with a closed filter field/operator whitelist.",
    instruments: "Instrument profiles, quotes, candles, indicators and intraday data.",
    research: "Hypotheses, experiments, validation, snapshots and strategy lifecycle.",
    backtests: "Long-only SMA crossover backtests over stored history.",
    portfolio: "Book portfolio snapshots.",
    paper: "Paper-trading accounts, NAV series, fills and gate verdicts.",
    risk: "Kill switch, hard limits and pre-trade risk checks.",
    analytics: "Attribution and alpha-decay analytics for paper accounts.",
    watchlists: "Featured and per-user watchlists.",
    audit: "Append-only audit log.",
    packs: "Downloadable reproducible data packs.",
    datasource: "Datasource interface registry, catalog and probes.",
    agent: "Research-agent sessions, usage and the adversarial research team.",
  },
  // English is the source language, so there is no overlay to apply.
  operations: {},
};

export const OPENAPI_ZH: OpenApiText = {
  title: "Epoch API 接口文档",
  description: "Epoch 平台的市场数据、分析原语与回测 API。",
  tags: {
    system: "健康检查与依赖状态。",
    market: "市场模块、交易时段、看板与涨跌停板统计。",
    screener: "全市场选股：字段与算子均为封闭白名单的筛选引擎。",
    instruments: "标的档案、行情、K 线、指标与盘中数据。",
    research: "假设、实验、验证、数据快照与策略生命周期。",
    backtests: "基于历史库的只做多 SMA 交叉回测。",
    portfolio: "账簿组合快照。",
    paper: "模拟交易账户、净值序列、成交与闸门结论。",
    risk: "Kill Switch、硬性限额与交易前风险检查。",
    analytics: "模拟账户的归因与 Alpha 衰减分析。",
    watchlists: "精选与用户自选列表。",
    audit: "只追加的审计日志。",
    packs: "可下载的可复现数据包。",
    datasource: "数据源接口注册表、目录与探针。",
    agent: "研究 Agent 会话、用量与对抗式研究团队。",
  },
  operations: {
    getHealth: {
      summary: "存活状态与依赖健康检查",
    },
    getDailyReview: {
      summary: "读取某个交易日的复盘",
    },
    upsertDailyReview: {
      summary: "创建或更新某个交易日的复盘",
    },
    listDailyReviewHistory: {
      summary: "当前用户最近的复盘（含系统共享记录）",
    },
    createPaperAccount: {
      summary: "为策略创建模拟交易账户",
      description:
        "登记 GATE 02 所评估的账簿：跟踪哪个策略，以及锚定 `pnlPct` 的初始资金。账户初始净值序列为空；通过 `POST /accounts/{id}/nav` 逐交易日补齐。",
    },
    upsertPaperNav: {
      summary: "写入（或修正）单日净值观测",
      description:
        "`(accountId, date)` 是键：同一交易日再次提交会替换当日快照（修正收盘价或调整估值），而不是追加重复行，因此每个账户每天只有一行。`cash` 默认为 0，`positionsValue` 默认为 `nav - cash`；省略时 `pnlPct` 按 `nav / initialCapital - 1` 计算。",
    },
    appendPaperFill: {
      summary: "追加一笔模拟成交",
      description:
        "成交是只追加的执行证据：`notional` 默认取 `qty × price`（实际名义金额不同时请显式传入），`fee` 记录佣金与滑点。闸门用它们证明策略确实成交，并度量换手率。",
    },
    derivePaperPortfolio: {
      summary: "从账户成交流水推导组合快照",
      description:
        '把截至 `asOf` 的成交回放为持仓与现金，用已存储的日收盘价为持仓估值，并把结果 upsert 为账簿 `paper:<accountId>`（可用 `name` 覆盖）。`pricing` 默认为 `"asof"`：估值取 as-of 截止时**已到达**的最新收盘（`ts` 与 `ingestedAt` 均不晚于当日收盘，与 `getCandles({ asOf })` 规则一致），响应中的 `pit` 报告当天是否冻结了 `data_snapshot` 以及有多少根日线延迟摄入——任一项失败都会使本次运行成为非 PIT，并在 `warnings` 中说明。`pricing: "latest"` 保留 PIT 之前的估值（不看摄入时间的最新日线）用于对比，且不返回 `pit`。卖出数量大于持仓时该笔成交被跳过并作为错误报告（不支持做空）；没有存储收盘价的标的保留持股数，但不计市值与权重，净值只计入已知市值。`(asOf, name)` 是键：新的一天返回 201，同日重新推导会替换并返回 200，因此重试是安全的。',
    },
    applyPaperGate: {
      summary: "评估 GATE 02/03 并保存结论（可选晋级）",
      description:
        "根据账户已存储的证据重新计算闸门（`evaluatePaperGate`），把结论持久化到 `strategy_gates`，并写入 `paper.gate` 审计条目。`gate` 默认为 `paper`（GATE 02）；`small_capital` 评估 GATE 03。仅当结论为通过时，`applyTransition: true` 才会推进被跟踪策略：GATE 02 执行 `probation → active`，GATE 03 执行 `active → weighted`。失败/待定的结论会被保存但绝不降级；从其他状态发起晋级会被 422 拒绝，结论仍作为证据保留。同一 UTC 日重复评估同一闸门会就地替换当日记录（记录 id 稳定），因此重试不会产生分叉台账。",
    },
    getPaperAccountDetail: {
      summary: "模拟账户详情：近期净值、成交与 GATE 02/03 结论",
      description:
        "返回账户以及最近 60 个日净值观测（由旧到新）、该窗口内的成交，并仅用这些行重新计算两个闸门的评估结果。历史不足时报告为 `pending`（绝不会是 `failed`），因此短序列不会被误判为拒绝。",
    },
    listPortfolioSnapshots: {
      summary: "列出组合快照（最新在前）",
    },
    upsertPortfolioSnapshot: {
      summary: "写入（或修正）某账簿单日组合快照",
      description:
        '`(asOf, name)` 是自然键：同一交易日重新提交会替换该快照（修正收盘或调整持仓）并返回 200；新的一天返回 201。`asOf` 默认为今天，`name` 默认为 "main"，`cash` 默认为 0。`positions` 必填——不说明账簿持仓的快照不能作为组合证据。',
    },
    getLatestPortfolioSnapshot: {
      summary: "最新组合快照，可按账簿名筛选",
      description:
        "返回 `asOf` 最大的快照（同日取最新写入）。不传 `name` 时回答“本存储中最新组合证据是什么”，覆盖所有账簿。404 表示尚无快照——此时研究团队以 `existingPortfolio = null` 运行，且不得编造权重。",
    },
    listQuotes: {
      summary: "批量实时快照（1–20 个 A 股代码，一次上游请求）",
      description:
        '来自接口层能力 `quote.batch.cn`（当前为必盈 `cn.quote.batch_biying`，`/hsrl/ssjy_more`）的实时快照：`symbols` 是逗号分隔的 1–20 个 A 股代码，整个批次是**一次上游请求**，接口层缓存 1 秒，因此页面同时轮询多只标的不会成倍放大流量。`data.quotes` 含 `symbol`、`price`、`prevClose`、`change`、`changePercent`（比率）、`open`/`high`/`low`（厂商无有效值时省略）、以股为单位的 `volume`、以元为单位的 `amount`，以及 `time`（厂商快照时钟，ISO-8601、`+08:00` 偏移）；顺序与请求的代码一致。`data.asOf` 是本响应封装的组装时间，`data.skipped` 统计厂商没有返回行情的代码数（如指数代码）。超过 20 个代码、空列表或非 A 股代码返回 400；缺少 `BY_API_KEY` 或上游失败返回 200 + `status: "unavailable"` 与说明（绝不 5xx）。响应带 `Cache-Control: no-store`：新鲜度契约是接口层 1 秒缓存，而不是浏览器缓存。',
    },
    listIndexQuotes: {
      summary: "指数实时快照（1–10 个 A 股指数代码）",
      description:
        '来自接口层能力 `index.quote.cn` 的指数实时快照：`symbols` 是逗号分隔的 1–10 个指数代码（如 `000001.SH,399001.SZ,399006.SZ`），指数必须带交易所后缀（裸 6 位在沪深之间歧义，按 400 拒绝）。该能力**没有批量上游**：路由对每个代码各发一次接口调用（有 licence 时主源为必盈 `cn.index.quote_biying`、2 秒 TTL；声明的备用源是已认证的腾讯行），因此 10 个代码就是 10 次接口调用。`data.quotes` 含 `symbol`、`price`、`prevClose`、`change`、`changePercent`（比率）、`open`/`high`/`low`、以股为单位的 `volume`、以元为单位的 `amount`，以及**当来源带打印时钟时**的 `time`（ISO-8601、`+08:00` 偏移）——没有 `time` 的行是缓存快照，不应当作实时打印。`data.asOf` 取已返回行中最新的打印时钟，只有全部行都没有时钟时才退回响应组装时间；`data.skipped` 统计未能取到行情的代码数。全部失败返回 200 + `status: "unavailable"` 与说明（绝不 5xx）。响应带 `Cache-Control: no-store`：新鲜度由接口层 2 秒缓存负责。',
    },
    listInstrumentCatalog: {
      summary: "无行情的标的目录（基金 / 期货等）",
      description:
        "按 market / assetClass / 关键词分页查询标的目录，不附带行情：基金与期货没有 candle 驱动的 summary，用该接口浏览。返回 total 与当前页 instruments（symbol/name/market/exchange/currency/assetClass/board）。list 与 catalog 分开，避免把 3 万只基金混进默认列表。",
    },
    listInstruments: {
      summary: "列出已跟踪标的及最新行情",
    },
    getInstrument: {
      summary: "标的档案、行情与滚动统计",
    },
    getInstrumentProfile: {
      summary: "聚合标的档案（身份、行情、52 周摘要、公告）",
      description:
        '为标的详情页提供一次往返的聚合结果。返回 `instrument`（instruments 行）、`quote`（接口层 `cn.quote.sina`，2 秒 TTL；`quote.data.timestamp` 是厂商最近成交时钟）、`history`（最近 250 根已存储日线：lastClose/changePct/high52w/low52w，60 秒 TTL）、`stats`（marketCap = sharesOutstanding × price；无来源的字段省略）以及 `announcements`（CNINFO `cn.equity.announcements`，60 秒 TTL，最多 5 条）。每个区块形如 `{ status: "ok" | "unavailable", data?, note? }`：单个区块失败只降级自身，响应仍为 200。无法为标的推导 CNINFO orgId 时，公告区块带 note 降级。只有未跟踪的标的才返回 404。',
    },
    getCandles: {
      summary: "OHLCV 序列，周线/月线按需推导",
    },
    getIndicators: {
      summary: "与 K 线对齐的均线、RSI 与 MACD",
    },
    getInstrumentIntraday: {
      summary: "当日盘中分钟序列（价格、VWAP、每分钟成交量）",
      description:
        '为标的页盘中图提供可降级区块。接口层先运行 `cn.equity.intraday_today`（东方财富 push2his `trends2`，带限流与熔断，2 秒 TTL），当东方财富被阻断时回退到 `cn.equity.intraday_today_tx`（腾讯分钟线）。`data.points` 包含 `time`（`HH:MM`，交易所本地时间，仅连续竞价时段）、`price`（分钟收盘）、`avgPrice`（供应商给出时的运行 VWAP）、以股为单位的 `volume` 与以元为单位的 `amount`；09:30–11:30 / 13:00–15:00 之外的行与畸形行由接口层丢弃。只提供最近一个交易时段——历史 1 分钟数据属于付费供应商能力（见 `docs/subsystems/intraday-api.md`）。`status: "unavailable"`（附 `note`）表示没有来源可用，响应封装仍为 200。',
    },
    getInstrumentMinuteBars: {
      summary: "5/15/30/60 分钟 OHLCV（多日回看）",
      description:
        '来自接口层能力 `equity.minute_bars.cn` 的分钟线：配置了必盈 licence 时由 `cn.equity.minute_bars_biying`（history `/{level}/n`，30 秒 TTL）提供，声明的回退源是已认证的新浪 `cn.equity.minute_bars`（`getKLineData`，`scale=5|15|30|60`）；未配置时行为与之前完全一致（新浪为源）。`time` 是带 `+08:00` 交易所偏移的完整 ISO-8601 时间；`volume` 以股为单位，`amount` 以元为单位；价格为不复权。`limit` 是尾部窗口（默认 240，上限 1000）：5 分钟约 20.8 个交易日，15 分钟约 41 个，30 分钟约 83 个，60 分钟约 166 个。超过必盈 500 行上限的窗口直接由上限 1000 的新浪接口提供。`bars` 为空数组是有效答案；`status: "unavailable"`（附 `note`）表示没有来源可用，响应封装仍为 200。',
    },
    getInstrumentDepth: {
      summary: "A 股五档盘口快照",
      description:
        '来自接口层能力 `quote.depth.cn` 的五档盘口（当前为必盈 `cn.equity.depth_biying`，3 秒 TTL）。`data.asks` 按最优价（最低）在前排序，`data.bids` 按最优价（最高）在前排序，每边最多五档；`price` 为人民币价格，`volume` 以股为单位（厂商给的是手，接口层已 ×100 换算）。`data.time` 是厂商快照时刻（ISO-8601、`+08:00` 偏移），不是请求时间。涨停/跌停时单边为空属正常。`status: "unavailable"`（附 `note`）表示无来源可用或标的不是 A 股：响应封装仍为 200，符号页其它区块不受影响。',
    },
    listMarkets: {
      summary: "已注册市场模块、日历与当前交易时段状态",
    },
    getMarketOverview: {
      summary: "看板快照：指数、自选、异动与市场宽度",
      description:
        "看板一次往返返回指数、自选、涨跌榜与市场宽度。`indices` 优先用接口层能力 `index.quote.cn` 的实时指数快照覆盖 DB 摘要的 `quote` 字段（价格/前收/涨跌/涨跌幅/当日高低/成交量/`updatedAt`），但**保留** DB 日线派生的 `sparkline`；实时源不可用或未配置 licence（`BY_API_KEY`）时回退到 DB 摘要，绝不 5xx。新增 `live` 块说明新鲜度：`live.indices` 为 `live`（至少一行由实时打印覆盖）、`cached`（全部回退 DB 摘要）或 `missing`（没有任何指数行）；`live.asOf` 取最新**行情打印时间**（不是请求时间），部分指数未刷新时 `live.staleSymbols` 列出回退到 DB 的代码。顶层 `asOf` 与 `live.asOf` 一致。",
    },
    getMarketBoards: {
      summary: "由日线推导的涨停/准涨停/炸板统计",
    },
    getMarketPools: {
      summary: "涨跌股池（涨停/跌停/强势/次新/炸板，可降级区块）",
      description:
        '来自接口层能力 `equity.pool.cn` 的单池可降级区块（当前为必盈 `cn.equity.pools_biying`，60 秒缓存）。`pool` 取 limit_up（`ztgc`）、limit_down（`dtgc`）、strong（`qsgc`）、new（`cxgc`）、broken（`zbgc`）；`date` 默认今天（东八区）。行内为 `symbol`、`name`、`price`、`changePercent`（比率）、`amount`（元）、`turnoverRate`（比率），以及该池发布时才有的 `boardCount`、`firstSealTime`/`lastSealTime`（`HH:MM:SS`）、`sealAmount`（元）、`brokenCount`、`reason`。非交易日或池为空时返回 `status: "unavailable"` 并附 `note`（绝不返回“ok + 空行”）；未知 pool 或非法日期是统一的 400 错误信封。',
    },
    getMarketSectors: {
      summary: "板块列表与板块成分股（可降级区块）",
      description:
        '来自接口层能力 `equity.sector.cn` 的可降级区块（当前为必盈 `cn.equity.sectors_biying`，60 秒缓存）。`level=primary` 返回板块目录 `rows: [{ code, name }]`：厂商每行只给一个板块 token，因此 `code`（`level=detail` 接受的值）与 `name` 是同一个厂商 token，绝不二次臆造名称。`level=detail` 必须带 `sector`，返回该板块成分股 `rows: [{ symbol, name }]`，`count` 为解析出的行数。`level=detail` 缺 `sector` 属于 400；上游失败时返回 `status: "unavailable"` 并附 `note`，响应封装仍为 200。',
    },
    getMarketTreemap: {
      summary: "自选 / 股池 / 指数三个口径的行业 treemap",
      description:
        "驾驶舱用的行业 treemap。`universe` 选择标的来源：`watchlist`（已登录用户用自己的自选列表，否则用精选自选；两者都未落库时回退市场模块的 `featuredSymbols`，最多 60 只）、`pools`（涨停 / 强势 / 炸板三池按该顺序去重，最多 40 只）或 `index`（市场模块的 3-5 个指数）。个股走接口层能力 `quote.batch.cn`，每批 ≤20 只、**单次请求最多 3 批**；指数走 `index.quote.cn`（指数没有批量上游）。每个节点带 `symbol`、`name`、`sector`（取自 `instruments.sector`，缺失归「其他」）、`price`、`changePercent`（比率）、`amount`（元，行情源有才给）、`weight`（有成交额用成交额，否则 `abs(changePercent)`）与指数节点的 `isIndex`。节点按 `weight` 排序后截断到 `limit`（默认 60，上限 120），再按行业分组、组按权重合计排序。实时源全部命中时 `data.source` 为 `live`、`data.asOf` 为最新行情打印时刻；实时源不可用（缺 licence / 上游失败）的节点回退到库内最新日线收盘（`changePercent` 由最近两根收盘算出），标 `cached: true`，`source` 为 `cached`、`asOf` 为**实际数据日期**，并在 `note` 里说明回退数量与数据日期——绝不伪造实时价或请求时刻。股池不可用只降级不报错，响应封装仍为 200；非法 `universe` 或越界 `limit` 是统一 400。`Cache-Control: public, max-age=2`。",
    },
    getMarketSparkline: {
      summary: "批量读取库内日线收盘 sparkline（1-50 只）",
      description:
        '驾驶舱内联走势图的数据，**只读存储**：`symbols` 为 1-50 个平台代码（逗号分隔，如 `600519.SH,000001.SZ`），`points`（1-60，默认 40）为每只标的取最近 N 个日线收盘。`data.series` 保持请求顺序，每项含 `symbol`、`closes`（由旧到新，最多 `points` 个）、`from` 与 `to`（首/末根 K 线时刻）。库内没有日线的代码会列入 `data.missing`，不会返回空序列；全部缺失时为 `status: "unavailable"` 并附 `note`。该接口不调用任何数据源，因此缺 licence 不影响它；非法代码列表、超过 50 只或 `points` 越界是统一 400。`Cache-Control: public, max-age=60`。',
    },
    getMarketMap: {
      summary: "全市场行业地图：行业分组、市场宽度与行业龙头",
      description:
        '**纯存储读**的全市场行业地图（不调用任何数据源）：`universe` 只接受 `cn`，其它值走统一 400。每个有**两根**已存储日线的 cn instrument 成为一个节点——`symbol`、`name`、`price`（最新收盘）、`changePercent`（相对前收的比率）——按 `instrument_industries.industry` 分组（该表由 `pnpm db:sync-industries` 从接口层 `equity.industry.cn` 落库；没有行业分类的标的，含指数/ETF，归「其他」）。`groups[]` 内节点按 `changePercent` 降序（同值按 `symbol` 升序）；组间先按节点数降序、再按组涨跌幅降序。组涨跌幅是**成交量（股）加权**平均：日线没有成交额，全组无可用成交量时退化为等权平均，绝不用 0 填充，也不臆造 `amount`。`industries[]` 与 `groups` 同序，带 `nodes` 数量与 `leader`（组内最强节点）。`breadth.bins` 是涨跌幅的九桶可执行分区（`≤-7`、`-7~-5`、`-5~-3`、`-3~-1`、`-1~1` 平盘、`1~3`、`3~5`、`5~7`、`≥7`），另有 `up`/`down`/`flat` 计数。`asOf` 是**最新一根已存储日线的数据日期**，绝不是请求时间；`source` 恒为 `stored`。不足两根日线的标的计入 `note`，不会画成 0% 的假块；完全没有日线时返回 200 + `status: "unavailable"` 与说明。`Cache-Control: public, max-age=60`。',
    },
    screenStocks: {
      summary: "全市场选股：字段/算子白名单筛选（可回退存储日线）",
      description:
        '一次扫描完成 A 股全市场选股，`filters` 内所有条件取 AND。每条条件是 `{field, op, value, value2?}`：`op` 取 `gt`/`gte`/`lt`/`lte`/`between`/`eq`/`in`/`contains`；`field` 为封闭白名单 `symbol`、`name`、`industry`、`board`、`price`、`changePercent`、`amount`、`volume`、`turnoverRate`、`pe`、`pb`、`marketCap`、`floatMarketCap`、`volumeRatio`、`amplitude`、`pct60`、`pctYtd`。区间类算子只接受数值字段、`contains` 只接受文本字段，`between` 为闭区间且必须给 `value2`；比率一律是小数（`0.0321` = 3.21%），`volume` 为股，`amount`/`marketCap`/`floatMarketCap` 为元。`sort` 决定行序（`dir` 默认 `desc`；缺失排序值的行恒排最后，再按 `symbol` 升序），`limit`（1–200，默认 50）只截断返回行；`universe` 取 `cn`（快照覆盖的全市场）、`industry:<名>`（本地已分类的标的）或 `watchlist`（登录用户的自选，否则精选自选）。数据源为接口层能力 `quote.all.cn`（一次全市场快照，含换手率/市盈率/市净率/量比/振幅/60 日与年初至今涨跌幅），快照不可用时**回退库内最新日线**并以 `source: "stored"` 与 `fieldsAvailable` 如实说明可回答的字段子集。**字段缺失的行不参与该条件**（既不当 0 也不当命中），`total` 是过滤前的宇宙规模、`matched` 是满足全部条件的行数；未知字段/算子、非法 `universe` 或越界 `limit` 是统一 400。`Cache-Control: no-store`：结果依赖请求体与登录态，不做共享缓存。',
    },
    runBacktest: {
      summary: "在历史数据上运行只做多 SMA 交叉回测",
    },
    validateStrategy: {
      summary: "带清洗、通缩夏普、PBO 与 A 股摩擦的滚动前推验证",
      description:
        '在日线上运行验证引擎。`dataSource` 默认为 `db`（已存储历史，标的必须存在）。`dataSource: "datasource"` 通过数据源接口层读取 `cn.equity.daily`（东方财富目前被阻断，因此声明的回退源 `cn.equity.daily_tx` 会以 `degraded: true` 提供服务），报告会标注实际提供日线的接口（`dataQuality.source`），并且始终标记为非 PIT——前复权的供应商日线会在公司行为后重算，因此 GATE 01 的数据 PIT 检查失败。`asOf: "YYYY-MM-DD"` 把运行固定到某个时点截止：只使用 `ts` 与 `ingestedAt` 均不晚于该日收盘的日线，`dataQuality.pointInTime` 成为一次实测（当天登记了快照且窗口内没有延迟摄入的日线），并回显所参考的快照。省略 `asOf` 时行为与之前完全一致。',
    },
    listDataSnapshots: {
      summary: "列出数据快照（最新在前）",
    },
    createDataSnapshot: {
      summary: "冻结某交易日覆盖的标的池（PIT 证据）",
      description:
        "登记一个时点数据快照：`asOf` 当天存储持有哪些标的、该排序后标的池的 sha256 内容哈希，以及截至并包含该日这些标的的日线根数。`(asOf, universeHash)` 唯一，因此同一标的池重复提交会返回原始行与 `created: false`（HTTP 200），而不会生成第二份快照。`symbols` 默认为所有 `cn` 股票标的。只有当某天存在快照且窗口内没有更晚摄入的日线时，带 `asOf` 的验证才会被视为时点（PIT）。",
    },
    listHypotheses: {
      summary: "列出假设（最新在前）",
    },
    createHypothesis: {
      summary: "登记一个可证伪的假设",
    },
    getHypothesis: {
      summary: "假设详情",
    },
    updateHypothesisStatus: {
      summary: "批准、驳回或归档假设（人工闸门）",
    },
    listExperiments: {
      summary: "列出实验，可按假设过滤",
    },
    createExperiment: {
      summary: "为已批准的假设创建实验",
    },
    getExperiment: {
      summary: "实验详情，含试验与闸门记录",
    },
    validateExperiment: {
      summary: "运行实验验证并把本次运行登记为试验",
    },
    listAgentAutomations: {
      summary: "列出 Agent 自动化任务（每日定时与行情条件触发）",
    },
    createAgentAutomation: {
      summary: "创建每日定时或行情条件触发的 Agent 自动化任务",
      description:
        "`kind=schedule` 需要 `schedule.time`（本地 HH:MM），每天最多触发一次；`kind=condition` 需要标的与价格/涨跌幅阈值，仅在条件由假转真时触发。触发后按提示词与模式启动一个 Agent 会话。",
    },
    updateAgentAutomation: {
      summary: "更新 Agent 自动化任务",
    },
    deleteAgentAutomation: {
      summary: "删除 Agent 自动化任务",
    },
    runAgentAutomation: {
      summary: "立即运行自动化任务（创建一个 Agent 会话）",
    },
    appendExperimentTrial: {
      summary: "向实验追加一条试验（服务端分配 seq）",
      description:
        "每条试验都是 deflated Sharpe 分母中的一个自由度，失败也必须入库。`seq` 由服务端分配且在实验内唯一，实验的 `trials` 计数在同一事务内更新。",
    },
    recordExperimentGate: {
      summary: "记录闸门决定（code、paper 或小额实盘）",
    },
    listRegisteredExperiments: {
      summary: "列出已登记的运行（最新在前）",
    },
    registerExperimentRun: {
      summary: "登记一次可复现的实验运行",
      description:
        "以内容地址登记一次运行：`configHash`（规范化配置的 sha256；省略时由 `config` 推导）、`dataAsOf`（该运行可见的最新日线日期）与 `seed`。三元组唯一——重复登记相同输入会返回原始条目与 `created: false`（HTTP 200），而不是创建第二行，因此重跑幂等，也不会出现重复发现。`runId` 是调用方的唯一运行标识，可由外部 runner 提供。",
    },
    listStrategyGraveyard: {
      summary: "列出已埋葬策略（最新在前）",
    },
    transitionStrategy: {
      summary: "推进策略生命周期",
      description:
        "合法迁移：`draft → probation → active → weighted`，以及任意非终态 → `retired`；`weighted` 可回退到 `active`/`probation`，`retired` 为终态。未知策略的第一次迁移必须指向 `draft`（这会以版本 1 创建并返回 201）。每次接受的迁移都会递增 `version`。非法迁移返回 422 且不写入任何内容。",
    },
    getStrategyState: {
      summary: "策略当前所处的生命周期位置",
    },
    buryStrategy: {
      summary: "记录策略死亡原因",
      description:
        "追加一份事后分析，包含 `reasonCode`（`data | logic | cost | luck`）与自由文本 `evidence`。相同的 `(strategyId, reasonCode)` 只能记录一次：重复提交返回原始埋葬记录与 `created: false`（HTTP 200）。埋葬不会改变生命周期状态——请通过 `/transition` 显式退役。",
    },
    listAuditEntries: {
      summary: "列出审计条目（最新在前）",
      description:
        "读取只追加的审计日志。配置了认证 provider 时需要登录会话（`auth: null` 的本地/演示启动可匿名读取）。可按 `entity`、`entityId`、`action` 和/或 `actorId` 过滤；`limit` 上限为 200。没有写接口——条目由 `experiment.validate` 等受审计动作追加。",
    },
    getRiskStatus: {
      summary: "当前 KILL SWITCH 状态与硬性风控限额",
      description:
        "返回持久化的 KILL SWITCH 状态（`frozen`、`reason`、`since`、`actorId`）、生效的硬性限额（单票 5%、行业 15%、净敞口默认 ±20%）以及状态读取时间。配置了认证 provider 时需要登录会话（`auth: null` 的本地/演示启动视为受信）。",
    },
    freezeRisk: {
      summary: "冻结平台（KILL SWITCH）",
      description:
        "冻结所有 paper 账簿变更，直到人工重置。`reason` 必填并随冻结一起记录；`actor` 可覆盖记录的操作用户 id。冻结期间重复调用是幂等的：保留原始 `since` 并返回 `changed: false`。写入 `risk.kill` 审计条目。",
    },
    resetRisk: {
      summary: "人工复核后重新武装平台",
      description:
        "清除 KILL SWITCH。`reason` 必填，使每次解冻都可归因；重置会记录在标志（`frozen: false`、重置原因与操作者）以及 `risk.reset` 审计条目中。在已解除状态调用是空操作（`changed: false`）。没有自动重置路径。",
    },
    checkRisk: {
      summary: "用硬性限额与熔断器检查快照",
      description:
        "纯计算：复用 `@epoch/quant` 的 `checkRiskLimits` 与 `evaluateCircuitBreakers`，不写入任何内容。仅当没有限额违规且没有熔断动作时 `ok` 为 true；`actions` 是有序的升级计划（`stop-new`/`halve`/`liquidate`），`halted` 表示订单流必须完全停止。比率是小数（0.05 = 5%），非正净值会被报告为 `invalid-input` 违规，而不是拒绝请求。",
    },
    listWatchlists: {
      summary: "当前用户的自选列表，访客返回精选列表",
    },
    createWatchlist: {
      summary: "为当前用户创建自选列表",
    },
    addWatchlistItem: {
      summary: "向自选列表添加标的",
    },
    removeWatchlistItem: {
      summary: "从自选列表移除标的",
    },
    listPacks: {
      summary: "列出可下载的数据包",
      description:
        "扫描数据包目录下的 `<packId>.json` 边车文件，并按 packId 排序返回。支持 `market` / `kind` 过滤与 `limit`（1–200，默认 100）；`total` 为限制前的匹配数。目录不存在时返回空列表。",
    },
    getPack: {
      summary: "数据包元数据，或加 ?download=1 下载 .epochpack 二进制",
      description:
        "不带 `download` 时返回清单边车文件。带 `download=1` 时以 application/octet-stream 流式返回二进制，`ETag` 设为数据包的 sha256，并支持 `If-None-Match` 返回 304。",
    },
    getModelCatalog: {
      summary: "用已配置的 API 地址与 Key 拉取模型目录",
      description:
        "按 OpenAI 兼容协议请求 `GET {baseUrl}/models`，返回可用的模型 id 列表，供配置页选择默认模型。默认读取进程内 AGENT_BASE_URL / AGENT_API_KEY，也接受请求携带的临时值用于保存前验证。不写库、不缓存、不记录 Key；默认拒绝内网地址（可用 ALLOW_PRIVATE_MODEL_URL=1 放开）。上游失败分别返回 invalid_base_url / private_host_blocked / missing_* / network_error / upstream_N / empty_catalog。",
    },
    getDataCoverage: {
      summary: "市场 × 资产类别的数据覆盖矩阵",
      description:
        "返回 A股/港股/美股/加密 与 股票/ETF/基金/指数/期货/加密货币/外汇 的标的存量矩阵（来自 instruments 聚合），以及各市场在注册表中的能力/端点覆盖计数；gaps 列出既无标的也无接口的资产类别，用于基础设施补齐。",
    },
    getSystemConfig: {
      summary: "系统配置（环境变量型，密钥只写不读）",
      description:
        "返回白名单内的数据源密钥与 Agent 模型参数。密钥只返回是否已配置与末四位，绝不回显明文；响应不包含任何可执行的上游请求。",
    },
    updateSystemConfig: {
      summary: "更新系统配置（写入 .epoch/secret.json 并同步进程环境）",
      description:
        "只接受白名单字段；空值表示删除该键。写入仓库根的 `.epoch/secret.json` 并同步当前进程 env。数据源客户端与 Agent provider 在启动时快照配置，返回值中的 `restartRequired` 提示是否需重启 API 才能完全生效。未知键被忽略。",
    },
    getVendorLimits: {
      summary: "每个数据源的调用规则（日预算 / 最小请求间隔）",
      description:
        "返回各厂商的日请求预算与最小请求间隔：配置值来自 DATASOURCE_<VENDOR>_DAILY_BUDGET / DATASOURCE_<VENDOR>_MIN_INTERVAL_MS，未配置时为内置默认。host-policy 解析时具体厂商优先于全局 DATASOURCE_DAILY_BUDGET。",
    },
    setVendorLimits: {
      summary: "更新每个数据源的调用规则（持久化到 .epoch/secret.json）",
      description:
        "按厂商写入调用规则：dailyBudget / minIntervalMs，null 或 0 表示删除覆盖、回到内置默认。写入环境变量并持久化；HostGovernor 缓存 host 策略，返回值 restartRequired 表示需重启 API 才完全生效。",
    },
    getDatasourceOverview: {
      summary: "数据源控制台读模型：能力链路、优先级、治理参数与环境开关",
      description:
        "返回每个能力（capability）解析后的执行链路（主源在前、spare 在后、被排除者带原因）、每个端点的主机治理参数（最小间隔/并发/日预算/抖动/缓存 TTL），以及当前厂商优先级与相关环境开关（密钥只报告是否配置，绝不回显）。只读且不发任何上游请求。",
    },
    setVendorPriority: {
      summary: "调整厂商优先级（立即生效并持久化）",
      description:
        "按从高到低写入厂商 id。实现方式是把顺序写回 `VENDOR_PRIORITY` 约定，下一次能力解析立刻使用新顺序；同时持久化到 `system_flags`，重启后恢复。未知厂商 id 返回 400。",
    },
    listJobs: {
      summary: "定时数据任务：定义、账本状态与最近执行",
      description:
        "返回收盘后数据链的任务定义（时间、命令、超时）、每个任务的最近状态与下次到期时间，以及最近 20 次执行记录。控制面只读，不触发执行。",
    },
    listJobRuns: {
      summary: "最近的任务执行记录（最新在前）",
      description:
        "按 `jobId` 过滤、按 `limit`（1-500，默认 50）截断。每行包含状态、触发方式、数据日期、耗时、退出码、一行摘要与日志尾部，便于事后排查而不必翻终端。",
    },
    runJob: {
      summary: "立即触发一个任务（后台执行）",
      description:
        "在后台启动该任务的脚本并立即返回 runId；若同一任务已有执行在进行，返回 `skipped` 而不是叠加第二个进程。未知任务返回 404。",
    },
    listDatasourceInterfaces: {
      summary: "搜索已注册的数据源接口",
      description:
        "列出白名单上游接口及其分级（certified / probation / blocked）、provider、类别与缓存策略。`q` 是对 id/title/taxonomy/notes 的空白分隔模糊匹配；`total` 是 `limit`（1-200，默认 100）之前的匹配数。只列出已注册的接口。",
    },
    getDatasourceInterface: {
      summary: "单个接口定义及其最近探针样本",
      description:
        "返回接口元数据、其接受参数的 JSON Schema、已知可用的示例参数，以及最多五条最近探针样本（最新在前）。被阻断的接口也会在此描述，以便客户端解释其为何不可用。",
    },
    runDatasourceInterface: {
      summary: "执行已认证或观察期接口",
      description:
        "通过数据源客户端运行一个白名单接口：参数由接口的 zod schema 校验（失败返回 400），结果按 TTL 缓存并合并并发请求（`cache=0` 强制实时读取），`probation` 结果会附带提示。当接口声明了 `fallbacks` 且主源以可降级错误（network/timeout/HTTP/schema/decode/blocked）失败时，会按顺序尝试备选；以此方式提供的载荷返回 `degraded: true`，并带 `usedId` 与每次尝试的 `attempts`。缓存键仍是请求的 id。被阻断且无备选的接口返回 403；上游失败返回 502，若供应商报告限流则返回 429。",
    },
    getDatasourceProbes: {
      summary: "最新实时探针报告摘要",
      description:
        "汇总已提交的探针扫描（`docs/data/probe-report.json`）：每个接口的采样数、成功率、p50/p95 延迟、最后状态以及探针数据建议的分级。尚未提交报告时返回 null 与空聚合。",
    },
    searchDatasourceCatalog: {
      summary: "搜索导入的接口目录（仅元数据，不可执行）",
    },
    getDatasourceCatalogEntry: {
      summary: "描述单个导入的目录接口（仅元数据）",
    },
    runDatasourceProbes: {
      summary: "运行实时探针扫描并应用分级决策",
      description:
        "运维端点（不面向浏览器）。对所有已注册接口运行 `probeAll`——默认每个接口一次采样，允许 `samples` 1-3——然后把人工 pin 文件与探针报告的分级建议应用到进程级注册表。人工 pin 先应用，并保护其 id 不受报告影响（`skipped: pinned`）；报告建议遵循解析后的 `DATASOURCE_TIER_POLICY`（默认 `downgrade-only`）。需要 `Authorization: Bearer <DATASOURCE_ADMIN_TOKEN>`；该环境变量未设置时路由返回 404。每个进程一次只允许一次扫描（409），每个 IP 每分钟两次触发（429）。响应包含采样、摘要与分级决策，但绝不包含上游 URL、请求头或管理员 token。",
    },
    getAttribution: {
      summary: "模拟账户的近似 Brinson 归因",
      description:
        '读取账户近期日净值序列（`paper_nav`）、最新组合快照（优先使用推导出的 `paper:<accountId>` 账簿，缺失时回退到最新账簿并给出警告）以及基准指数的已存储日收盘，然后用 `@epoch/quant` 的 `brinsonAttribution` 把窗口主动收益分解为 allocation / selection / interaction。**这是近似的个券级 Brinson 分解，不是标准 Brinson**：存储中没有指数成分股，因此基准权重是对有价持仓的等权代理（现金的基准权重为 0），每段的基准收益都取指数区间收益；`method` 及其 `caveats` 在每个 `ok` 响应中都会说明这一点。证据不足时（净值观测少于 20、无快照/持仓、基准缺失或不是指数、无基准收盘）返回 `200` 与 `status: "unavailable"` 及 `note`，而不是编造 0% 归因。部分分解（持仓缺权重或缺收盘）仍为 `ok`，但 `residual`/`consistent` 为 `null`，并在 `coverage`/`warnings` 中列出被跳过的标的。paper 账户不存在时返回 `404`；配置了认证且无会话时返回 `401`。',
    },
    getAlphaDecay: {
      summary: "模拟账户的滚动 Sharpe Alpha 衰减状态",
      description:
        '把账户的日净值序列转换为日收益，再转换为 20 日滚动年化 Sharpe（√252），并交给 `@epoch/quant` 的 `alphaDecay`，以滚动窗口峰值为参照。结论为 `ok` / `decay`（比率 ≤ 50%，降权）/ `halt`（比率 ≤ 30%，降级），并给出产生该结论的阈值与原因。滚动观测少于 `window` 时响应仍为 `ok`，但报告 `sufficient: false`——短样本不能证明健康。账户净值观测少于 20 条（或不足一个滚动窗口）时返回 `200` 与 `status: "unavailable"` 及说明，而不是伪造的零值；未知账户返回 `404`，配置了认证且无会话时返回 `401`。',
    },
    listAgentSessions: {
      summary: "列出当前用户的 Agent 会话",
    },
    listAgentPresets: {
      summary: "列出内置与自定义的专家模式",
      description:
        "返回内置模式（标准 / PTC / 极简 / 创造）与当前用户创建的模式。模式定义 tools 白名单、SKILL 与 MCP 声明、系统提示词偏好；会话创建时绑定 presetId。",
    },
    getAgentTools: {
      summary: "专家模式编辑器使用的工具目录",
      description: "返回当前注册的 Agent 工具名、中文标签与说明，供模式编辑器勾选工具白名单。",
    },
    createAgentPreset: {
      summary: "创建自定义专家模式",
      description:
        "写入一条用户私有的专家模式：name 必填，description/systemPrompt/tools/skills/mcpServers 可选。tools 为空表示全部工具；未知工具名返回 400。需登录。",
    },
    updateAgentPreset: {
      summary: "更新自定义专家模式",
      description: "仅能修改当前用户自己的模式；字段可选，返回更新后的模式。需登录。",
    },
    deleteAgentPreset: {
      summary: "删除自定义专家模式",
      description:
        "仅能删除当前用户自己的模式；历史上绑定该模式的会话保留 presetId，运行时会回退到标准模式。需登录。",
    },
    createAgentSession: {
      summary: "创建研究 Agent 会话",
    },
    getAgentSession: {
      summary: "会话记录与运行状态",
    },
    promptAgentSession: {
      summary: "启动运行，或对进行中的运行引导/追问",
    },
    abortAgentSession: {
      summary: "中止当前运行",
    },
    compactAgentSession: {
      summary: "将较早上下文压缩为摘要",
    },
    getAgentUsage: {
      summary: "每个会话的 token 用量，含按角色归因的消耗与近期事件",
      description:
        "`sessions`/`totals` 在读取时从已持久化的会话记录重建：provider 报告了用量时用 assistant 的 `usage`，否则按字符估算（`estimated: true`）。`byRole` 与 `events` 来自只追加的 `agent_usage_events` 台账，因此即使团队运行没有会话（用 `runId` 而非 `sessionId`），研究团队的角色调用也可归因。`sessionId` 把整个报告收窄到单个会话；不传时覆盖调用方的消耗（其会话，上限 `limit`，以及其拥有的团队运行）。",
    },
    listAgentTeamRuns: {
      summary: "列出已保存的研究团队运行（最新在前）",
    },
    runAgentTeam: {
      summary: "运行一次对抗式研究团队，保存并返回结论",
    },
    getAgentTeamRun: {
      summary: "单次已保存的团队运行及其完整审计结果",
    },
    decideAgentTeamGate: {
      summary: "向已保存的团队运行追加人工闸门决定",
      description:
        "把决定记录到 `run.result.gates`（只追加）。对已暂停运行的 `final` 批准会将其恢复为 `completed`；闸门不会重新运行任何角色。",
    },
  },
};

/** Tag objects for the OpenAPI document, in sidebar order. */
export function openApiTagObjects(locale: Locale): Array<{ name: string; description: string }> {
  const text = locale === "zh" ? OPENAPI_ZH : OPENAPI_EN;
  return OPENAPI_TAG_ORDER.map((name) => ({
    name,
    description: text.tags[name] ?? OPENAPI_EN.tags[name] ?? name,
  }));
}

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Rewrites a generated OpenAPI document for `locale`.
 *
 * English is returned unchanged (the contracts already carry English copy).
 * Chinese replaces `info.title`/`info.description`, tag descriptions and every
 * operation summary/description that has an overlay entry; anything without a
 * translation keeps its original English text, so a new route is never broken
 * by a missing translation.
 *
 * The document is cloned first: `getOpenAPI31Document()` builds a fresh object
 * per call today, but staying pure keeps the helper safe to cache later.
 */
export function localizeOpenApiDocument<T extends object>(
  document: T,
  locale: Locale,
  text: OpenApiText = OPENAPI_ZH,
): T {
  if (locale !== "zh") return document;

  const localized = structuredClone(document) as Record<string, unknown>;

  const info = isRecord(localized.info) ? localized.info : {};
  localized.info = { ...info, title: text.title, description: text.description };

  if (Array.isArray(localized.tags)) {
    localized.tags = localized.tags.map((tag) => {
      if (!isRecord(tag)) return tag;
      const name = typeof tag.name === "string" ? tag.name : "";
      const description = text.tags[name];
      return description === undefined ? tag : { ...tag, description };
    });
  }

  if (isRecord(localized.paths)) {
    for (const pathItem of Object.values(localized.paths)) {
      if (!isRecord(pathItem)) continue;
      for (const method of HTTP_METHODS) {
        const operation = pathItem[method];
        if (!isRecord(operation)) continue;
        const operationId = typeof operation.operationId === "string" ? operation.operationId : "";
        const operationText = text.operations[operationId];
        if (!operationText) continue;
        operation.summary = operationText.summary;
        if (operationText.description !== undefined) {
          operation.description = operationText.description;
        }
      }
    }
  }

  return localized as T;
}
