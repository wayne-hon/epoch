/**
 * English copy for the risk runtime surface (`/risk`).
 *
 * Mirrors `zh/risk.ts` key for key; the `satisfies Record<TranslationKey, string>`
 * aggregate makes a missing key a compile error.
 */
export const risk = {
  "risk.eyebrow": "RISK · KILL SWITCH",
  "risk.title": "Risk",
  "risk.subtitle":
    "Global kill switch, hard limits and the pre-trade check: freezing and resetting need a written reason and are audited; the check is a pure calculation that writes nothing and can be previewed repeatedly.",
  "risk.badge": "Risk · runtime",
  "risk.apiDocs": "Risk API docs",
  "risk.footer.note":
    "Freezing/resetting requires the approver role or above; auth-less local boots pass through. Every state change is audited, and there is no automatic reset path.",

  "risk.signIn.title": "Sign in to read the risk state",
  "risk.signIn.body":
    "The risk state is a privileged read: deployments with auth configured require a session, while auth-less local boots pass through.",
  "risk.signIn.action": "Sign in",
  "risk.error.title": "Could not read the risk state",

  "risk.killSwitch.title": "KILL SWITCH",
  "risk.killSwitch.subtitle":
    "The platform-wide, human-controlled global stop. It is persisted in a system flag, so a restart never thaws it.",
  "risk.killSwitch.frozen": "Frozen",
  "risk.killSwitch.armed": "Armed",
  "risk.killSwitch.frozenNote":
    "Every paper write (NAV, fills, portfolio derivation, gate application) is locked until a human resets the switch.",
  "risk.killSwitch.armedNote":
    "Write paths are open; while frozen every paper write is refused (423).",
  "risk.killSwitch.reason": "Reason",
  "risk.killSwitch.since": "Frozen since",
  "risk.killSwitch.actor": "Actor",
  "risk.killSwitch.reasonNone": "None (the last transition was a reset)",
  "risk.killSwitch.sinceNone": "—",
  "risk.killSwitch.actorNone": "—",
  "risk.killSwitch.checkedAt": "Read at {time}",
  "risk.killSwitch.reasonLabel": "Reason (required)",
  "risk.killSwitch.reasonPlaceholder": "e.g. index futures dislocation — halt all paper writes",
  "risk.killSwitch.freeze": "Freeze platform",
  "risk.killSwitch.reset": "Reset platform",
  "risk.killSwitch.freezing": "Freezing…",
  "risk.killSwitch.resetting": "Resetting…",
  "risk.killSwitch.reasonInvalid": "Enter a reason (1–500 characters); resetting needs one too.",
  "risk.killSwitch.freezeSuccess": "Frozen: {reason}",
  "risk.killSwitch.resetSuccess": "Reset: {reason}",
  "risk.killSwitch.noopFrozen":
    "The platform is already frozen; no new freeze was recorded (reason and instant unchanged).",
  "risk.killSwitch.noopArmed": "The platform is not frozen; there is nothing to reset.",
  "risk.killSwitch.needApprover":
    "Approver permission required: your role cannot freeze or reset the platform.",
  "risk.killSwitch.needSignIn": "Sign in first to freeze or reset the platform.",
  "risk.killSwitch.invalid": "Request refused (400): the reason cannot be empty.",
  "risk.killSwitch.generic": "Action failed: the endpoint is not ready or the network failed.",

  "risk.limits.title": "Hard limits",
  "risk.limits.subtitle":
    "These thresholds come from @epoch/quant's default risk config and are read-only here; overriding them must go through versioned config.",
  "risk.limits.col.limit": "Limit",
  "risk.limits.col.value": "Threshold",
  "risk.limits.singleName": "Single-name weight",
  "risk.limits.sector": "Sector weight",
  "risk.limits.netExposure": "Net exposure cap",
  "risk.limits.tolerance": "Float tolerance",
  "risk.limits.unitWeight": "of NAV",
  "risk.limits.unitTolerance": "ratio",
  "risk.limits.note":
    "Single-name and sector limits are fractions of NAV; net exposure is an absolute (±) cap.",
  "risk.limits.break.title": "Circuit-breaker thresholds",
  "risk.limits.break.stopNew": "Daily loss → stop new orders",
  "risk.limits.break.halt": "Daily loss → full halt",
  "risk.limits.break.halve": "Drawdown → halve book",
  "risk.limits.break.liquidate": "Drawdown → liquidate",
  "risk.limits.unitDailyLoss": "of NAV (daily loss)",
  "risk.limits.unitDrawdown": "drawdown",

  "risk.check.title": "Pre-trade check",
  "risk.check.subtitle":
    "Pure calculation: it reuses the engine's limit and circuit-breaker rules and writes nothing; the result only describes the snapshot you sent.",
  "risk.check.symbol": "Symbol",
  "risk.check.symbolPlaceholder": "600519.SH",
  "risk.check.sector": "Sector (optional)",
  "risk.check.sectorPlaceholder": "Food & beverage",
  "risk.check.qty": "Quantity (shares)",
  "risk.check.price": "Price (CNY)",
  "risk.check.nav": "NAV (CNY)",
  "risk.check.sectorExposure": "Sector exposure (% of NAV, blank = aggregate holdings)",
  "risk.check.dailyPnl": "Daily P&L (%, may be negative)",
  "risk.check.drawdown": "Current drawdown (%, positive)",
  "risk.check.submit": "Run check",
  "risk.check.pending": "Checking…",
  "risk.check.error.symbol": "Enter a symbol.",
  "risk.check.error.qty": "Quantity must be > 0.",
  "risk.check.error.price": "Price must be > 0.",
  "risk.check.error.nav": "NAV must be > 0.",
  "risk.check.error.sectorExposure": "Sector exposure must be a percentage between 0 and 100.",
  "risk.check.error.pnl": "Daily P&L must be a number.",
  "risk.check.error.drawdown": "Drawdown must be a percentage ≥ 0.",
  "risk.check.requestFailed": "Check failed: the endpoint is not ready or the network failed.",
  "risk.check.result.title": "Check result",
  "risk.check.result.ok": "No limit violation and no circuit breaker",
  "risk.check.result.violated": "Limit violations found",
  "risk.check.result.halted": "Halted: order flow must stop",
  "risk.check.result.violations": "Violations",
  "risk.check.result.none": "No violations.",
  "risk.check.result.actions": "Circuit-breaker actions",
  "risk.check.result.actionsNone": "No circuit-breaker actions.",
  "risk.check.result.value": "measured {value} · limit {limit}",
  "risk.check.result.empty":
    "Run a check and the violations and circuit-breaker actions show up here.",
  "risk.check.violation.invalidInput": "Invalid input",
  "risk.check.violation.singleName": "Single-name limit",
  "risk.check.violation.sector": "Sector limit",
  "risk.check.violation.netExposure": "Net-exposure limit",
  "risk.check.action.stopNew": "Stop new orders",
  "risk.check.action.halve": "Halve positions",
  "risk.check.action.liquidate": "Liquidate",
  "risk.check.action.haltedBody":
    "While halted, order flow must stop entirely; review manually before resuming.",
} as const;
