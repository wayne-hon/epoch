import { API_URL, fetchJson } from "./api";

export type AutomationKind = "schedule" | "condition";
export type AutomationMetric = "price" | "changePercent";
export type AutomationOperator = "gte" | "lte";
export type AutomationRunStatus = "running" | "completed" | "failed" | "skipped";

export interface AutomationSchedule {
  time: string;
  daysOfWeek: number[];
}

export interface AutomationCondition {
  symbol: string;
  metric: AutomationMetric;
  operator: AutomationOperator;
  value: number;
}

export interface Automation {
  id: string;
  name: string;
  kind: AutomationKind;
  enabled: boolean;
  prompt: string;
  presetId: string | null;
  schedule: AutomationSchedule | null;
  condition: AutomationCondition | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  sessionId: string | null;
  lastSessionId: string | null;
  lastStatus: AutomationRunStatus | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationInput {
  name: string;
  kind: AutomationKind;
  enabled?: boolean;
  prompt: string;
  sessionId?: string | null;
  presetId?: string | null;
  schedule?: AutomationSchedule | null;
  condition?: AutomationCondition | null;
}

const CREDENTIALS: RequestInit = { credentials: "include" };

export async function listAgentAutomations(): Promise<Automation[]> {
  const data = await fetchJson<{ automations: Automation[] }>(
    `${API_URL}/api/v1/agent/automations`,
    CREDENTIALS,
  );
  return data.automations;
}

export async function createAgentAutomation(input: AutomationInput): Promise<Automation> {
  const data = await fetchJson<{ automation: Automation }>(`${API_URL}/api/v1/agent/automations`, {
    ...CREDENTIALS,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return data.automation;
}

export async function updateAgentAutomation(
  id: string,
  patch: Partial<AutomationInput>,
): Promise<Automation> {
  const data = await fetchJson<{ automation: Automation }>(
    `${API_URL}/api/v1/agent/automations/${encodeURIComponent(id)}`,
    {
      ...CREDENTIALS,
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
  return data.automation;
}

export async function deleteAgentAutomation(id: string): Promise<void> {
  await fetchJson<{ deleted: true }>(
    `${API_URL}/api/v1/agent/automations/${encodeURIComponent(id)}`,
    { ...CREDENTIALS, method: "DELETE" },
  );
}

export async function runAgentAutomation(
  id: string,
): Promise<{ automation: Automation; sessionId: string }> {
  return await fetchJson<{ automation: Automation; sessionId: string }>(
    `${API_URL}/api/v1/agent/automations/${encodeURIComponent(id)}/run`,
    { ...CREDENTIALS, method: "POST" },
  );
}
