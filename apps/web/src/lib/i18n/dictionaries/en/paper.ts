/**
 * GATE 02/03 paper-trading evidence surface (`/paper`).
 *
 * `pending` is translated as "not enough evidence" rather than a failure: the
 * API reports an insufficient window as pending, and the page must not paint it
 * as a rejection.
 */
export const paper = {
  "paper.eyebrow": "GATE 02 / GATE 03",
  "paper.title": "Paper trading",
  "paper.subtitle":
    "Paper accounts, daily NAV and fills are the only evidence for GATE 02/03: the API recomputes both gates from the stored rows, and an insufficient window stays “not enough evidence” instead of becoming a failure.",
  "paper.badge": "Paper · evidence chain",
  "paper.apiDocs": "Paper API docs",
  "paper.footer.note":
    "Reads are public, writes require a session; a gate verdict only comes from the stored NAV and fills, never from a self-reported pass.",

  "paper.signIn.title": "Sign in to create accounts and record evidence",
  "paper.signIn.body":
    "Reads are public. Creating an account, writing NAV and appending fills require a session.",
  "paper.signIn.action": "Sign in",
  "paper.readOnly.title": "Read-only view",
  "paper.readOnly.body":
    "Sign in to append the daily NAV and fills. The selected account's evidence stays readable.",

  "paper.account.title": "Accounts",
  "paper.account.subtitle":
    "Accounts this browser remembers; you can also paste an account id to open an existing book.",
  "paper.account.select": "Select account",
  "paper.account.none": "No remembered accounts yet",
  "paper.account.refresh": "Refresh account data",
  "paper.account.create": "New account",
  "paper.account.cancel": "Cancel",
  "paper.account.strategyLabel": "Strategy",
  "paper.account.initialCapitalLabel": "Initial capital",
  "paper.account.createdAt": "Registered {date}",
  "paper.account.id": "Account id",
  "paper.account.notFound.title": "Account not found",
  "paper.account.notFound.body":
    "That account id does not exist or was deleted. Check the UUID and open it again, or create a new account.",
  "paper.account.notFound.action": "Clear selection",

  "paper.account.open.title": "Open an existing account",
  "paper.account.open.label": "Account id",
  "paper.account.open.placeholder": "Paste a UUID",
  "paper.account.open.action": "Open",
  "paper.account.open.invalid": "An account id must be a UUID.",
  "paper.account.open.hint":
    "Reading does not require a session; paste an account UUID to inspect a book from another device.",

  "paper.account.create.title": "New paper account",
  "paper.account.create.body":
    "An account anchors one strategy and a starting capital; that capital is the baseline for the cumulative return (pnlPct).",
  "paper.account.field.name": "Account name",
  "paper.account.field.namePlaceholder": "600519 sma20/60 paper book",
  "paper.account.field.strategy": "Strategy id",
  "paper.account.field.strategyPlaceholder": "sma-cross-600519",
  "paper.account.field.capital": "Initial capital (CNY)",
  "paper.account.create.action": "Create account",
  "paper.account.create.pending": "Creating…",
  "paper.account.create.success": "Account created: {name}",

  "paper.empty.title": "No paper book to show yet",
  "paper.empty.body":
    "Sign in and create an account, or paste an account id to open an existing book.",

  "paper.error.title": "Could not load the paper evidence",

  "paper.overview.title": "Account overview",
  "paper.overview.subtitle":
    "The NAV window is the last 60 trading days the API returns; both gates are recomputed from it.",
  "paper.overview.strategy": "Strategy",
  "paper.overview.initialCapital": "Initial capital",
  "paper.overview.latestNav": "Latest NAV",
  "paper.overview.return": "Cumulative return",
  "paper.overview.drawdown": "Max drawdown",
  "paper.overview.days": "Trading days",
  "paper.overview.cash": "Cash",
  "paper.overview.positions": "Positions value",
  "paper.overview.asOf": "Latest trading day",

  "paper.chart.title": "NAV curve",
  "paper.chart.subtitle":
    "Daily closing NAV over the last 60 trading days; an empty state when there is no data.",
  "paper.chart.empty.title": "No NAV observations yet",
  "paper.chart.empty.body": "Write the first daily NAV and the curve will appear here.",
  "paper.chart.aria": "NAV curve from {from} to {to}",
  "paper.chart.points": "NAV points: {count}",
  "paper.chart.range": "{from} → {to}",
  "paper.chart.high": "High",
  "paper.chart.low": "Low",
  "paper.chart.baseline": "Initial capital",
  "paper.chart.windowReturn": "Window return",

  "paper.gate.title": "Gate evaluation",
  "paper.gate.subtitle":
    "Both gates are judged from the same evidence; an insufficient window shows “not enough evidence”.",
  "paper.gate.paper": "GATE 02 · Paper",
  "paper.gate.small_capital": "GATE 03 · Small capital",
  "paper.gate.question.paper": "Is execution friction really this small?",
  "paper.gate.question.small_capital": "Does it hold up with real capital?",
  "paper.gate.status.passed": "Passed",
  "paper.gate.status.failed": "Failed",
  "paper.gate.status.pending": "Not enough evidence",
  "paper.gate.metrics.days": "Trading days",
  "paper.gate.metrics.return": "Cumulative return",
  "paper.gate.metrics.drawdown": "Max drawdown",
  "paper.gate.metrics.winRate": "Daily win rate",
  "paper.gate.metrics.turnover": "Average turnover",
  "paper.gate.metrics.deviation": "Backtest deviation",
  "paper.gate.checks.title": "Checks",
  "paper.gate.check.days": "Paper trading days",
  "paper.gate.check.return": "Cumulative return",
  "paper.gate.check.drawdown": "Max drawdown",
  "paper.gate.check.fills": "Fills recorded",
  "paper.gate.checks.value": "Actual",
  "paper.gate.checks.threshold": "Threshold",
  "paper.gate.checks.pass": "Pass",
  "paper.gate.checks.fail": "Fail",
  "paper.gate.reasons.title": "Notes",
  "paper.gate.reasons.none": "All four checks passed.",
  "paper.gate.pendingNote":
    "An insufficient window is not a failure: collect trading days and fills and the gate will recompute itself.",

  "paper.fills.title": "Fills",
  "paper.fills.subtitle": "The 20 most recent fills inside the evidence window, newest first.",
  "paper.fills.empty.title": "No fills recorded yet",
  "paper.fills.empty.body":
    "The GATE 02/03 “fills present” check only has evidence once a fill is appended.",
  "paper.fills.count": "Showing {shown} of {total}",
  "paper.fills.aria": "Fill records",
  "paper.fills.col.date": "Date",
  "paper.fills.col.symbol": "Symbol",
  "paper.fills.col.side": "Side",
  "paper.fills.col.qty": "Qty",
  "paper.fills.col.price": "Price",
  "paper.fills.col.notional": "Notional",
  "paper.fills.col.fee": "Fee",
  "paper.fills.side.buy": "Buy",
  "paper.fills.side.sell": "Sell",

  "paper.entry.title": "Record evidence",
  "paper.entry.subtitle":
    "Write the daily NAV after the close and append a fill when one executes; posting the same trading day again corrects it (upsert), fills are append-only.",
  "paper.navForm.title": "Daily NAV",
  "paper.navForm.date": "Trading day",
  "paper.navForm.nav": "Total NAV (CNY)",
  "paper.navForm.cash": "Cash (CNY)",
  "paper.navForm.positions": "Positions value (CNY, optional)",
  "paper.navForm.hint":
    "Posting the same trading day again is a correction, so a retry never counts a day twice.",
  "paper.navForm.submit": "Write NAV",
  "paper.navForm.pending": "Writing…",
  "paper.navForm.success": "Wrote the NAV for {date}.",
  "paper.navForm.dateInvalid": "Pick a valid trading day.",
  "paper.navForm.navInvalid": "Total NAV must be a number ≥ 0.",
  "paper.navForm.cashInvalid": "Cash must be a number ≥ 0.",
  "paper.navForm.positionsInvalid": "Positions value must be a number ≥ 0.",

  "paper.fillForm.title": "Append fill",
  "paper.fillForm.date": "Trading day",
  "paper.fillForm.symbol": "Symbol",
  "paper.fillForm.symbolPlaceholder": "600519.SH",
  "paper.fillForm.side": "Side",
  "paper.fillForm.qty": "Qty (shares)",
  "paper.fillForm.price": "Fill price",
  "paper.fillForm.fee": "Fee (CNY)",
  "paper.fillForm.hint":
    "Notional defaults to qty × price; the fee records commission and slippage.",
  "paper.fillForm.submit": "Append fill",
  "paper.fillForm.pending": "Appending…",
  "paper.fillForm.success": "Appended the {side} fill for {symbol}.",
  "paper.fillForm.dateInvalid": "Pick a valid trading day.",
  "paper.fillForm.symbolInvalid": "Enter a symbol.",
  "paper.fillForm.qtyInvalid": "Qty must be > 0.",
  "paper.fillForm.priceInvalid": "Fill price must be > 0.",
  "paper.fillForm.feeInvalid": "Fee must be ≥ 0.",

  "paper.portfolio.title": "Portfolio snapshot",
  "paper.portfolio.subtitle":
    "The book implied by the fills and latest NAV; weights are fractions of NAV and cash is the remainder (1 − Σ weights).",
  "paper.portfolio.asOf": "Trading day",
  "paper.portfolio.nav": "Portfolio NAV",
  "paper.portfolio.cash": "Cash",
  "paper.portfolio.positions": "Positions",
  "paper.portfolio.weightTotal": "Total weight",
  "paper.portfolio.topWeights": "Top {count} by weight",
  "paper.portfolio.otherPositions": "{count} more positions not shown",
  "paper.portfolio.weight": "Weight",
  "paper.portfolio.noWeight": "No weight",
  "paper.portfolio.cashOnly": "The book is all cash; there are no position weights.",
  "paper.portfolio.note": "Note",
  "paper.portfolio.empty.title": "No portfolio snapshot yet",
  "paper.portfolio.empty.body":
    "Record fills and the day's NAV, then press “Derive portfolio snapshot” to see the weights; the result is stored for the gates and the team.",
  "paper.portfolio.empty.gatePending":
    "GATE is still “not enough evidence”: record fills and the latest NAV, then derive the snapshot — the gate recomputes from the stored weights.",
  "paper.portfolio.gateHint":
    "Record fills and derive the portfolio first: the GATE 02 fill check and the portfolio weights come from the same stored rows, and the gate recomputes once the snapshot exists.",
  "paper.portfolio.error.title": "Could not load the portfolio snapshot",

  "paper.portfolio.derive.action": "Derive portfolio snapshot",
  "paper.portfolio.derive.pending": "Deriving…",
  "paper.portfolio.derive.hint":
    "Derives today's weights from the latest fills and NAV, and stores one portfolio snapshot per book per day.",
  "paper.portfolio.derive.signIn": "Sign in to derive the portfolio snapshot; reads stay public.",
  "paper.portfolio.derive.success": "Portfolio snapshot created: {date} · {count} positions.",
  "paper.portfolio.derive.warnings": "Derivation notes",
  "paper.portfolio.derive.error.unauthorized": "Sign in to derive the portfolio, then try again.",
  "paper.portfolio.derive.error.invalid":
    "The derivation was refused (400): record fills and the latest NAV first, then retry.",
  "paper.portfolio.derive.error.unavailable":
    "The derivation endpoint is not available (404): it may not be deployed yet, or the account does not exist.",
  "paper.portfolio.derive.error.generic":
    "Derivation failed: the endpoint is not ready or the network failed. Try again shortly.",

  "paper.gateRecords.title": "Gate records",
  "paper.gateRecords.subtitle":
    "Persisted GATE 02/03 verdicts: only a stored record can justify a promotion; the live evaluation only says “would pass today”.",
  "paper.gateRecords.none":
    "This gate was never applied: the live evaluation is not a signed record — applying it stores the verdict.",
  "paper.gateRecords.notApplied": "Not applied",
  "paper.gateRecords.evaluatedAt": "Evaluated at {time}",
  "paper.gateRecords.checks": "Check summary",
  "paper.gateRecords.checksSummary": "{passed} / {total} checks passed",
  "paper.gateRecords.statusLabel": "Status",
  "paper.gateRecords.apply": "Apply gate",
  "paper.gateRecords.applyPending": "Applying…",
  "paper.gateRecords.applyHint":
    "Applying recomputes the gate and stores the verdict; with “promote when passed” checked, the strategy state only moves when the verdict is passed.",
  "paper.gateRecords.applyTransition": "Promote the strategy when passed",
  "paper.gateRecords.transition": "Strategy state",
  "paper.gateRecords.success": "Stored: {gate} · {status}.",
  "paper.gateRecords.successTransition": "Stored: {gate} · {status}; strategy state {from} → {to}.",
  "paper.gateRecords.needSignIn": "Sign in first to apply a gate.",
  "paper.gateRecords.needRole": "Applying a gate needs the researcher role or above.",
  "paper.gateRecords.locked":
    "The platform is frozen (423): reset the kill switch before applying.",
  "paper.gateRecords.conflict":
    "Promotion refused (422): the gate did not pass or the strategy state does not allow it; the verdict was still stored.",
  "paper.gateRecords.invalid": "Request refused (400): the body is invalid.",
  "paper.gateRecords.unavailable":
    "The endpoint is not available (404): it may not be deployed yet, or the account does not exist.",
  "paper.gateRecords.generic": "Applying failed: the endpoint is not ready or the network failed.",
} as const;
