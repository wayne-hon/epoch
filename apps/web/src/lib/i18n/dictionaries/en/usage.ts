/**
 * Cost report (`/usage`) — English copy, key-for-key with the Chinese file.
 *
 * "Attribution not available yet" is deliberately ordinary copy: the web app
 * may ship ahead of the API's `byRole` / `events` extension, and the page must
 * explain the gap instead of pretending there is no data.
 */
export const usage = {
  "usage.eyebrow": "Cost · attribution",
  "usage.title": "Usage report",
  "usage.subtitle":
    "Token spend across agent sessions with role attribution: measured and estimated usage stay on separate lines, so a budget risk is visible at a glance.",
  "usage.badge": "usage · cost",
  "usage.loading": "Aggregating usage…",
  "usage.footer.note":
    "Usage is replayed from stored transcripts: provider-reported turns count as measured, character-count turns as estimated. These are tokens, not a bill.",
  "usage.footer.apiDocs": "Usage API docs",

  "usage.signIn.title": "Sign in to see usage",
  "usage.signIn.body":
    "Usage is account-scoped: a signed-out visitor cannot read it. Sign in for totals, role attribution, recent events and the session budget.",
  "usage.signIn.action": "Sign in / create account",
  "usage.error.title": "Usage could not be read",
  "usage.error.unavailable":
    "The usage endpoint is unavailable (503): no agent provider is configured on the API.",

  "usage.empty.title": "No usage recorded yet",
  "usage.empty.body":
    "Talk to the research agent and token spend is aggregated here by session, role and event; estimated usage is included.",

  "usage.totals.title": "Overview",
  "usage.totals.subtitle":
    "Total = measured + estimated. Estimates come from character counts and exist for budget warning, not accounting.",
  "usage.totals.total": "Total tokens",
  "usage.totals.real": "Measured tokens",
  "usage.totals.estimated": "Estimated tokens",
  "usage.totals.totalHint": "measured + estimated",
  "usage.totals.realHint": "provider-reported",
  "usage.totals.estimatedHint": "character estimate",
  "usage.totals.sessions": "{count} sessions",
  "usage.totals.events": "{count} calls",
  "usage.totals.hint.api": "Measured / estimated are aggregated by the API.",
  "usage.totals.hint.roles":
    "Measured / estimated are summed from role attribution, including team calls that belong to no chat session.",
  "usage.totals.hint.sessions":
    "Measured / estimated are split per session flag: a mixed session counts wholly as estimated.",
  "usage.totals.noUsage": "No token usage yet",
  "usage.totals.measuredShare": "Measured {percent}",
  "usage.totals.estimatedShare": "Estimated {percent}",

  "usage.budget.title": "Session budget",
  "usage.budget.session": "Newest session: {title}",
  "usage.budget.usage": "{used} / {limit} tokens used",
  "usage.budget.remaining": "{remaining} tokens left",
  "usage.budget.percent": "{percent} used",
  "usage.budget.unlimited": "No limit set",
  "usage.budget.exhausted": "Budget exhausted",
  "usage.budget.unavailable": "Budget is unreadable right now; totals and sessions are unaffected.",

  "usage.roles.title": "By role",
  "usage.roles.subtitle":
    "Role attribution comes from multi-role calls (research team / subagents); measured and estimated tokens are computed separately per role.",
  "usage.roles.columns.role": "Role",
  "usage.roles.columns.calls": "Calls",
  "usage.roles.columns.tokens": "Tokens",
  "usage.roles.columns.real": "Measured",
  "usage.roles.columns.estimated": "Estimated",
  "usage.roles.columns.share": "Estimated share",
  "usage.roles.count": "{count} roles",
  "usage.roles.calls": "{count} calls",
  "usage.roles.estimatedShare": "Estimated {percent}",
  "usage.roles.tokenShare": "Share {percent}",
  "usage.roles.totalHint": "{total} tokens total; measured and estimated are drawn separately.",
  "usage.roles.unknown": "Unlabelled role",
  "usage.roles.empty.title": "No role attribution yet",
  "usage.roles.empty.body":
    "Single-agent chats have no role split; run the research team once and proposer / implementer / critic / replicator appear here.",
  "usage.roles.unavailable.title": "Role attribution not available yet",
  "usage.roles.unavailable.body":
    "This API version does not return a byRole field yet. Sessions and totals stay usable; the block appears automatically after an API upgrade.",

  "usage.role.assistant": "Assistant",
  "usage.role.user": "User",
  "usage.role.tool": "Tool",
  "usage.role.system": "System",
  "usage.role.proposer": "Proposer",
  "usage.role.implementer": "Implementer",
  "usage.role.critic": "Critic",
  "usage.role.replicator": "Replicator",
  "usage.role.factChecker": "Fact checker",
  "usage.role.portfolioManager": "Portfolio manager",

  "usage.sessions.title": "By session",
  "usage.sessions.subtitle":
    "The {count} newest sessions, newest first; expand a row for the session id and a jump to the agent.",
  "usage.sessions.columns.session": "Session",
  "usage.sessions.columns.model": "Model",
  "usage.sessions.columns.used": "Tokens",
  "usage.sessions.columns.estimated": "Measure",
  "usage.sessions.columns.updatedAt": "Updated",
  "usage.sessions.expand": "Expand session",
  "usage.sessions.collapse": "Collapse session",
  "usage.sessions.id": "Session id",
  "usage.sessions.open": "Open the research agent",
  "usage.sessions.empty.title": "No sessions yet",
  "usage.sessions.empty.body":
    "Start the first conversation at /agent and its usage shows up here.",
  "usage.sessions.count": "{count} sessions",

  "usage.events.title": "Recent events",
  "usage.events.count": "{count} events",
  "usage.events.subtitle":
    "The {count} newest model calls (max 20), for auditing where the tokens went.",
  "usage.events.columns.role": "Role",
  "usage.events.columns.model": "Model",
  "usage.events.columns.tokens": "Tokens",
  "usage.events.columns.estimated": "Measure",
  "usage.events.columns.createdAt": "Time",
  "usage.events.empty.title": "No events yet",
  "usage.events.empty.body":
    "There are no call events to show; after a conversation they appear newest-first.",
  "usage.events.unavailable.title": "Event feed not available yet",
  "usage.events.unavailable.body":
    "This API version does not return an events field yet. Totals and sessions stay usable; the block appears automatically after an API upgrade.",

  "usage.estimate.measured": "Measured",
  "usage.estimate.estimated": "Estimated",
} as const;
