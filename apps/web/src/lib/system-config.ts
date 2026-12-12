import { API_URL, fetchJson } from "./api";

export interface SystemConfigFieldView {
  key: string;
  group: "datasource" | "agent";
  kind: "secret" | "text" | "number" | "select";
  zh: string;
  en: string;
  noteZh?: string;
  noteEn?: string;
  options?: string[];
  value: string | null;
  set: boolean;
  hint?: string;
}

export interface SystemConfigView {
  groups: Array<{ id: "datasource" | "agent"; fields: SystemConfigFieldView[] }>;
  restartRequired: boolean;
}

export async function getSystemConfig(): Promise<SystemConfigView> {
  return await fetchJson<SystemConfigView>(`${API_URL}/api/v1/system/config`, {
    cache: "no-store",
    credentials: "include",
  });
}

export async function saveSystemConfig(
  values: Record<string, string | null>,
): Promise<{ updated: string[]; restartRequired: boolean; config: SystemConfigView }> {
  return await fetchJson<{
    updated: string[];
    restartRequired: boolean;
    config: SystemConfigView;
  }>(`${API_URL}/api/v1/system/config`, {
    method: "PUT",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ values }),
  });
}

export async function fetchModelCatalogApi(input: {
  baseUrl?: string;
  apiKey?: string;
  protocol?: string;
}): Promise<string[]> {
  const response = await fetch(`${API_URL}/api/v1/system/models`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    throw new Error(body?.error?.message ?? "获取模型失败");
  }
  const data = (await response.json()) as { models: string[] };
  return data.models;
}
