# Agent 运行时、模式与工作区

> 依据：[执行引擎](../../packages/agent) · [服务与工具](../../apps/api/src/agent) · [会话服务](../../apps/api/src/agent/service.ts) · [会话路由](../../apps/api/src/routes/agent) · [交互组件](../../apps/web/src/components/agent) · [客户端](../../apps/web/src/lib/agent.ts) · [模式配置](../../apps/web/src/lib/agent-presets.ts) · [会话表](../../packages/db/src/schema/agent.ts) · [仓储](../../packages/db/src/repositories/agent.ts) · [工作区测试](../../apps/web/e2e/workspace.spec.ts)

研究入口是 `/agent`，设置、自动化和工作区是面板。模式决定工具与提示词；模型选择决定后续推理请求。成本口径见 [模型路由与用量](model-routing.md)，定时触发见 [自动化](agent-automations.md)。

## 短线擒龙

`dragon` 使用 `short-term` SKILL。方法见业务库：[生存与隔日反馈](../business/short-term-survival.md) → [梯队与节点](../business/short-term-rotation.md) → [预期差与分时](../business/short-term-expectations.md) → [接力回测边界](../business/backtest.md)。方法可以在其他模式启用，依赖由[共享能力表](../../packages/agent/src/capabilities.ts)装配；启用短线 SKILL 同时挂载 `backtest_relay`。已保存的个人正文优先于内置新版。仅主会话可用 `search_knowledge` 读业务摘要，协作成员只能使用允许的行情工具。不会自动保存预案或读取另一会话的记忆；定时开新会话若无事前预案，只能报告相对历史的偏离。

当短线观察要推广为规律或用户问到接力/反转，Agent 可主动调用只读 `backtest_relay`；工具计算本身不访问外部模型或市场。该工具固定昨日强、弱、平三组、次日开盘代理执行、时间末段留出和成本压力，不接受自由代码/筛参、不自动登记实验。默认回补模式只属于探索；`as_known` 无法达到 90% 当时可知成分覆盖就不给收益结论。模型须先报告缺失/受阻与未平仓，再解读净收益和对照，不得把历史收益包装成策略承诺。

`review_limit_ladder` 默认选最近已收盘交易日，指定尚未收盘的日期直接返回 `not_closed`。读取三个交易日的[涨停池与当日炸板池](biying.md)以及入库日线。空源、错日或重复代码不当零；范围由有出处的篮子或整个可见股池确定，在分页前统计。`brokenShare` 的分母是同日两池之和，冲突或缺池不算。隔日反馈从前日所有封板出发，日线缺失或封板价与收盘价不符不入可比样本；价格不保证复权、成交或历史时点可得。`rotation` 的 null 表示证据不足，空数组表示未触发。识别规则和爆量参数见业务正文。

[竞价与日线联动](../../apps/api/src/agent/dragon.ts)共用短时快照。仅全市场扫描在上海交易日 09:25 至 09:30 前先读取 `quote.all.cn`，非空快照当日有效比例不足 90% 时改用[券商撮合快照](biying.md#逐笔与开盘撮合)。只允许已知股票进入券商样本；窗口外只用已采集的开盘记录。`covered/universe` 是本地股票和可识别快照的覆盖，不是交易所完整性证明。`metricCoverage` 一次给出各维度可排名数；`gapVsMedian` 与量倍数分别检查样本数。未就绪或覆盖不足时列缺口；历史回看不等于当时可知。逐日留痕依赖 `@epoch/db` 的 `capture:auction`，[历史补缺](../design/jobs.md#存量补缺)不改变原始观测时刻。

[预案池](../../apps/api/src/agent/opening-focus.ts)与盘中复核共用[前日样本](../../apps/api/src/agent/prior-sample.ts)。`scan_opening_auction(prepare=true)` 不请求行情，截止时刻取当前与交易日 09:15 前二者较早。初筛要求前两日日线非 ST 沪深可比率至少 90%，强弱平都有样本。每组上限 1–40（默认 20），从两倍规模的活跃样本中保留前半名额，再按[分歧角色](../../apps/api/src/agent/focus-selection.ts)补充并按活跃度填空。五日变化需六日收盘，量倍数需历史五日至少三日，行业差需初筛池内至少三只其他同行。静态资料不保证历史时点可知。

`symbols`（1–120 个不重复代码）或只传 `plan` 的区间名单走定向路径，实时仅用 `quote.batch.cn`，每批最多 20，只接收 09:25 同价且量额相符的当日记录；不取全市补缺。`scope=focus` 的分母是原名单，`landscape` 为空；`focusSummary` 是池内观察，缺失另列。会话账本核对同样走定向路径。联动工具只查本地历史，不顺带请求全市场。

`scan_opening_auction` 按成交额、流通或总市值占比、相对近五日竞价量中位数（至少三天）等分别排序，比例为小数。仅有存档量时不虚构成交额。`find_theme_leaders` 需要附出处的成分列表，否则只按行业初筛。近五日完整样本至少三只，首个涨幅达 3% 的交易日与首次三分之二上涨日比较，至少两日与半数其他成员同涨且五日收益为正。规则是研究假设，不能识别资金身份或日内介入时间。[边界测试](../../apps/api/src/agent/dragon.test.ts)覆盖时钟、规模归一化与先行顺序。

无题材名单时优先取目标日 09:30 前且查询时已同步的 `instrument_industries` 行业，缺失回退标的静态行业。行业表没有历史版本，不能当作历史成分证明。`find_theme_leaders` 的 `status` 描述日线对照是否成立，`auctionStatus` 独立标明竞价可用性；对照组数、达到样本要求的组数与展示数分开。

`compare_intraday_event` 对照今日 2–5 只股票指定分钟的价格，前后各 1–30 分钟，默认 5 分钟。复用[分时契约](intraday.md)，不同交易日、跨午休、缺点或未到的时点不插值，不自动扫描事件。竞价、联动、梯队与分时结果共用表格报告。运行 `pnpm --filter @epoch/api test src/agent/short-term.test.ts src/agent/dragon.test.ts src/agent/presets.test.ts src/routes/knowledge.test.ts` 验证工具、权限装配、检索与截面边界，无需真实模型或行情许可。

竞价工具可接收 `plan` 做显式区间比较，不能作为模式默认参数。要求目标日一致、声称的记录时间早于上海 09:15，含出处与不重复的标的区间（比例小数、含边界）。比较在 `symbols` 过滤后、排名分页前进行。超时或错日不算；没有有效涨幅为未知。结果标为外部提供、未经验证，不构成不可变的事前存证。

竞价默认排序 auto 选择有效数最多的单一指标，并返回请求和实际排序；显式指定时即使空榜也不偷换。landscape 在按代码筛选和分页前计算。出现实时成交时只取实时有效涨幅，不用存档填充；没有实时记录则明确存档口径。昨日有可比日收益的样本按上下各 20% 分组、保留边界并列，切点重合不分组，今日缺值不改变原组。行业展示要求至少五个有效涨幅且覆盖过半（含半数）。来源失败仅显示类别和 HTTP 状态，无有效涨幅不推断强弱。

### 资金行为与预案复核

`review_market_regime` 是短线 SKILL 的只读日线环境工具，使用[共同数据窗口](../../apps/api/src/agent/relay-tape.ts)和[回测分组函数](../../packages/quant/src/relay.ts)。前后各 3–15 个已收盘交易日，默认各 5 日。每个观察日先固定前两日有效的沪深非 ST 样本，`as_known` 再限制信号在当日上海 09:15 前入库。信号池占当前股池、观察日有效数占信号池、组内有效数占原组都至少 90%，每组至少 `minMembers`（默认 10）。原始日线只读一次，按日计算后只保留摘要和数据指纹。各组独立列覆盖，只有三组同时有效才入窗口；任一窗口无配对日为 `insufficient_data`，部分缺失为 `partial`，都不给 `shift`。报告保留逐日分母，缺失不是零。用 `pnpm --filter @epoch/api test src/agent/relay-backtest.test.ts src/agent/team/runs.test.ts` 验证数据指纹、入库界线和会话路由。

指定有依据的 `basket` 时，`find_theme_leaders.rotation` 单独报告[题材活跃份额](../business/short-term-rotation.md#第一名易位不一定是资金转移)，不依赖领涨候选数量。静态行业代理不做此比较。`replay_opening_pressure` 的有向响应只用各段自身起止价；主动差绝对值低于 `pressureFloor`（默认 0.10）或缺起点时为 null。验证：`pnpm --filter @epoch/api test src/agent/dragon.test.ts src/agent/short-term.test.ts`。

`replay_opening_pressure` 随短线 SKILL 启用，按已收盘日期和 1–3 只固定沪深股票串行请求[历史逐笔](biying.md#逐笔与开盘撮合)。不开放给并行协作席位，防止重复付费。每段 3–10 分钟，默认从 09:30 开始连续两段各 5 分钟，左闭右开。每分钟有记录、最后 30 秒有样本才给价格；方向明确金额至少占 80% 才计算主动差占比。重复秒、错日、缺撮合保留缺失，拒绝或限流停止批次。成交方向按供应商标签，成交额是价乘股数的估计。验证：`pnpm --filter @epoch/api test src/agent/short-term.test.ts`。

`review_participation` 复核一个固定沪深样本。可给 2–9 个代码；默认使用目标日上海时间 09:30 前入库的前两个交易日日线，剔除名称以 ST 或 *ST 开头者，分为昨日涨幅至少 5%、跌幅至少 5%、绝对涨跌小于 2% 三组，分别按昨日成交股数乘前一日收盘价取 1–3 个，默认各 3 个。此处是活跃度代理，不是成交金额、涨停认定、市场宽度或随机抽样。首观察点默认 09:45，结束点默认取请求开始前最新已结束的五分钟边界；通过 `equity.minute_bars.cn` 请求前一交易日至目标日、最多 100 根五分钟线，必盈可用时优先；回退源若只有最新窗口，仍校验覆盖，不以近期数据冒充目标日。行内保留 `usedId` 和 `degraded`。名称、标记仍属当前静态资料，历史回看不能作为完整时点证明；再次跟踪要显式传首次名单。

按上个交易日 15:00 与当日 09:35 起逐根校验，午休不造线。错码、缺根、关键点无成交、同日重复时钟、昨收口径冲突均保留缺失行，不用其他股票补位。显式名单若缺历史日线，可用分钟昨收计算当日表现，但昨日涨幅为未知。按[分时契约](intraday.md)串行读取，遇封锁或限流停止余下标的。`compare_intraday_event` 仍只处理单事件前后，不能代替固定名单复盘。运行 `pnpm --filter @epoch/api test src/agent/participation.test.ts src/agent/presets.test.ts` 检查入组、缺数、未完成线和新旧受损者。

旧题材复核用 windows：将所选交易日末尾切为两个等长窗口，奇数时舍最早一日。每段至少三日且每日均可比才给出前后变化；否则只列覆盖和可用统计。比较的是每日组间强涨率差、重挫率差、宽度差与配对收益差的中位数，不使用次日结果，不自动判定买卖或策略寿命。

`compare_attention_cohort` 按[业务口径](../business/short-term-rotation.md)对照名称、地域、产业或其他叙事。名字按给定字面子串取并集，其他类型要求成分和出处；排除触发股。按前收乘当前总股本从小到大匹配，同板、同涨跌幅标记且 ST 名称标记相同，规模相差不超过 1.25 倍，一对一不放回。先配对再看当日结果，不能因当日缺数重选。字段是当前快照，不是历史股本、历史成分或完整风险标记。规模两端按当日可分组样本各取 20%，不与配对检验混淆。

`sessions` 取 1–45 个收盘日，每日重配；`rolling` 只纳入有触发股收益且至少 3 对可比的日期。总数按股票日，不当作独立实验。`timeline` 显示末至多 5 日，关系计数看末 5 个交易日，明细保留头尾。`threshold` 是强涨与重挫的绝对收益线，默认 0.05；次日只看紧邻交易日，不以未来涨跌决定入组。历史次日证据与事件日判断分开。`inspect_active_flow` 按[主动成交口径](biying.md)读取一只股票的已收盘数据；缺失不能由量价猜出净方向。两项均可在成员模式中只读使用，未授予成员预案读写权。

内置 `dragon` 显式启用 `short_term_ledger`，其他模式仅勾选 SKILL 不会获得此能力；禁用后隐藏会话入口。只解析当前用户命令，界面只填草案，不自动发送。详见[预案命令](../business/short-term-expectations.md)与[数据库边界](../design/database.md)。当日已有阶段记录时读取原值；没有任何有效观察时可重试，部分缺口保留。模型名是用户的研究模式标签，不是 LLM ID。账本输出的正负按可比标的收盘涨跌中位数划分，不等同于区间命中或盈亏。不跨会话自动调度，不改写知识、SKILL 或记忆。

验证：`pnpm --filter @epoch/api test src/agent/attention.test.ts src/agent/short-plan.test.ts src/agent/team/runs.test.ts` 检查配对、强弱两端、后验隔离、资金分档、会话与冻结边界。`apps/web/e2e/workspace.spec.ts` 检查启停与模板。

短线验证：`pnpm --filter @epoch/quant test src/relay.test.ts` 核对成交、费用、无前视和退出延迟；`pnpm --filter @epoch/api test src/agent/relay-backtest.test.ts src/agent/team/runs.test.ts` 核对入库截点、报告与指纹、模式权限和模拟会话。演示模型问“昨日强股接力有优势吗”应返回回测而非询问个股；这不代表真实模型每次都调用。

## 一次研究如何执行

会话详情和 SSE 快照的 `enabledTools` 来自运行时实际工具列表，决定团队审查、记忆、快捷建议和后续操作是否可用。新会话模式选择器不改变当前会话授权。关闭工具不抹去历史结果；切换会话时核对入口和历史卡片。

[技能依赖](../../packages/agent/src/capabilities.ts)与手动选择、内置 MCP 组取并集，不自动执行工具或授予显式授权能力。关闭技能只撤回其依赖，其他来源仍有效。MCP 成员在组目录管理。工具用 [Report](../../packages/agent/src/report.ts) 返回 `candles`、`series` 或 `table`，对话和轨迹共用渲染。用 [工具测试](../../apps/api/src/agent/tools.test.ts)验证结构和缺数据响应。

模式参数在运行时按「模型显式值 → 模式默认值 → 工具内置默认值」合并后校验。`compact_context` 是例外：[压缩策略](../../apps/api/src/agent/compression.ts)只从模式读取。默认在估算消息量达到上下文窗口 80% 时尝试压缩，可设 20–95%，预留不足时提前触发。预留量上限为窗口一半，近期原文保留目标上限为有效触发点一半。短会话和不可切分的工具调用可能不产生摘要。模式禁用工具后不自动压缩。

内置模式可按账号保存个人配置，模式 ID 保持不变。工具、SKILL 和 MCP 详情可同时打开；编辑后统一保存模式，新会话读取对应工具默认参数和 SKILL 正文。模型显式参数优先。验证时用两个账号分别读取同一模式，并检查未修改的模式仍使用默认值。

轨迹顶部按事件顺序展示用户、模型、工具三条横向泳道。色块表示事件而非真实耗时；模型发起调用，工具返回结果。点击色块定位到下方事件，点击行查看参数、模型、耗时与结果。搜索同时过滤泳道与列表。

一次运行可含多轮。每轮先生成模型消息，再执行工具并写入结果。`message_update` 只表示流式进度；`message_end` 才形成完整消息。`turn_end` 不等于 `agent_end`：模型可能还要读取工具结果，或有排队输入。排查时在 [三泳道图](../../apps/web/src/components/agent/trace-model.ts) 中用调用 ID 对齐模型请求和工具结果，不能仅靠时间先后配对。

## 专家模式（preset）与 SKILL / MCP

短线的连续复盘见[竞价订阅](agent-automations.md#竞价订阅)。普通压缩保留最近上下文，跨日复盘则直接使用证据摘要替换旧轮次，不额外调用模型生成摘要。自动任务不能凭历史对话调用记忆写入、个人账本、保存报告等需交互授权的工具。

登录后通过 `/agent?session=<id>` 直接打开有权访问的会话，链接不包含凭据。Agent 页的「模式」下拉绑定会话创建时的 `presetId`（`agent_sessions.preset_id`）。
内置模式：标准 / PTC / 短线擒龙 / 极简 / 创造；用户可在「管理模式」里自建，字段：名称、说明、系统提示词偏好、工具白名单、SKILL 集、MCP 集。

运行期装配（`apps/api/src/agent/presets.ts` + `service.loadRuntime`）：

1. **系统提示词** = 基础领域提示 + `## 专家模式：<name>` 偏好 + `## 启用的 SKILL`
   （每个 SKILL 一段方法提示词，来自内置 SKILL 目录）；
2. **工具** = 工具白名单（空 = 默认工具，`__none__` = 无直接授权）∪ SKILL 依赖 ∪ 所选 MCP 服务器的工具组；显式授权类工具不能由依赖隐式打开。例如选
   `epoch-research` MCP 会在受限白名单上追加回测/验证/自选股工具；
3. 未识别的 tools / skills / mcpServers 在创建与更新时返回 400
   （`INVALID_TOOL / INVALID_SKILL / INVALID_MCP`）。

目录端点 `GET /api/v1/agent/tools` 返回 `tools`、`skills`、`mcpServers` 三个目录，
Agent 页编辑器据此渲染勾选项。SKILL 目录当前是内置提示词模块；MCP 目录用内置工具组
代表已注册能力，不等于连接任意外部服务器。对外暴露的 [MCP 接口](mcp.md) 是另一条链路。

模式被删除后，重新装配的会话回退到标准模式。标准工具集可能比原白名单更宽，不能用删除模式代替撤销权限。

## 研究能力

`search_knowledge` 只检索[业务知识库](knowledge.md)，绝不搜索工程文档。演示模型使用「查知识库：市场宽度」。工具返回文章标题、版本、摘要与链接，不代表实时行情。`save_report` 的原始文件留在工作区。`propose_finding` 只给出候选结论，不能直接写入知识库。演示模式可输入「提炼知识：结论｜依据｜适用边界」；真实模型在用户要求时提炼。确认、去重和修订统一走[知识库编辑器](knowledge.md)。

工具目录、模式校验和会话装配共用 `AgentService.tools()`；编辑器与服务端使用 `enabledTools` 计算生效工具。`optIn` 工具必须显式勾选，空名单和 MCP 组都不会自动开启。保存自定义模式后新建会话使用。旧会话可能仍持有已加载的定义。

- `ask_user` 返回问题和选项，等待用户回复。仅最新问题可点击，历史结果保留在对话中。
- 会话内[研究记忆](../../apps/web/src/components/agent/memory-view.tsx)与工具共用[记忆查询](../../apps/api/src/agent/memory.ts)。按账号和会话隔离，最近 30 条可召回。迁移 0028 保留旧记录但不自动分配。记忆不代表授权。验证同账号新会话、分支和跨账号均不共享。
- `team_review` 使用原有研究团队、冻结数据约定和人工审批；不会自动批准，也不会读取其他账户的持仓。角色用量计入当前运行时预算，持久化账本按团队运行 ID 记录。
- `team_collaborate` 默认关闭。在 Leader 模式的工具浮窗编辑成员，保存后以该模式新建会话。成员分工与成果交换见[团队协作边界](team-roles.md#leader-协作与审查的边界)。

## 执行限制与会话恢复

- `AgentOptions.maxParallelTools` 默认 4；`maxToolCallsPerTurn` 默认 32。超限或同一轮重复的调用 ID / 索引会使整批失败，不执行其中的工具。串行工具仍强制整批串行；并行结果按请求顺序写入会话。
- 自定义 `StreamFn` 必须发送 `done` 或 `error`。流提前结束时保留已生成文本并标记失败，不执行或回放未完成的工具调用。会话在每次请求模型前检查剩余预算；已发出的单次请求仍可能超出剩余额度。
- 运行中按 Enter 插话，在当前回合后生效；「排队追问」等本次工具链和回答结束后再处理。取消或失败时清空尚未处理的输入，不带入下一次运行。
- SSE `snapshot` 包含 `seq`、已落入会话的 `messages`、可选的 `streaming` 以及本回合的 `liveRuns`。每次重连先替换快照再处理后续事件，不能沿用旧连接的序号。运行中的临时进度仅存于内存，不跨服务重启恢复。

## 工作区与模型

- 工作区是账号内的会话目录。左栏选择新会话模式，再用目录上的加号创建会话；会话行的菜单负责移动、改名、分支、归档、恢复、文件和永久删除。窄屏及浮窗用抽屉访问同一目录。旧会话和未分组的会话归入默认工作区（`workspaceId=null`）。自建工作区只能在没有任何会话（包括归档）的情况下删除。
- 文件按会话隔离。`save_report` 写入 Markdown 文件，同名覆盖；演示模式输入「保存报告」可保存最近的文字回答。文件可预览和下载，不接受本机文件路径。移动会话只改变目录归属。永久删除会话级联移除其消息、压缩记录及文件，同时删除本会话记忆，不影响同目录的其他会话、下载副本及独立分支。
- 归档后可以浏览和恢复，不能发送新消息。分支继承目录、模式、模型和思考强度，在一个事务中复制当前对话及会话文件，重新生成消息和文件 ID，无共享文件引用。`GET /api/v1/agent/sessions/{id}/workspace` 读取文件，同路径 POST 处理会话命令；目录的创建、重命名和删除走 `POST /api/v1/agent/workspaces`；删除必须确认同一会话 ID。
- 模型列表来自[路由配置](model-routing.md)中的主模型、快速模型和深度模型，去重后仅一项时禁用切换。切换只影响该会话后续请求，不修改历史消息的模型标记。`compact_context` 按工具白名单启用，输入「压缩上下文」请求在工具结果写入后执行；自动上下文保护独立运行。

## 新增工具与报告

1. 行情计算在 [市场工具](../../apps/api/src/agent/tools.ts) 中声明，依赖会话的能力在 [研究工具](../../apps/api/src/agent/capabilities.ts) 中声明。用 Zod 约束输入，明确默认授权、串并行行为、数据范围与副作用。需要用户身份的操作从服务上下文获取所属账号。
2. `content` 给模型，`details` 给界面与持久化。两者必须来自同一结果。表格和曲线遵循 [报告协议](../../packages/agent/src/report.ts)，复用 [渲染器](../../apps/web/src/components/agent/report-view.tsx)。新增区块时同时考虑空结果、旧版本和未知结构。
   回测报告可附 `notice`，由统一渲染器固定呈现数据与执行边界；回测工具中文名、参数说明和图表标签也要进入中英文词典及工具卡。
3. [市场筛选](../../apps/api/src/agent/screen.ts) 按市场当地日期过滤可用报价，先筛选和排序再限量。涨跌幅输入为比率，3% 对应 0.03；展示数不等于匹配数。它不是 [独立选股 API](screener.md)。
4. 用 [执行引擎测试](../../packages/agent/src/__tests__/agent.test.ts) 检查中断、顺序和并发，用 [会话集成测试](../../apps/api/src/agent/team/runs.test.ts) 检查授权、持久化与分支隔离。演示模型需要独立的 [意图映射](../../packages/agent/src/providers/mock.ts)，不能据此推断真实模型表现。

## 多因子研究

`discover_market` 是只读工具，按市场从 [日线仓储](../../packages/db/src/repositories/candles.ts) 一次读取每个股票（加密市场为 crypto）的最近 21 根日线。按 UTC 日标签取最新有效截面，选择覆盖最多的同日期序列；覆盖并列不排名。排除量价无效、历史不足、过期或窗口错位样本。只短暂缓存未筛选的因子快照，后续条件不改变基准或污染缓存。

筛选条件取交集，先计算行业命中数和宽度，再截取候选；行业优先用同步分类，缺失时用标的自身分类。详见 [业务口径](../business/screening.md) 与 [因子测试](../../apps/api/src/agent/discovery.test.ts)。演示模型支持量价快捷提问；点击候选触发走势图与指标复核，仍受当前模式允许的工具限制。
