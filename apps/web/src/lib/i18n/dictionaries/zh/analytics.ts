/**
 * L5 analytics surface (`/analytics`): approximate Brinson attribution and the
 * Alpha-decay monitor.
 *
 * The vocabulary encodes the API's honesty rules: `unavailable` means "the
 * evidence is not there" and is never rendered as a zero; `residual` /
 * `consistent` say how far the holdings decomposition is from the NAV move; and
 * the approximate method is called out as approximate, never as standard
 * industry Brinson.
 */
export const analytics = {
  "analytics.title": "归因",
  "analytics.subtitle":
    "用账户已落库的净值、最新组合快照与基准指数收盘价，回答「超额收益从哪来」；证据不足一律显示「暂不可用」，不编造 0%。",
  "analytics.badge": "归因 · Alpha 衰减",
  "analytics.apiDocs": "归因 API 文档",
  "analytics.footer.note":
    "归因为 symbol 级近似 Brinson 分解：基准权重是等权代理、基准收益取指数区间收益；残差与一致标记说明分解与 NAV 的偏差。",

  "analytics.form.title": "查询参数",
  "analytics.form.subtitle": "账户 ID 是模拟盘账户 UUID；基准必须是指数标的（默认 000300.SH）。",
  "analytics.form.account": "账户 ID",
  "analytics.form.accountPlaceholder": "粘贴 UUID",
  "analytics.form.accountInvalid": "账户 ID 需要是 UUID。",
  "analytics.form.benchmark": "基准",
  "analytics.form.days": "归因窗口",
  "analytics.form.daysOption": "{days} 个净值观测",
  "analytics.form.submit": "查询归因",
  "analytics.form.recent": "本浏览器记住的模拟盘账户",
  "analytics.form.recentEmpty": "还没有记住的账户；在模拟盘页打开账户后会出现在这里。",
  "analytics.form.querying": "查询中…",

  "analytics.signIn.title": "需要登录才能读取归因",
  "analytics.signIn.body":
    "归因会暴露账户与策略表现，属于受保护读取：配置了 auth 的部署需要登录；本地 auth=null 的部署直接放行。",
  "analytics.signIn.action": "登录",

  "analytics.empty.title": "输入账户 ID 开始归因",
  "analytics.empty.body":
    "归因与 Alpha 衰减都按账户计算：先粘贴一个模拟盘账户 UUID，或从记住的账户中选择一个。",
  "analytics.unavailable.title": "暂不可用",
  "analytics.error.title": "归因读取失败",
  "analytics.error.unauthorized": "需要登录：请先登录后重试。",
  "analytics.error.notFound": "账户不存在（404）：确认 UUID 后重试。",
  "analytics.error.invalid": "请求被拒绝（400）：账户 ID、基准或窗口不合法。",
  "analytics.error.generic": "读取失败：接口未就绪或网络异常，请稍后重试。",

  "analytics.attribution.title": "收益归因",
  "analytics.attribution.subtitle":
    "窗口内组合 / 基准 / 超额收益，以及 allocation、selection、interaction 三项分解。",
  "analytics.attribution.status.ok": "可用",
  "analytics.attribution.status.unavailable": "暂不可用",
  "analytics.attribution.portfolio": "组合收益",
  "analytics.attribution.benchmark": "基准收益",
  "analytics.attribution.active": "超额收益",
  "analytics.attribution.allocation": "配置 allocation",
  "analytics.attribution.selection": "选股 selection",
  "analytics.attribution.interaction": "交互 interaction",
  "analytics.attribution.effects": "效应分解",
  "analytics.attribution.total": "合计",
  "analytics.attribution.residual": "残差",
  "analytics.attribution.residualHint": "超额收益 −（三项之和）；仅用于对账，不参与归因。",
  "analytics.attribution.consistent": "与 NAV 对账一致",
  "analytics.attribution.inconsistent": "与 NAV 不一致",
  "analytics.attribution.consistentUnknown": "无法对账（缺权重或价格）",
  "analytics.attribution.method": "方法",
  "analytics.attribution.method.approximate": "近似 Brinson：不是标准行业 Brinson 分解",
  "analytics.attribution.method.approximateBody":
    "仓库没有指数成分股：基准权重是已定价持仓的等权代理，每个分段的基准收益都取指数区间收益。所有数字都是近似值，不能当作标准归因结论。",
  "analytics.attribution.caveats": "假设与限制",
  "analytics.attribution.note": "说明",
  "analytics.attribution.warnings": "提示",
  "analytics.attribution.window": "窗口",
  "analytics.attribution.windowValue": "{from} → {to} · {count} 个观测",
  "analytics.attribution.benchmarkMeta": "基准 {symbol} · {name}",
  "analytics.attribution.snapshot": "组合快照",
  "analytics.attribution.snapshotValue": "{name} · {asOf}",
  "analytics.attribution.snapshotSource.account": "账户账本",
  "analytics.attribution.snapshotSource.latest": "最新账本（回退）",
  "analytics.attribution.coverage": "覆盖度",
  "analytics.attribution.coveragePriced": "已定价 {priced} / {positions} 个持仓",
  "analytics.attribution.coverageWeight": "纳入权重",
  "analytics.attribution.coverageCash": "现金权重",
  "analytics.attribution.coverageMissing": "缺价格：{symbols}",
  "analytics.attribution.coverageUnknown": "缺权重：{symbols}",
  "analytics.attribution.segments.title": "分段分解",
  "analytics.attribution.segments.subtitle": "按标的（symbol）分段；现金段的基准权重为 0。",
  "analytics.attribution.segments.col.name": "分段",
  "analytics.attribution.segments.col.portfolioWeight": "组合权重",
  "analytics.attribution.segments.col.benchmarkWeight": "基准权重",
  "analytics.attribution.segments.col.portfolioReturn": "组合收益",
  "analytics.attribution.segments.col.benchmarkReturn": "基准收益",
  "analytics.attribution.segments.col.total": "合计",
  "analytics.attribution.segments.cash": "现金",
  "analytics.attribution.segments.empty": "没有可分解的分段。",

  "analytics.alpha.title": "Alpha 衰减",
  "analytics.alpha.subtitle":
    "滚动 Sharpe 与比较窗口内的峰值比较，判断 alpha 是否衰减，以及该 keep / deweight / downgrade。",
  "analytics.alpha.status.ok": "健康",
  "analytics.alpha.status.decay": "衰减",
  "analytics.alpha.status.halt": "停用",
  "analytics.alpha.current": "当前 Sharpe",
  "analytics.alpha.reference": "参考 Sharpe",
  "analytics.alpha.ratio": "衰减比率",
  "analytics.alpha.thresholds": "阈值：decay ≤ {decay} · halt ≤ {halt}",
  "analytics.alpha.action": "建议动作",
  "analytics.alpha.action.keep": "保持",
  "analytics.alpha.action.deweight": "降权",
  "analytics.alpha.action.downgrade": "降级 / 停用",
  "analytics.alpha.window": "比较窗口",
  "analytics.alpha.lookback": "滚动子窗口",
  "analytics.alpha.annualization": "年化系数",
  "analytics.alpha.asOf": "截至",
  "analytics.alpha.observations": "净值 {nav} · 收益 {returns} · 滚动 {rolling}",
  "analytics.alpha.sufficient": "样本足够",
  "analytics.alpha.insufficient": "样本不足（少于 {window} 个滚动观测），结论仅供参考",
  "analytics.alpha.reasons": "说明",
  "analytics.alpha.reasons.none": "没有触发衰减规则。",
  "analytics.alpha.series": "滚动 Sharpe 序列",
  "analytics.alpha.unavailable.title": "暂不可用",
  "analytics.alpha.error.title": "Alpha 衰减读取失败",
  "analytics.alpha.days": "{days} 日",
} as const;
