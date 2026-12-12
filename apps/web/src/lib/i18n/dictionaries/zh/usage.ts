/**
 * Cost report (`/usage`): token spend per session, per role and per event.
 *
 * The copy keeps the honesty rule of the API: a number is either measured
 * (`usage.estimate.measured`) or estimated (`usage.estimate.estimated`), and
 * "attribution not available yet" is a normal state rather than an error —
 * the page is allowed to ship before the API grows `byRole` / `events`.
 */
export const usage = {
  "usage.eyebrow": "成本 · 分摊",
  "usage.title": "用量报表",
  "usage.subtitle":
    "Agent 会话的 token 消耗与角色分摊：总用量、实测与估算分开呈现，预算是否有风险一眼可见。",
  "usage.badge": "usage · 成本",
  "usage.loading": "正在聚合用量…",
  "usage.footer.note":
    "用量由落库对话重放得出：provider 报告过的记为「实测」，字符数换算记为「估算」；这里不是账单金额。",
  "usage.footer.apiDocs": "用量 API 文档",

  "usage.signIn.title": "登录后查看用量报表",
  "usage.signIn.body":
    "用量按账户隔离，未登录无法读取；登录后可查看总会话、角色分摊、最近事件与会话预算。",
  "usage.signIn.action": "登录 / 注册",
  "usage.error.title": "用量读取失败",
  "usage.error.unavailable": "用量接口暂不可用（503）：Agent 运行时尚未配置 provider。",

  "usage.empty.title": "还没有用量记录",
  "usage.empty.body":
    "与研究助手对话后，token 消耗会按会话、角色与事件聚合到这里；估算用量同样计入。",

  "usage.totals.title": "总览",
  "usage.totals.subtitle": "总消耗 = 实测 + 估算；估算来自字符数换算，用于预算预警而不是对账。",
  "usage.totals.total": "总消耗",
  "usage.totals.real": "实测 tokens",
  "usage.totals.estimated": "估算 tokens",
  "usage.totals.totalHint": "含实测与估算",
  "usage.totals.realHint": "provider 报告",
  "usage.totals.estimatedHint": "字符换算",
  "usage.totals.sessions": "{count} 个会话",
  "usage.totals.events": "{count} 次调用",
  "usage.totals.hint.api": "实测 / 估算由 API 聚合返回。",
  "usage.totals.hint.roles": "实测 / 估算按角色归因汇总；包含不落在会话里的团队角色调用。",
  "usage.totals.hint.sessions":
    "实测 / 估算按会话 estimated 标记拆分：含估算的会话整体计入估算侧。",
  "usage.totals.noUsage": "暂无 token 用量",
  "usage.totals.measuredShare": "实测占比 {percent}",
  "usage.totals.estimatedShare": "估算占比 {percent}",

  "usage.budget.title": "会话预算",
  "usage.budget.session": "最近会话：{title}",
  "usage.budget.usage": "已用 {used} / {limit} tokens",
  "usage.budget.remaining": "剩余 {remaining} tokens",
  "usage.budget.percent": "使用率 {percent}",
  "usage.budget.unlimited": "未设置上限",
  "usage.budget.exhausted": "预算已用尽",
  "usage.budget.unavailable": "预算信息暂不可读：不影响总量与会话列表。",

  "usage.roles.title": "按角色",
  "usage.roles.subtitle":
    "角色归因来自多角色调用（研究团队 / 子代理）；每个角色的实测与估算 tokens 分开计算。",
  "usage.roles.columns.role": "角色",
  "usage.roles.columns.calls": "调用",
  "usage.roles.columns.tokens": "tokens",
  "usage.roles.columns.real": "实测",
  "usage.roles.columns.estimated": "估算",
  "usage.roles.columns.share": "估算占比",
  "usage.roles.count": "{count} 个角色",
  "usage.roles.calls": "{count} 次调用",
  "usage.roles.estimatedShare": "估算 {percent}",
  "usage.roles.tokenShare": "占比 {percent}",
  "usage.roles.totalHint": "合计 {total} tokens；实测与估算分开绘制。",
  "usage.roles.unknown": "未标注角色",
  "usage.roles.empty.title": "暂无角色归因",
  "usage.roles.empty.body":
    "只运行过单人对话时没有角色分摊；发起一次团队研究后，这里会出现 proposer / implementer / critic / replicator。",
  "usage.roles.unavailable.title": "角色归因暂不可用",
  "usage.roles.unavailable.body":
    "当前 API 版本尚未返回 byRole 字段；会话与总量仍然可用，API 升级后此区块会自动出现。",

  "usage.role.assistant": "助手",
  "usage.role.user": "用户",
  "usage.role.tool": "工具",
  "usage.role.system": "系统",
  "usage.role.proposer": "提议者",
  "usage.role.implementer": "实现者",
  "usage.role.critic": "批评者",
  "usage.role.replicator": "复现者",
  "usage.role.factChecker": "事实核查",
  "usage.role.portfolioManager": "组合经理",

  "usage.sessions.title": "按会话",
  "usage.sessions.subtitle": "最近 {count} 个会话，最新在前；展开可查看会话 ID 并跳转到研究助手。",
  "usage.sessions.columns.session": "会话",
  "usage.sessions.columns.model": "模型",
  "usage.sessions.columns.used": "用量",
  "usage.sessions.columns.estimated": "计量",
  "usage.sessions.columns.updatedAt": "更新时间",
  "usage.sessions.expand": "展开会话",
  "usage.sessions.collapse": "收起会话",
  "usage.sessions.id": "会话 ID",
  "usage.sessions.open": "打开研究助手",
  "usage.sessions.empty.title": "还没有会话",
  "usage.sessions.empty.body": "在 /agent 发起第一次对话后，用量会出现在这里。",
  "usage.sessions.count": "{count} 个会话",

  "usage.events.title": "最近事件",
  "usage.events.count": "{count} 条事件",
  "usage.events.subtitle": "最近 {count} 次模型调用（最多 20 条），用于核对用量来源。",
  "usage.events.columns.role": "角色",
  "usage.events.columns.model": "模型",
  "usage.events.columns.tokens": "tokens",
  "usage.events.columns.estimated": "计量",
  "usage.events.columns.createdAt": "时间",
  "usage.events.empty.title": "暂无事件",
  "usage.events.empty.body": "还没有可展示的调用事件；发起一次对话后会按时间倒序出现。",
  "usage.events.unavailable.title": "事件流暂不可用",
  "usage.events.unavailable.body":
    "当前 API 版本尚未返回 events 字段；总量与会话列表仍然可用，API 升级后此区块会自动出现。",

  "usage.estimate.measured": "实测",
  "usage.estimate.estimated": "估算",
} as const;
