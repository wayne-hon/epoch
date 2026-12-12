import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/** Environment variables exposed on the system config page (allow-list only). */
export type ConfigGroupId = "datasource" | "agent";

export interface ConfigField {
  key: string;
  group: ConfigGroupId;
  kind: "secret" | "text" | "number" | "select";
  options?: readonly string[];
  zh: string;
  en: string;
  noteZh?: string;
  noteEn?: string;
}

export const CONFIG_FIELDS: readonly ConfigField[] = [
  {
    key: "BY_API_KEY",
    group: "datasource",
    kind: "secret",
    zh: "必盈 API Key",
    en: "Biying API key",
    noteZh: "付费源，URL 路径中传递，永不写日志",
    noteEn: "Paid source; travels in the URL path, never logged",
  },
  {
    key: "FUYAO_API_KEY",
    group: "datasource",
    kind: "secret",
    zh: "复尧 API Key",
    en: "Fuyao API key",
  },
  {
    key: "TUSHARE_TOKEN",
    group: "datasource",
    kind: "secret",
    zh: "Tushare Token",
    en: "Tushare token",
  },
  {
    key: "AGENT_PROVIDER",
    group: "agent",
    kind: "select",
    options: ["mock", "openai"],
    zh: "模型提供方",
    en: "Model provider",
    noteZh: "mock 为确定性演示数据，openai 走兼容接口",
    noteEn: "mock = deterministic demo provider; openai = OpenAI-compatible endpoint",
  },
  {
    key: "AGENT_PROVIDER_ID",
    group: "agent",
    kind: "text",
    zh: "Provider ID",
    en: "Provider ID",
    noteZh: "小写字母开头的标识，用于区分不同的自定义提供商",
    noteEn: "Lowercase identifier that distinguishes custom providers",
  },
  {
    key: "AGENT_PROVIDER_NAME",
    group: "agent",
    kind: "text",
    zh: "显示名称",
    en: "Display name",
  },
  {
    key: "AGENT_PROTOCOL",
    group: "agent",
    kind: "select",
    options: ["openai", "anthropic", "gemini"],
    zh: "API 协议",
    en: "API protocol",
    noteZh: "openai=OpenAI 兼容；anthropic=Claude 风格；gemini=Google 风格",
    noteEn: "openai = OpenAI-compatible; anthropic = Claude style; gemini = Google style",
  },
  {
    key: "AGENT_MODEL",
    group: "agent",
    kind: "text",
    zh: "默认模型",
    en: "Default model",
  },
  {
    key: "AGENT_BASE_URL",
    group: "agent",
    kind: "text",
    zh: "接口地址",
    en: "Base URL",
    noteZh: "OpenAI 兼容的 /v1 地址",
    noteEn: "OpenAI-compatible /v1 endpoint",
  },
  {
    key: "AGENT_API_KEY",
    group: "agent",
    kind: "secret",
    zh: "模型 API Key",
    en: "Model API key",
  },
  {
    key: "AGENT_FAST_MODEL",
    group: "agent",
    kind: "text",
    zh: "快速模型（可选）",
    en: "Fast model (optional)",
  },
  {
    key: "AGENT_DEEP_MODEL",
    group: "agent",
    kind: "text",
    zh: "深度模型（可选）",
    en: "Deep model (optional)",
  },
  {
    key: "AGENT_TEMPERATURE",
    group: "agent",
    kind: "number",
    zh: "温度",
    en: "Temperature",
  },
];

const SECRET_FILE = ".epoch/secret.json";

/** Merge-and-write the secret file (used by config + vendor limit pages). */
export function writeSecretFile(map: Record<string, string>): void {
  writeFileSync(secretPath(), `${JSON.stringify(map, null, 2)}\n`, "utf8");
}

/**
 * Locate the repo root that owns `.epoch/` by walking up from the process cwd.
 * The API runs with cwd=apps/api (pnpm filter), while secrets live at the repo
 * root; trusting process.cwd() here wrote to the wrong place.
 */
export function epochRoot(): string {
  let directory = process.cwd();
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(resolve(directory, ".epoch"))) return directory;
    const parent = resolve(directory, "..");
    if (parent === directory) break;
    directory = parent;
  }
  return process.cwd();
}

export function secretPath(): string {
  return resolve(epochRoot(), SECRET_FILE);
}

export function readSecretFile(): Record<string, string> {
  try {
    if (!existsSync(secretPath())) return {};
    const parsed: unknown = JSON.parse(readFileSync(secretPath(), "utf8"));
    if (parsed === null || typeof parsed !== "object") return {};
    const map: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") map[key] = value;
    }
    return map;
  } catch {
    return {};
  }
}

export interface ConfigFieldView {
  key: string;
  group: ConfigGroupId;
  kind: ConfigField["kind"];
  zh: string;
  en: string;
  noteZh?: string;
  noteEn?: string;
  options?: readonly string[];
  /** Secret values are never returned; only whether one is set and its last 4. */
  value: string | null;
  set: boolean;
  hint?: string;
}

export interface SystemConfigView {
  groups: Array<{ id: ConfigGroupId; fields: ConfigFieldView[] }>;
  restartRequired: boolean;
}

/** Read model: secrets are masked to `set + last4`, never returned in full. */
export function readSystemConfig(): SystemConfigView {
  const fields = CONFIG_FIELDS.map((field): ConfigFieldView => {
    const raw = process.env[field.key];
    const value = typeof raw === "string" && raw.length > 0 ? raw : null;
    const secret = field.kind === "secret";
    return {
      key: field.key,
      group: field.group,
      kind: field.kind,
      zh: field.zh,
      en: field.en,
      ...(field.noteZh === undefined ? {} : { noteZh: field.noteZh }),
      ...(field.noteEn === undefined ? {} : { noteEn: field.noteEn }),
      ...(field.options === undefined ? {} : { options: field.options }),
      value: secret ? null : value,
      set: value !== null,
      ...(secret && value !== null ? { hint: value.slice(-4) } : {}),
    };
  });
  return {
    groups: [
      { id: "datasource", fields: fields.filter((field) => field.group === "datasource") },
      { id: "agent", fields: fields.filter((field) => field.group === "agent") },
    ],
    restartRequired: false,
  };
}

export interface SystemConfigUpdateResult {
  updated: string[];
  restartRequired: boolean;
}

/**
 * Persist allow-listed values into `.epoch/secret.json` and the current process
 * environment. Values are trimmed; an empty value removes the key.
 *
 * Datasource clients and the agent provider snapshot their config at creation
 * (boot), so `restartRequired` tells the UI the change is durable but needs an
 * API restart before every consumer picks it up.
 */
export function updateSystemConfig(
  values: Record<string, string | null | undefined>,
): SystemConfigUpdateResult {
  const allowed = new Map(CONFIG_FIELDS.map((field) => [field.key, field]));
  const file = readSecretFile();
  const updated: string[] = [];
  let restartRequired = false;

  for (const [key, raw] of Object.entries(values)) {
    const field = allowed.get(key);
    if (field === undefined) continue;
    const value = typeof raw === "string" ? raw.trim() : "";
    if (value.length === 0) {
      delete file[key];
      delete process.env[key];
      updated.push(key);
      continue;
    }
    file[key] = value;
    process.env[key] = value;
    updated.push(key);
    if (key.startsWith("AGENT_") || key.startsWith("DATASOURCE_")) restartRequired = true;
  }

  if (updated.length > 0) {
    writeFileSync(secretPath(), `${JSON.stringify(file, null, 2)}\n`, "utf8");
  }
  return { updated, restartRequired };
}
