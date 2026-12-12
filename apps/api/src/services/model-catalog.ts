/**
 * 模型目录探测（「填好 API 地址 + Key 后获取可用模型」）。
 *
 * 支持三种协议：
 * - `openai`：`GET {base}/models`，`Authorization: Bearer`（OpenAI 兼容网关/Ollama/vLLM）
 * - `anthropic`：`GET {base}/models`，`x-api-key` + `anthropic-version`
 * - `gemini`：`GET {base}/models?key=…`，返回 `models[].name`（去掉 `models/` 前缀）
 *
 * 只做一次只读请求，不写库、不缓存、不记录 Key；默认读取当前进程的
 * `AGENT_BASE_URL` / `AGENT_API_KEY` / `AGENT_PROTOCOL`，也接受请求临时值。
 */

const TIMEOUT_MS = 8_000;

export type ModelProtocol = "openai" | "anthropic" | "gemini";

export class ModelCatalogError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ModelCatalogError";
  }
}

const PRIVATE_HOST =
  /^(localhost|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|::1)$/i;

/** Validate and normalise a provider base URL (no trailing slash, http/https only). */
export function normalizeBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ModelCatalogError("invalid_base_url", "API 地址不是合法 URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ModelCatalogError("invalid_base_url", "API 地址只支持 http/https");
  }
  // Config-page probe must not become an SSRF pivot into the internal network.
  if (PRIVATE_HOST.test(url.hostname) && process.env.ALLOW_PRIVATE_MODEL_URL !== "1") {
    throw new ModelCatalogError("private_host_blocked", "不允许探测内网地址");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

/** Extract sorted unique model ids from an OpenAI-compatible list response. */
export function parseModelIds(payload: unknown): string[] {
  const ids = new Set<string>();
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) collect(item);
      return;
    }
    if (value === null || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (typeof record.id === "string" && record.id.length > 0) ids.add(record.id);
    if (record.data !== undefined) collect(record.data);
  };
  collect(payload);
  return [...ids].sort((left, right) => left.localeCompare(right));
}

/** Gemini returns `{ models: [{ name: "models/gemini-1.5-pro", … }] }`. */
export function parseGeminiModels(payload: unknown): string[] {
  const record = payload as { models?: Array<{ name?: unknown }> } | null;
  if (record === null || !Array.isArray(record.models)) return [];
  const ids = new Set<string>();
  for (const model of record.models) {
    if (typeof model?.name !== "string") continue;
    ids.add(model.name.replace(/^models\//, ""));
  }
  return [...ids].sort((left, right) => left.localeCompare(right));
}

export interface ModelCatalogOptions {
  baseUrl?: string;
  apiKey?: string;
  protocol?: ModelProtocol | string;
}

interface CatalogRequest {
  url: string;
  headers: Record<string, string>;
}

function catalogRequest(baseUrl: string, apiKey: string, protocol: ModelProtocol): CatalogRequest {
  const base = normalizeBaseUrl(baseUrl);
  if (protocol === "anthropic") {
    return {
      url: `${base}/models`,
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    };
  }
  if (protocol === "gemini") {
    const url = new URL(`${base}/models`);
    url.searchParams.set("key", apiKey);
    return { url: url.toString(), headers: {} };
  }
  return { url: `${base}/models`, headers: { authorization: `Bearer ${apiKey}` } };
}

export function resolveProtocol(value: string | undefined): ModelProtocol {
  if (value === "anthropic" || value === "gemini") return value;
  return "openai";
}

export async function fetchModelCatalog(
  options: ModelCatalogOptions,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const baseUrl = (options.baseUrl ?? process.env.AGENT_BASE_URL ?? "").trim();
  const apiKey = (options.apiKey ?? process.env.AGENT_API_KEY ?? "").trim();
  const protocol = resolveProtocol(options.protocol ?? process.env.AGENT_PROTOCOL);
  if (baseUrl.length === 0) {
    throw new ModelCatalogError("missing_base_url", "尚未配置 API 地址");
  }
  if (apiKey.length === 0) {
    throw new ModelCatalogError("missing_api_key", "尚未配置 API Key");
  }
  const request = catalogRequest(baseUrl, apiKey, protocol);
  let response: Response;
  try {
    response = await fetchImpl(request.url, {
      headers: request.headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ModelCatalogError("network_error", "无法连接模型服务");
  }
  if (!response.ok) {
    throw new ModelCatalogError(`upstream_${response.status}`, `模型服务返回 ${response.status}`);
  }
  const payload: unknown = await response.json().catch(() => null);
  const models = protocol === "gemini" ? parseGeminiModels(payload) : parseModelIds(payload);
  if (models.length === 0) {
    throw new ModelCatalogError("empty_catalog", "服务未返回任何模型");
  }
  return models;
}
