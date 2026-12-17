import { API_URL, apiError, fetchJson } from "./api";

export interface AgentPreset {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  model?: string | null;
  tools: string[];
  skills: string[];
  mcpServers: string[];
  toolDefaults?: Record<string, Record<string, unknown>>;
  builtin: boolean;
}

export interface AgentToolInfo {
  optIn?: boolean;
  name: string;
  label: string;
  labelZh?: string;
  description: string;
  descriptionZh?: string;
  parameters?: unknown;
  usage?: number;
}

export interface AgentSkillInfo {
  prompt: string;
  id: string;
  name: string;
  nameEn?: string;
  description: string;
  descriptionEn?: string;
}

export interface AgentMcpServerInfo {
  id: string;
  name: string;
  nameEn?: string;
  description: string;
  descriptionEn?: string;
  tools: string[];
}

export interface AgentDiscoverItem {
  id: string;
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
}

export interface AgentCatalog {
  tools: AgentToolInfo[];
  skills: AgentSkillInfo[];
  mcpServers: AgentMcpServerInfo[];
  discover?: AgentDiscoverItem[];
}

export interface AgentPresetInput {
  name: string;
  description?: string;
  systemPrompt?: string;
  model?: string | null;
  tools?: string[];
  skills?: string[];
  mcpServers?: string[];
  toolDefaults?: Record<string, Record<string, unknown>>;
}

export async function listAgentPresets(): Promise<AgentPreset[]> {
  const data = await fetchJson<{ presets: AgentPreset[] }>(`${API_URL}/api/v1/agent/presets`, {
    credentials: "include",
  });
  return data.presets;
}

export async function listAgentTools(): Promise<AgentCatalog> {
  return await fetchJson<AgentCatalog>(`${API_URL}/api/v1/agent/tools`, {
    credentials: "include",
  });
}

export async function createAgentPreset(input: AgentPresetInput): Promise<AgentPreset> {
  const data = await fetchJson<{ preset: AgentPreset }>(`${API_URL}/api/v1/agent/presets`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(input),
  });
  return data.preset;
}

export async function updateAgentPreset(
  id: string,
  input: Partial<AgentPresetInput>,
): Promise<AgentPreset> {
  const data = await fetchJson<{ preset: AgentPreset }>(
    `${API_URL}/api/v1/agent/presets/${encodeURIComponent(id)}`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify(input),
    },
  );
  return data.preset;
}

export async function deleteAgentPreset(id: string): Promise<void> {
  const response = await fetch(`${API_URL}/api/v1/agent/presets/${encodeURIComponent(id)}`, {
    method: "DELETE",
    credentials: "include",
  });
  if (!response.ok) throw await apiError(response);
}
