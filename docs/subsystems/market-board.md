# 首页行情：来源、分母与刷新

> 依据：[`dashboard`](../../apps/web/src/components/dashboard) · [`market-map.ts`](../../apps/api/src/services/market-map.ts) · [`market-board.ts`](../../apps/api/src/services/market-board.ts) · [`market.ts`](../../apps/api/src/services/market.ts) · [`smoke.spec.ts`](../../apps/web/e2e/smoke.spec.ts) · [交易时钟](../../packages/core/src/markets/live.ts) · [轮询](../../apps/web/src/lib/live.ts) · [查询](../../apps/web/src/lib/queries.ts) · [盘口](../../apps/api/src/services/auction-book-sampler.ts) · [自选](../../apps/web/src/components/watchlist/watchlist-view.tsx)

前后端共用交易所日历。A 股从 09:15 开始，午休、收盘、周末和已登记的假期停止热数据自动轮询，隐藏标签页暂停；主动打开页面仍可取最近快照。股池在 09:30 前使用上一交易日，不把竞价视作已有涨停池。定时盘后采集、订阅和健康检查独立于页面。验证：`pnpm --filter @epoch/web test src/lib/live.test.ts src/components/dashboard/pool-model.test.ts`，并在[系统轨迹](agent-automations.md#数据日历与系统轨迹)筛选接口和循环。

首页不是一张同时更新的快照。指数、热力图、市场宽度、股池和行业排行有各自的来源与时钟。判断数据是否异常，先核对市场与时间，再比较样本。

## 从现象定位

| 现象                       | 先检查                                           | 正常的解释或回退                                                                     |
| -------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------ |
| 涨跌家数大于可见方块数     | `source`、`total`、`covered`、`limit` 与所选范围 | 宽度按可用样本统计，画图只取有分类且进入展示范围的节点。不要从可见方块反推全市场宽度 |
| 热力图大小与成交额不成比例 | 请求的 `weight`、字段覆盖率与图例                | A 股默认按市值，可切换成交额。所选字段覆盖不足时按另一字段或等权绘制，以实际图例为准 |
| 个股或行业缺失             | 行业映射、快照和历史收盘是否齐全                 | `live` 路径可计入未分类样本；`stored` 依赖本地历史。没有分类不等于零涨跌             |
| 股池时间与指数不同         | 股池日期、指数 `updatedAt`、交易日和缓存         | 股池缺失时可使用板块派生行。非 A 股市场不应显示国内股池或沪深指数缓存                |
| 刷新后仍显示旧日期         | 请求是否启用、正在执行、服务端缓存和最新入库时间 | 手动刷新不会绕过上游缓存；展示真实数据时间，不用浏览器当前时间覆盖                   |

## 请求与降级

- `GET /api/v1/market/map` 返回行业地图与宽度。先看 [地图服务](../../apps/api/src/services/market-map.ts)，再看 [前端变换](../../apps/web/src/components/dashboard/market-map-model.ts)。市场范围与图上节点上限是两个参数。
- 地图缺失时，首页尝试 `market/treemap` 的股池和自选范围，再由已有股池、板块或概览构建回退视图。排查顺序见 [首页组合逻辑](../../apps/web/src/components/dashboard/dashboard-view.tsx)。
- `market/sparkline` 供迷你走势使用，缺数据时看概览自带序列。指数批量报价不完整时由概览补位，不能把缓存当实时。
- 行业同步先用 `pnpm db:sync-industries -- --dry-run` 检查覆盖，确认对应数据库和数据源后再写入。同步分类不会补齐行情历史。

## 怎么验证

在首页切换市值、成交额，检查请求权重和图例；通过顶部搜索进入个股。切换 A 股 → 美股 → A 股，检查指数、市场宽度和热力图不串市场。停用地图数据后检查备用来源和日期；刷新时仅请求已启用且未在取数的接口。见 [查询测试](../../apps/web/src/components/dashboard/desk-queries.test.ts)、[地图服务测试](../../apps/api/src/services/__tests__/market-map.test.ts) 和 [浏览器冒烟](../../apps/web/e2e/smoke.spec.ts)。
