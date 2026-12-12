# A 股数据源目录（一手优先）

> 状态：现行 | 最后核对：2026-12-05 | 相关代码：`packages/datasource/src/endpoints/`、`packages/datasource/src/vendors.ts`、`config/tier-pins.json`

## 结论 / 契约

选源顺序固定为 **一手官方 > 商业授权 > 社区二手**：

| 优先级 | 数据                           | 推荐源                           | 性质                   | 获取方式               |
| ------ | ------------------------------ | -------------------------------- | ---------------------- | ---------------------- |
| ★★★    | 日线行情（全 A 股）            | 东方财富 `push2his`              | 二手（聚合交易所行情） | HTTP，公开，无需 token |
| ★★★    | 公告 / 年报 PDF / XBRL         | 巨潮资讯网（证监会指定披露平台） | **一手**               | HTTP POST 查询         |
| ★★★    | 指数成分与权重                 | 中证指数 / 国证指数官网文件      | **一手**               | 直接下载 xls           |
| ★★★    | 龙虎榜（含营业部）             | 上交所 / 深交所官网              | **一手**               | HTTP JSON/文本         |
| ★★★    | 交易日历                       | 深交所官网                       | **一手**               | HTTP JSON              |
| ★★☆    | 融资融券                       | 沪深交易所官网                   | **一手**               | HTTP JSON/页面         |
| ★★☆    | 停复牌 / 退市名单              | 交易所公告与名单页               | **一手**               | 页面/公告解析          |
| ★★☆    | 分红送配 / 除权除息            | 交易所公告 + 巨潮                | **一手**               | 公告解析               |
| ★★☆    | 宏观（GDP/CPI/PMI 等）         | 国家统计局新版接口               | **一手**               | HTTP，无需鉴权         |
| ★☆☆    | 复权因子                       | 需自行由分红送配计算，或商业源   | 二手/派生              | 计算或授权             |
| ★☆☆    | Level-1/Level-2 历史与逐笔     | 上证所信息网络 / 深证信息        | **一手（付费授权）**   | 商务采购               |
| ★☆☆    | 结构化财务全量                 | Wind / Choice / iFinD / CSMAR    | 商业二手               | 付费账号               |
| ★☆☆    | 全量日线 + 基础信息 + 每日指标 | Tushare Pro（120 积分起）        | 社区二手               | HTTP，需 token         |

**可用性判定规则**（不写死任何一次人工结论）：

1. 每个端点的可达性、延迟、schema 一致性以 [探针报告](../data/probe-report.json) 为证据；当前 tier 以注册表 + `config/tier-pins.json` 为准。
2. `tier` 只描述质量与可否执行：`certified` 可被业务调用、`probation` 允许但结果必须标注、`blocked` 拒绝执行。语义见 [接口层规范](./interface-layer.md)。
3. 官网接口**不是**承诺契约：改版、频控、封 IP 都会发生；脚本必须限速、缓存、失败降级并显式报错。

## 规则与不变量

### 一手官方源（免费、可程序化）

#### 2.1 巨潮资讯网（cninfo）——公告与财报的唯一指定平台

- 入口：<https://www.cninfo.com.cn>
- 公告查询端点：`POST https://www.cninfo.com.cn/new/hisAnnouncement/query`
- 关键表单字段：`pageNum`、`pageSize`、`column=szse`、`tabName=fulltext`、`stock=<代码>,<orgId>`（如 `600519,gssh0600519`）、`seDate=YYYY-MM-DD~YYYY-MM-DD`、`plate=sh|sz`、`category`、`searchkey`
- 用途：公告元数据、年报/半年报/季报 PDF 直链、XBRL 实例文件（结构化财报）。
- 约束：`orgId` 必须从证券列表接口取得，不能只传代码；请求要带 `User-Agent` 与 `Referer`；分页由调用方负责。

#### 2.2 深交所（SZSE）

- 统一查询端点：`https://www.szse.cn/api/report/ShowReport/data?SHOWTYPE=JSON&CATALOGID=<目录>&TABKEY=tab1&...`
  - 龙虎榜：`CATALOGID=1842_xxpl` + `txtStart`/`txtEnd`；字段含 `zqdm`（代码）、`zqjc`（简称）、`cjje`（成交金额）、`plyy`（上榜原因）
  - 融资融券：`CATALOGID=1837_xxpl` + `txtDate`（汇总口径；明细目录需另行确认）
- 交易日历：`https://www.szse.cn/api/report/exchange/onepersistenthour/monthList?month=YYYY-MM`，字段 `jyrq`
- 数据接口文档页：<http://www.szse.cn/www/marketServices/technicalservice/column/interface/>
- 约束：必须带 `Referer: https://www.szse.cn/...`，否则可能被拒；字段可能调整。

#### 2.3 上交所（SSE）

- 龙虎榜公开文件：`https://query.sse.com.cn/infodisplay/showTradePublicFile.do?...`（文本/JSONP，较慢）
- 行情与统计：<https://www.sse.com.cn/market/stockdata/statistic/>（股票数据总貌）
- Level-1/Level-2 历史与逐笔为**付费授权**：上证所信息网络 <https://www.sseinfo.com/services/assortment/historical/>
- 约束：`query.sse.com.cn` 必须带 `Referer: https://www.sse.com.cn/`。

#### 2.4 中证指数（CSI）与国证指数（CNI）

- 沪深300 权重文件：`https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/closeweight/000300closeweight.xls`
- 成分文件：同目录 `cons/000300cons.xls`（用 xls；不要依赖 `cons/*.csv` 变体）
- 用途：指数成分、权重、行业分布；**历史成分需要按日期快照归档**，否则仍有生存者偏差。
- 官网：<https://www.csindex.com.cn>、<https://www.cnindex.com.cn>

#### 2.5 宏观与监管

- 国家统计局新版数据接口（无需鉴权）：`https://data.stats.gov.cn/dg/website/publicrelease/web/external`，流程「目录树 → 指标元数据 → 批量取值」，时间分片需按 cid 拼接。文档：[国家统计局新版数据接口说明](https://raw.githubusercontent.com/Ddhjx-code/national_data/main/api_introduce.md)
- 中国人民银行、海关总署、财政部、证监会（行政处罚/监管措施）均为官方页面，适合低频采集。

### 商业授权（一手但付费）

| 源                            | 内容                               | 适用             |
| ----------------------------- | ---------------------------------- | ---------------- |
| 上证所信息网络                | 历史 Level-1/Level-2、逐笔、分钟线 | 机构/高频研究    |
| 深证信息（szsi）              | 历史增强行情（2008 起全品种）      | 同上             |
| 中债估值 / 中证估值           | 债券估值与收益率曲线               | 固收             |
| Wind / Choice / iFinD / CSMAR | 全量结构化财务、一致预期、ESG      | 因子与基本面研究 |

> 优势是“一手 + 有 SLA + 有历史快照”，劣势是贵且合同限制再分发。接入/替换厂商的流程见 [capability / vendor 抽象](./vendor-abstraction.md)。

### 社区/开源（二手，但工程上最省事）

| 项目                | 说明                                           | 备注                                              |
| ------------------- | ---------------------------------------------- | ------------------------------------------------- |
| AkShare             | 抓取交易所/东财/新浪等公开页面，接口多         | 页面改版就会坏，需版本锁定                        |
| BaoStock            | 免费 A 股日线/财务，登录式 SDK                 | 数据质量一般，历史较全                            |
| Tushare Pro         | 120 积分起，`daily`/`adj_factor`/`daily_basic` | 需 token，见 [data-sources.md](./data-sources.md) |
| 东方财富 `push2his` | 日线、前/后复权，公开                          | 已接入本项目；前复权会追溯重算                    |
| 腾讯/新浪行情       | 实时与日线备份                                 | 作为降级源，不要作为唯一源                        |

### 限速与采集约束

- 每个主机有独立的节奏与预算（最小请求间隔、单并发、每日预算、熔断）。实际数值以 `packages/datasource/src/host-policy.ts` 的默认表为准，规则说明见 [主机礼貌](../operations/host-politeness.md) 与 [采集策略](../operations/crawl-policy.md)。
- 交易所官网接口不保证稳定：必须带正确的 `User-Agent`/`Referer`，按错误类型退避；遇到 403/429/501 视为“主机在拒绝客户端”，停止重试并走降级或等冷却。
- 采集到的每一批数据都要记录 `source` 与 `fetchedAt`；进入 PIT 回测的数据必须有 as-of 时间戳，否则只能作为非 PIT 参考。
- 公告/研报有版权，仅用于内部研究，不对外再分发；不要尝试绕过验证码、登录或频控。

### 待接入数据（按优先级）

| #   | 数据                            | 范围                       | 用途                                    | 最好来源                                     |
| --- | ------------------------------- | -------------------------- | --------------------------------------- | -------------------------------------------- |
| 1   | 全 A 股日线（**未复权** OHLCV） | 2010-01-01 至今，含退市股  | 回测基础；未复权避免未来函数            | 交易所授权 / Wind / Choice / Tushare `daily` |
| 2   | 复权因子（累计后复权）          | 同范围                     | 把未复权价还原成可交易价格序列          | Tushare `adj_factor` / Wind / Choice         |
| 3   | 停复牌 + 退市名单               | 2010 至今                  | 消除生存者偏差、处理停牌估值            | 交易所公告 / Wind                            |
| 4   | 财务三表（结构化）              | 2015 至今，全 A            | 基本面因子、质量过滤                    | 巨潮 XBRL / Wind / Choice                    |
| 5   | 指数历史成分与权重              | 沪深300/中证500/1000，按月 | 成分股回测、基准                        | 中证官网逐月快照（可脚本，需确认口径）       |
| 6   | 龙虎榜 + 营业部明细             | 2015 至今                  | 打板/游资行为研究（对应 A 股 playbook） | 交易所官网（可脚本）                         |
| 7   | 融资融券明细                    | 2015 至今，按标的          | 杠杆情绪因子                            | 交易所官网 / Tushare `margin_detail`         |
| 8   | 分红送配（除权除息）            | 2010 至今                  | 复权因子计算与股息率                    | 巨潮公告 / Wind                              |
| 9   | Level-1 分钟线或逐笔            | 近 3 年，沪深300           | 执行成本与滑点校准                      | 券商 QMT/PTrade / 交易所授权                 |
| 10  | 宏观月度序列                    | 2010 至今                  | 择时与风险预算                          | 统计局/央行（可脚本）                        |

交付格式：能下 CSV/XLSX 最好；PDF/原始包也可，由我方解析入库。文件名需带日期与口径（如 `daily_unadjusted_2010-2025.csv`），数据放到仓库外的本地数据目录 `data/raw/<source>/`，不提交进版本库。

## 边界与非目标

- **不承诺覆盖全部 A 股历史**：停牌、退市、历史成分与复权因子仍需补齐，缺口要显式记录。
- **不把社区库当一手**：AkShare/BaoStock 是抓取封装，页面一变就坏；可用于补缺，不用于定义口径。
- **不做再分发**：授权数据与公告内容只在内部研究使用。
- **不把“目录里有”当“现在可用”**：目录只说明接口存在；可用性看 tier 与探针报告。
