/**
 * API error copy, keyed by the server's error `code` and the transport outcome.
 *
 * These keys are the only place where a raw API error becomes human copy:
 * `lib/api-error.ts` maps a thrown error's code (or HTTP status) onto
 * `errors.<CODE>` and falls back to `errors.UNKNOWN` while keeping the server's
 * original sentence for the folded "server detail" disclosure. Domain-specific
 * messages (e.g. "this action needs an approver") stay in their own domain file;
 * this file is the shared net underneath them.
 */
export const errors = {
  "errors.UNAUTHORIZED": "请先登录后再继续。",
  "errors.FORBIDDEN": "当前账户没有访问该资源的权限。",
  "errors.FORBIDDEN_ROLE": "该操作需要 {required} 及以上角色，当前账户角色为 {actual}。",
  "errors.FORBIDDEN_ROLE.generic": "该操作需要更高的角色权限，当前账户角色不足。",
  "errors.NOT_FOUND": "请求的资源不存在，可能已被移除。",
  "errors.BAD_REQUEST": "请求参数无效，请检查后重试。",
  "errors.CONFLICT": "当前状态不允许该操作（请求冲突），请刷新后重试。",
  "errors.UNPROCESSABLE_ENTITY": "请求已被理解，但当前状态无法处理该操作。",
  "errors.RATE_LIMITED": "请求过于频繁，请稍后重试。",
  "errors.BUDGET_EXCEEDED": "本会话的 token 预算已用尽（剩余 {remaining}），请新建会话或调整预算。",
  "errors.BUDGET_EXCEEDED.generic": "本会话的 token 预算已用尽，请新建会话或调整预算。",
  "errors.KILL_SWITCH_ACTIVE": "平台已冻结（KILL SWITCH 生效），写入被锁定，需人工解冻。",
  "errors.PROBE_IN_PROGRESS": "数据源探测正在进行，请等待当前探测结束后再试。",
  "errors.UNSUPPORTED_MARKET": "暂不支持该市场。",
  "errors.INTERNAL_ERROR": "服务端内部错误，请稍后重试。",
  "errors.UPSTREAM_UNAVAILABLE": "上游数据源暂不可用，请稍后重试。",
  "errors.NETWORK": "无法连接 API：请确认服务已在运行后重试。",
  "errors.TIMEOUT": "请求超时，请重试。",
  "errors.UNKNOWN": "请求失败，请稍后重试。",
  "errors.SERVER_DETAIL": "服务端信息（原始返回）",
  "errors.SERVER_NOTE": "服务端信息",
} as const;
