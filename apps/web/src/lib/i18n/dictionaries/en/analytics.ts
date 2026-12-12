/**
 * English copy for the L5 analytics surface (`/analytics`).
 *
 * Mirrors `zh/analytics.ts` key for key. The wording preserves the API's
 * honesty rules: `unavailable` is "not available", never a zero, and the
 * decomposition is always called approximate.
 */
export const analytics = {
  "analytics.eyebrow": "L5 · ATTRIBUTION / ALPHA DECAY",
  "analytics.title": "Attribution",
  "analytics.subtitle":
    'Turns the account\'s stored NAV series, latest portfolio snapshot and benchmark index closes into an answer to "where did the active return come from"; missing evidence shows 暂不可用 (unavailable) instead of a fabricated 0%.',
  "analytics.badge": "Attribution · alpha decay",
  "analytics.apiDocs": "Analytics API docs",
  "analytics.footer.note":
    "The decomposition is a symbol-level approximate Brinson: benchmark weights are an equal-weight proxy and each segment's benchmark return is the index period return; residual and consistency say how far it is from the NAV move.",

  "analytics.form.title": "Query",
  "analytics.form.subtitle":
    "The account id is a paper-account UUID; the benchmark must be an index instrument (000300.SH by default).",
  "analytics.form.account": "Account id",
  "analytics.form.accountPlaceholder": "Paste a UUID",
  "analytics.form.accountInvalid": "The account id must be a UUID.",
  "analytics.form.benchmark": "Benchmark",
  "analytics.form.days": "Attribution window",
  "analytics.form.daysOption": "{days} NAV observations",
  "analytics.form.submit": "Query attribution",
  "analytics.form.recent": "Paper accounts this browser remembers",
  "analytics.form.recentEmpty":
    "No remembered accounts yet; open an account on the paper page and it shows up here.",
  "analytics.form.querying": "Querying…",

  "analytics.signIn.title": "Sign in to read attribution",
  "analytics.signIn.body":
    "Attribution exposes account and strategy performance, so it is a privileged read: deployments with auth require a session, while auth-less local boots pass through.",
  "analytics.signIn.action": "Sign in",

  "analytics.empty.title": "Enter an account id to start",
  "analytics.empty.body":
    "Both reports are account-scoped: paste a paper-account UUID, or pick one of the remembered accounts.",
  "analytics.unavailable.title": "Not available",
  "analytics.error.title": "Could not read attribution",
  "analytics.error.unauthorized": "Sign in first, then retry.",
  "analytics.error.notFound": "Account not found (404): check the UUID and retry.",
  "analytics.error.invalid":
    "Request refused (400): the account id, benchmark or window is invalid.",
  "analytics.error.generic": "Read failed: the endpoint is not ready or the network failed.",

  "analytics.attribution.title": "Return attribution",
  "analytics.attribution.subtitle":
    "Portfolio / benchmark / active return over the window, plus the allocation, selection and interaction decomposition.",
  "analytics.attribution.status.ok": "Available",
  "analytics.attribution.status.unavailable": "Not available",
  "analytics.attribution.portfolio": "Portfolio return",
  "analytics.attribution.benchmark": "Benchmark return",
  "analytics.attribution.active": "Active return",
  "analytics.attribution.allocation": "Allocation",
  "analytics.attribution.selection": "Selection",
  "analytics.attribution.interaction": "Interaction",
  "analytics.attribution.effects": "Effect decomposition",
  "analytics.attribution.total": "Total",
  "analytics.attribution.residual": "Residual",
  "analytics.attribution.residualHint":
    "Active return − (all three effects); reconciliation only, it is not an attribution effect.",
  "analytics.attribution.consistent": "Reconciles with NAV",
  "analytics.attribution.inconsistent": "Does not reconcile with NAV",
  "analytics.attribution.consistentUnknown": "Cannot reconcile (missing weight or price)",
  "analytics.attribution.method": "Method",
  "analytics.attribution.method.approximate":
    "Approximate Brinson: not a standard industry Brinson",
  "analytics.attribution.method.approximateBody":
    "The store holds no index constituents: benchmark weights are an equal-weight proxy over the priced holdings, and every segment's benchmark return is the index period return. Every number is approximate and must not be read as standard attribution.",
  "analytics.attribution.caveats": "Assumptions and limitations",
  "analytics.attribution.note": "Note",
  "analytics.attribution.warnings": "Warnings",
  "analytics.attribution.window": "Window",
  "analytics.attribution.windowValue": "{from} → {to} · {count} observations",
  "analytics.attribution.benchmarkMeta": "Benchmark {symbol} · {name}",
  "analytics.attribution.snapshot": "Portfolio snapshot",
  "analytics.attribution.snapshotValue": "{name} · {asOf}",
  "analytics.attribution.snapshotSource.account": "Account book",
  "analytics.attribution.snapshotSource.latest": "Latest book (fallback)",
  "analytics.attribution.coverage": "Coverage",
  "analytics.attribution.coveragePriced": "{priced} / {positions} holdings priced",
  "analytics.attribution.coverageWeight": "Covered weight",
  "analytics.attribution.coverageCash": "Cash weight",
  "analytics.attribution.coverageMissing": "Missing prices: {symbols}",
  "analytics.attribution.coverageUnknown": "Missing weights: {symbols}",
  "analytics.attribution.segments.title": "Segment decomposition",
  "analytics.attribution.segments.subtitle":
    "Segments are symbols; the cash segment has a benchmark weight of 0.",
  "analytics.attribution.segments.col.name": "Segment",
  "analytics.attribution.segments.col.portfolioWeight": "Portfolio weight",
  "analytics.attribution.segments.col.benchmarkWeight": "Benchmark weight",
  "analytics.attribution.segments.col.portfolioReturn": "Portfolio return",
  "analytics.attribution.segments.col.benchmarkReturn": "Benchmark return",
  "analytics.attribution.segments.col.total": "Total",
  "analytics.attribution.segments.cash": "Cash",
  "analytics.attribution.segments.empty": "No segments to decompose.",

  "analytics.alpha.title": "Alpha decay",
  "analytics.alpha.subtitle":
    "Compares the rolling Sharpe against the window peak to judge whether alpha is decaying and whether to keep / deweight / downgrade.",
  "analytics.alpha.status.ok": "Healthy",
  "analytics.alpha.status.decay": "Decaying",
  "analytics.alpha.status.halt": "Halt",
  "analytics.alpha.current": "Current Sharpe",
  "analytics.alpha.reference": "Reference Sharpe",
  "analytics.alpha.ratio": "Decay ratio",
  "analytics.alpha.thresholds": "Thresholds: decay ≤ {decay} · halt ≤ {halt}",
  "analytics.alpha.action": "Suggested action",
  "analytics.alpha.action.keep": "Keep",
  "analytics.alpha.action.deweight": "Deweight",
  "analytics.alpha.action.downgrade": "Downgrade / halt",
  "analytics.alpha.window": "Comparison window",
  "analytics.alpha.lookback": "Rolling sub-window",
  "analytics.alpha.annualization": "Annualisation factor",
  "analytics.alpha.asOf": "As of",
  "analytics.alpha.observations": "NAV {nav} · returns {returns} · rolling {rolling}",
  "analytics.alpha.sufficient": "Sample sufficient",
  "analytics.alpha.insufficient":
    "Sample too short (fewer than {window} rolling observations); the verdict is indicative only",
  "analytics.alpha.reasons": "Reasons",
  "analytics.alpha.reasons.none": "No decay rule was triggered.",
  "analytics.alpha.series": "Rolling Sharpe series",
  "analytics.alpha.unavailable.title": "Not available",
  "analytics.alpha.error.title": "Could not read alpha decay",
  "analytics.alpha.days": "{days}d",
} as const;
