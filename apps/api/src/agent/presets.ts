import type { Db } from "@epoch/db";
import { findAgentPreset, listAgentPresets } from "@epoch/db";

/**
 * 专家模式（preset）：一组工具白名单 + SKILL/MCP 声明 + 系统提示词偏好。
 *
 * - 内置模式写在代码里（standard / ptc / minimal / creative），全局可读；
 * - 自定义模式存 `agent_presets`（用户私有），支持「长线运营」「短线擒龙」这类
 *   领域偏好；
 * - 会话创建时绑定 presetId；运行期只读取一次（与消息一起重建），因此修改模式
 *   定义会影响之后的运行，但不会改写历史会话的系统提示词。
 *
 * 工具白名单为空 = 全部工具；SKILL/MCP 目前作为声明保存，等对应运行时接好后
 * 才参与装配（本轮先用 tools + 系统提示词）。
 */

export const BUILTIN_TOOL_NAMES = [
  "get_market_overview",
  "search_instruments",
  "get_instrument",
  "get_candles",
  "get_indicators",
  "run_backtest",
  "get_watchlist",
  "run_validation",
] as const;

export interface AgentPresetDefinition {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  tools: string[];
  skills: string[];
  mcpServers: string[];
  /** Per-tool default arguments merged under the model's arguments. */
  toolDefaults?: Record<string, Record<string, unknown>>;
  /** Optional model override for this mode (session model). */
  model?: string | null;
  builtin: boolean;
}

export const BUILTIN_PRESETS: readonly AgentPresetDefinition[] = [
  {
    id: "standard",
    name: "标准模式",
    description: "处理代码、文件和资料，合适大多数任务。",
    systemPrompt: "",
    tools: [],
    skills: [],
    mcpServers: [],
    builtin: true,
  },
  {
    id: "ptc",
    name: "PTC 模式",
    description: "包含标准模式所有能力，更适合批量调用工具并筛选、整理、统计结果。",
    systemPrompt:
      "优先成批调用工具（一次请求里并行多个标的/区间），再统一筛选、去重、统计；需要多步推导时先给中间表再给结论。",
    tools: [],
    skills: [],
    mcpServers: [],
    builtin: true,
  },
  {
    id: "minimal",
    name: "极简模式",
    description: "只暴露最少的行情工具，适合快速核对与基础事实确认。",
    systemPrompt:
      "保持回答极简：只给结论与关键数字，不做长篇叙述；工具够用即可，不要额外扩展分析。",
    tools: ["get_market_overview", "search_instruments", "get_instrument", "get_candles"],
    skills: [],
    mcpServers: [],
    builtin: true,
  },
  {
    id: "creative",
    name: "创造模式",
    description: "更开放的探索模式，允许组合工具与验证路径，产出可复用的研究框架。",
    systemPrompt:
      "鼓励提出假设并用工具验证；明确区分「观察」「假设」「验证结果」，失败路径也要说明。",
    tools: [],
    skills: [],
    mcpServers: [],
    builtin: true,
  },
];

/** SKILL = 一段领域方法提示词，随 preset 注入系统提示词。 */
export interface SkillDefinition {
  id: string;
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
  prompt: string;
}

export const BUILTIN_SKILLS: readonly SkillDefinition[] = [
  {
    id: "trend-following",
    nameEn: "Trend following",
    descriptionEn: "Read trend structure with moving averages before discussing entries.",
    name: "趋势跟随",
    description: "用均线/结构判断趋势，避免逆势抄底。",
    prompt:
      "分析时先判断趋势结构（日线/周线均线排列、高低点），再讨论入场；趋势不明时明确说「无趋势」。",
  },
  {
    id: "risk-control",
    nameEn: "Risk first",
    descriptionEn: "Define invalidation, stop level and position size for every conclusion.",
    name: "风控优先",
    description: "先定义风险再谈收益：止损位、仓位、最大回撤。",
    prompt:
      "任何结论都附带风险边界：失效条件/止损位、最坏情况、仓位建议；没有风险边界的观点不要给。",
  },
  {
    id: "valuation",
    nameEn: "Valuation lens",
    descriptionEn: "Use valuation percentiles and peer comparisons; say when data is insufficient.",
    name: "估值视角",
    description: "用估值分位与基本面解释价格。",
    prompt: "涉及估值时给出历史分位、同行对比与口径；数据不足时明确说「无法判断」。",
  },
  {
    id: "auction",
    nameEn: "Opening auction",
    descriptionEn: "Read 09:15–09:25 matched/unmatched volume and the 09:25 print versus the open.",
    name: "集合竞价",
    description: "从集合竞价/盘口解读开盘意图。",
    prompt:
      "若问题涉及开盘/竞价，优先看 09:15–09:25 的匹配量与未匹配量、09:25 定价格与 09:30 后走势的对照。",
  },
  {
    id: "short-term",
    nameEn: "Short-term rhythm",
    descriptionEn: "Focus on volume/price, turnover, sector linkage and a concrete time window.",
    name: "短线节奏",
    description: "围绕量价与情绪做短周期判断。",
    prompt:
      "短线问题聚焦量价关系、换手、板块联动与情绪周期；给明确的时间窗口（如次日/3日），不写长期故事。",
  },
];

/** MCP 服务器 = 一组工具（本轮用内置分组代表已注册的 MCP 能力）。 */
export interface McpServerDefinition {
  id: string;
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
  tools: string[];
}

export const BUILTIN_MCP_SERVERS: readonly McpServerDefinition[] = [
  {
    id: "epoch-market",
    nameEn: "Epoch Market",
    descriptionEn: "Market overview, instrument search, candles and indicators.",
    name: "Epoch 行情",
    description: "行情概览、标的检索、K 线与指标。",
    tools: [
      "get_market_overview",
      "search_instruments",
      "get_instrument",
      "get_candles",
      "get_indicators",
    ],
  },
  {
    id: "epoch-research",
    nameEn: "Epoch Research",
    descriptionEn: "Backtests, walk-forward validation and the featured watchlist.",
    name: "Epoch 研究",
    description: "回测、验证与自选股。",
    tools: ["run_backtest", "run_validation", "get_watchlist"],
  },
];

/** 发现页的外部 MCP 服务建议：尚未接入运行时，仅登记意图。 */
export const AVAILABLE_MCP_SERVERS = [
  {
    id: "browser-skill",
    name: "浏览器自动化",
    nameEn: "Browser automation",
    description: "打开网页、截图、抓取渲染后的内容；需接入 bsk/浏览器 MCP。",
    descriptionEn: "Open pages, take screenshots and read rendered content (bsk/browser MCP).",
  },
  {
    id: "weknora",
    name: "知识库检索",
    nameEn: "Knowledge retrieval",
    description: "在自有知识库中做语义检索与 RAG 问答；需接入 WeKnora MCP。",
    descriptionEn: "Semantic search and RAG over your own documents (WeKnora MCP).",
  },
  {
    id: "filesystem",
    name: "本地文件",
    nameEn: "Local files",
    description: "读取/写入受控目录中的笔记与研究报告；需接入文件系统 MCP。",
    descriptionEn: "Read and write notes/reports in a scoped directory (filesystem MCP).",
  },
] as const;

export function knownSkillIds(): readonly string[] {
  return BUILTIN_SKILLS.map((skill) => skill.id);
}

export function knownMcpServerIds(): readonly string[] {
  return BUILTIN_MCP_SERVERS.map((server) => server.id);
}

/** The SKILL block appended after the preset's own system prompt. */
export function skillPromptFor(preset: Pick<AgentPresetDefinition, "skills">): string {
  const skills = preset.skills
    .map((id) => BUILTIN_SKILLS.find((skill) => skill.id === id))
    .filter((skill): skill is SkillDefinition => skill !== undefined);
  if (skills.length === 0) return "";
  return ["## 启用的 SKILL", ...skills.map((skill) => `### ${skill.name}\n${skill.prompt}`)].join(
    "\n",
  );
}
export function builtinPreset(id: string | null | undefined): AgentPresetDefinition | null {
  if (id === null || id === undefined || id.length === 0) return BUILTIN_PRESETS[0] ?? null;
  return BUILTIN_PRESETS.find((preset) => preset.id === id) ?? null;
}

/** Resolve a session's preset: builtin first, then the owner's custom row. */
export async function resolveAgentPreset(
  db: Db,
  presetId: string | null | undefined,
  userId: string | null,
): Promise<AgentPresetDefinition> {
  const builtin = builtinPreset(presetId);
  if (builtin !== null) return builtin;
  if (presetId !== null && presetId !== undefined) {
    const row = await findAgentPreset(db, presetId);
    if (row !== null) {
      const owned = row.userId === null || row.userId === userId;
      if (owned) {
        return {
          id: row.id,
          name: row.name,
          description: row.description,
          systemPrompt: row.systemPrompt,
          model: row.model ?? null,
          tools: row.tools ?? [],
          skills: row.skills ?? [],
          mcpServers: row.mcpServers ?? [],
          toolDefaults: row.toolDefaults ?? {},
          builtin: false,
        };
      }
    }
  }
  return BUILTIN_PRESETS[0] as AgentPresetDefinition;
}

export interface PresetView extends Omit<AgentPresetDefinition, "systemPrompt"> {
  /** Full prompt is only returned for the editor. */
  systemPrompt: string;
}

export async function listPresetViews(db: Db, userId: string | null): Promise<PresetView[]> {
  const customs = userId === null ? [] : await listAgentPresets(db, userId);
  const rows: PresetView[] = customs.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    systemPrompt: row.systemPrompt,
    model: row.model ?? null,
    tools: row.tools ?? [],
    skills: row.skills ?? [],
    mcpServers: row.mcpServers ?? [],
    toolDefaults: row.toolDefaults ?? {},
    builtin: false,
  }));
  return [...BUILTIN_PRESETS.map((preset) => ({ ...preset })), ...rows];
}

/**
 * Merge a preset's per-tool default arguments into the tool execution.
 *
 * Defaults only fill parameters the model did not send (model wins), so they
 * behave like form defaults rather than overrides.
 */
export function applyToolDefaults<T extends { name: string; execute: unknown }>(
  tools: readonly T[],
  defaults: Record<string, Record<string, unknown>>,
): T[] {
  return tools.map((tool) => {
    const values = defaults[tool.name];
    if (values === undefined || Object.keys(values).length === 0) return tool;
    const execute = tool.execute as (...args: unknown[]) => unknown;
    return {
      ...tool,
      execute: (args: unknown, ...rest: unknown[]) =>
        execute(
          { ...values, ...(args !== null && typeof args === "object" ? (args as object) : {}) },
          ...rest,
        ),
    } as T;
  });
}

/**
 * Apply a preset's tool allowlist plus the tools of its MCP groups.
 *
 * Empty allowlist = every tool. Selecting an MCP server adds its tools to the
 * allowlist, so a preset can say 「只给行情工具，但启用 Epoch 研究 MCP」without
 * listing every tool by hand.
 */
export function toolsForPreset<T extends { name: string }>(
  tools: readonly T[],
  preset: Pick<AgentPresetDefinition, "tools" | "mcpServers">,
): T[] {
  const mcpTools = new Set(
    preset.mcpServers.flatMap(
      (id) => BUILTIN_MCP_SERVERS.find((server) => server.id === id)?.tools ?? [],
    ),
  );
  if (preset.tools.length === 0) return [...tools];
  const allowed = new Set([...preset.tools, ...mcpTools]);
  return tools.filter((tool) => allowed.has(tool.name));
}
