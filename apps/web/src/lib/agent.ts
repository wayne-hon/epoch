import type { AgentMessage } from "@epoch/agent";
import type { Effort, FolderCommand, WorkspaceCommand } from "@epoch/agent/workspace";
import { API_URL, apiError, client } from "./api";

export interface AgentSession {
  enabledTools?: string[];
  workspaceId: string | null;
  effort: Effort;
  id: string;
  title: string;
  model: string;
  provider: string;
  createdAt: string;
  updatedAt: string;
  running: boolean;
  archived: boolean;
  parentId: string | null;
  presetId: string | null;
}

export interface AgentSessionDetail extends AgentSession {
  messages: AgentMessage[];
}

export type AgentPromptMode = "prompt" | "steer" | "followUp";

export type { LiveToolRun } from "@epoch/agent";

export async function updateFolder(command: FolderCommand) {
  const response = await client.api.v1.agent.workspaces.$post({ json: command });
  if (!response.ok) throw await apiError(response);
  return response.json();
}
export async function createAgentSession(
  presetId?: string,
  workspaceId?: string | null,
): Promise<AgentSession> {
  const response = await client.api.v1.agent.sessions.$post({ json: { presetId, workspaceId } });
  if (!response.ok) throw await apiError(response);
  const body = await response.json();
  return body.session;
}

export async function listAgentSessions() {
  const response = await client.api.v1.agent.sessions.$get();
  if (!response.ok) throw await apiError(response);
  const body = await response.json();
  return body;
}

export async function getAgentSession(id: string): Promise<AgentSessionDetail> {
  const response = await client.api.v1.agent.sessions[":id"].$get({ param: { id } });
  if (!response.ok) throw await apiError(response);
  return (await response.json()) as AgentSessionDetail;
}

export async function sendAgentMessage(
  id: string,
  text: string,
  mode: AgentPromptMode,
): Promise<void> {
  const response = await client.api.v1.agent.sessions[":id"].messages.$post({
    param: { id },
    json: { text, mode },
  });
  if (!response.ok) throw await apiError(response);
}

export async function abortAgentSession(id: string): Promise<void> {
  const response = await client.api.v1.agent.sessions[":id"].abort.$post({ param: { id } });
  if (!response.ok) throw await apiError(response);
}

export async function manageWorkspace(id: string, command: WorkspaceCommand) {
  const response = await client.api.v1.agent.sessions[":id"].workspace.$post({
    param: { id },
    json: command,
  });
  if (!response.ok) throw await apiError(response);
  return (await response.json()).session;
}
export async function getFiles(id: string) {
  const response = await client.api.v1.agent.sessions[":id"].workspace.$get({ param: { id } });
  if (!response.ok) throw await apiError(response);
  return response.json();
}
export function agentEventsUrl(id: string): string {
  return `${API_URL}/api/v1/agent/sessions/${id}/events`;
}
