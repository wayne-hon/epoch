import { z } from "zod";

export const collaborationName = "team_collaborate";
export const teamPrefix = /^(团队审查|团队协作|Team review|Team collaboration)[:：]\s*/i;
export const teamCommand = /^(?:团队协作|team collaboration)\s*[:：]\s*(\S[\s\S]*)$/i;
const seat = z
  .object({ presetId: z.string().trim().min(1).max(100), focus: z.string().trim().min(1).max(120) })
  .strict();
export const rosterSchema = z
  .object({
    members: z
      .array(seat)
      .min(2)
      .max(4)
      .refine(
        (rows) => new Set(rows.map((r) => r.focus)).size === rows.length,
        "Distinct responsibilities required",
      ),
    peerReview: z.boolean(),
  })
  .strict();
export type Roster = z.infer<typeof rosterSchema>;
export const defaultRoster: Roster = {
  members: [
    { presetId: "dragon", focus: "量价异动、题材联动与数据覆盖" },
    { presetId: "minimal", focus: "价格核对、相反证据与失效条件" },
  ],
  peerReview: true,
};

export const collaborationSnapshot = z.object({
  kind: z.literal("collaboration"),
  leader: z.string(),
  goal: z.string(),
  phase: z.enum(["research", "exchange", "handoff", "failed"]),
  members: z.array(
    seat.extend({
      name: z.string(),
      task: z.string(),
      model: z.string(),
      status: z.enum(["working", "ready", "reviewing", "done", "failed"]),
      report: z.string(),
      reply: z.string(),
      tools: z.array(z.string()),
    }),
  ),
});
export type CollaborationSnapshot = z.infer<typeof collaborationSnapshot>;

export const NO_TOOLS = "__none__";
export const openingResearchPrompt =
  "先核对上海当日竞价时钟和覆盖，用全市场与昨日强弱组的反馈识别变化。不预设题材、规模偏好或旧策略有效。提出竞争解释、反证和开盘后的验证条件，缺数据则明确留空。";
export const ledgerName = "short_term_ledger";
export const ledgerCommand =
  /^(?:冻结预案[:：]|核对预案[:：]|预案账本(?:[:：]|$)|freeze plan[:：]|review plan[:：]|plan ledger(?:[:：]|$))/i;
const dependencies: Record<string, readonly string[]> = {
  "trend-following": ["get_candles", "get_indicators"],
  "risk-control": ["get_instrument", "get_candles"],
  valuation: ["get_instrument", "search_instruments"],
  auction: ["scan_opening_auction"],
  "short-term": [
    "compare_attention_cohort",
    "inspect_active_flow",
    "review_limit_ladder",
    "scan_opening_auction",
    "find_theme_leaders",
    "compare_intraday_event",
    "review_participation",
    "replay_opening_pressure",
    "backtest_relay",
    "review_market_regime",
    "get_candles",
    "discover_market",
    "search_knowledge",
  ],
};
export function skillTools(ids: readonly string[]) {
  return [
    ...new Set(
      ids.flatMap((id) => (Object.hasOwn(dependencies, id) ? (dependencies[id] ?? []) : [])),
    ),
  ];
}
export function enabledTools<T extends { name: string; optIn?: boolean }>(
  tools: readonly T[],
  names: readonly string[],
  groups: readonly string[] = [],
): T[] {
  const explicit = new Set(names);
  const added = new Set(groups);
  return tools.filter(
    (tool) => explicit.has(tool.name) || (!tool.optIn && (!names.length || added.has(tool.name))),
  );
}

export function memoryCommand(text: string) {
  const match = /^(记住|忘记|remember|forget)(?:[：:]\s*|\s+)(.+)$/iu.exec(text.trim());
  if (match)
    return { action: /记住|remember/i.test(match[1]!) ? "save" : "forget", note: match[2]!.trim() };
  if (/^(查看记忆|我的记忆|list memories|show memories)[？?]?$/i.test(text.trim()))
    return { action: "list", note: "" };
  return null;
}
