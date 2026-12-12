# 路线图

路线图按"能不能支撑下一阶段的产品"排序，而不是按技术新鲜度。

## 已完成（v0.1 基础框架）

- [x] pnpm workspace + Turborepo + 依赖 catalog
- [x] Next.js 16 / React 19 / Tailwind v4 设计系统
- [x] Hono + Zod OpenAPI + Scalar 文档
- [x] Drizzle + PGlite / Postgres 双驱动 + 迁移体系
- [x] Better Auth 邮箱密码 + 会话 + 用户级 watchlist
- [x] 合成行情生成器（确定性、可复现）与 49 个标的
- [x] 指标库（SMA / EMA / RSI / MACD / Bollinger / ATR / 波动率 / 回撤 / 夏普）
- [x] 回测引擎（次日开盘成交、费用、滑点、整手、基准）
- [x] 仪表盘 / 行情筛选 / 标的详情 / 回测实验室 / 登录注册
- [x] Vitest 单元 + API 集成测试，Playwright E2E
- [x] 结构化日志、请求 ID、健康检查、CI

## 已完成（v0.2 Agent Harness）

- [x] `@epoch/agent`：流式模型/工具循环与事件协议（参照 pi）
- [x] 工具协议：Zod 校验、并行/串行、超时、before/after hooks、termination
- [x] steering / follow-up 队列、abort、最大 turn 限制
- [x] 上下文压缩（自动 + 手动）与 summary checkpoint
- [x] 会话持久化（Postgres / PGlite）与 runtime 懒加载
- [x] SSE 实时流、工具卡片、Markdown 消息、Research Copilot 页面
- [x] mock provider（离线、确定性）与 OpenAI-compatible provider
- [x] Agent 单测、API 集成测试、浏览器 E2E

## 已完成（v0.3 市场模块）

- [x] `MarketModule` / `MarketRegistry`：定义、交易日历、时区时段、规则、标的目录
- [x] A 股默认市场：上交所 / 深交所 / 北交所，27 个标的，100 股整手，±10%/20%/30%
- [x] 美股 / 港股 / 加密模块，统一沿用同一套 provider、种子、API 与 UI
- [x] 时区感知的开盘 / 午休 / 收盘 / 下一事件；A 股节假日演示日历
- [x] 合成日线按市场日历生成，A 股按涨跌停截断；1h 按市场时段生成
- [x] API `/markets`、`market` 过滤、市场概览/自选/Agent 工具默认 A 股
- [x] 仪表盘与行情页市场切换器；A 股符号 `/symbols/600519.SH`
- [x] 市场模块文档与单测

## 已完成（v0.4 多语言与主题）

- [x] 类型化中英字典 + `useI18n()`；key 与占位符由单测强制对齐
- [x] 全部页面、布局、Agent、回测与错误页接入翻译，无硬编码文案
- [x] 语言与主题存 cookie，Server Component 读取后渲染首屏 `lang` / `data-theme`
- [x] 深色 / 浅色 / 跟随系统三态主题；`themeInitScript` 消除闪白
- [x] 图表订阅 `resolvedTheme`，切换主题时重建并同步配色
- [x] 偏好设置菜单（右上角）与键盘可关闭
- [x] web 单测（Vitest）+ 偏好 E2E（中英切换、刷新保持、深浅主题）
- [x] 双主题对比度与横向溢出自动审计
- [x] 架构约束文档化：契约单一来源、依赖单向、seam、页面薄组件纯

## P0 — 真实数据

- [ ] `MarketDataProvider` 的 Tushare / AkShare / Polygon / Yahoo 实现（A 股优先）
- [ ] 增量 ingest 任务（pg-boss 或独立 worker），失败重试与幂等
- [ ] 交易所官方交易日历（半日市、临时休市、新股无涨跌幅期）
- [ ] K 线修复与缺口检测
- [ ] Timescale hypertable + continuous aggregate（1w / 1M 物化）
- [ ] 数据质量面板（最新时间、缺口、异常值）

**验收**：接入一个真实源后，仪表盘与标的页无需改代码即可显示真实行情。

## P1 — 实时与协作

- [ ] SSE 报价流，前端合并进 TanStack Query 缓存
- [ ] 图表增量 `series.update()`
- [ ] Agent provider 级重试、退避与 overflow 自动恢复
- [ ] Agent 工具权限审批（beforeToolCall 已预留）
- [ ] 会话树 / 分支摘要（对齐 pi 的 `/tree`）
- [ ] 自选列表前端增删改（API 已就绪）
- [ ] 多自选列表、排序、拖拽
- [ ] 用户偏好（主题、默认周期、涨跌颜色）
- [ ] 限流、审计日志、邮箱验证与密码重置

**验收**：两个浏览器会话可同时看到报价更新与自选变更。

## P2 — 研究能力

- [ ] 策略库（均线、动量、均值回归、波动率目标）
- [ ] 参数扫描与 walk-forward
- [ ] 组合回测（多标的、权重、再平衡）
- [ ] 风险归因（行业/因子/个券）
- [ ] 结果持久化与分享链接
- [ ] Notebook 式研究（导出 Parquet / DuckDB）

**验收**：研究员可以在 UI 中保存一次参数扫描并复现结果。

## P3 — 平台化

- [ ] 正式行情 entitlement 与权限模型（RBAC）
- [ ] 多租户（工作区、成员、角色）
- [ ] Webhook / 开放 API key
- [ ] 通知（价格提醒、回测完成）
- [ ] 移动端（复用 core 与设计 token）
- [ ] 国际化（中/英）与本地化数字格式

## 技术债与改进

- [ ] 将 `TtlCache` 抽象为可插拔 cache，提供 Redis 实现
- [ ] `PgDatabase` 的驱动联合类型收敛为显式端口接口
- [ ] API 响应压缩与 ETag
- [ ] OpenTelemetry traces + metrics
- [ ] 数据库连接池与 statement timeout 配置
- [ ] 迁移在部署流水线中单独执行，而非应用启动时
- [ ] 视觉回归测试（Playwright screenshot diff）

## 非目标（当前阶段）

- 逐笔成交（tick）与订单簿
- 实盘交易/下单
- 合规报表
- 自研图表渲染引擎

这些能力会显著改变数据模型与合规边界，应在产品验证后再引入。
