import type { AgentMessage, JsonValue, ToolCallContent } from "@epoch/agent";
import { API_URL, apiError, client } from "./api";

export interface AgentSession {
  id: string;
  title: string;
  model: string;
  provider: string;
  createdAt: string;
  updatedAt: string;
  running: boolean;
}

export interface AgentSessionDetail extends AgentSession {
  messages: AgentMessage[];
}

export type AgentPromptMode = "prompt" | "steer" | "followUp";

export interface LiveToolRun {
  toolCallId: string;
  toolName: string;
  args: JsonValue;
  status: "running" | "done" | "error";
  content?: string;
  details?: JsonValue;
  durationMs?: number;
}

export async function createAgentSession(): Promise<AgentSession> {
  const response = await client.api.v1.agent.sessions.$post({ json: {} });
  if (!response.ok) throw await apiError(response);
  const body = await response.json();
  return body.session;
}

export async function listAgentSessions(): Promise<AgentSession[]> {
  const response = await client.api.v1.agent.sessions.$get();
  if (!response.ok) throw await apiError(response);
  const body = await response.json();
  return body.sessions;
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

export async function compactAgentSession(
  id: string,
): Promise<{ compacted: boolean; summary?: string }> {
  const response = await client.api.v1.agent.sessions[":id"].compact.$post({ param: { id } });
  if (!response.ok) throw await apiError(response);
  return response.json();
}

export function agentEventsUrl(id: string): string {
  return `${API_URL}/api/v1/agent/sessions/${id}/events`;
}

export function toolCallOf(message: AgentMessage): ToolCallContent[] {
  if (message.role !== "assistant") return [];
  return message.content.filter((part): part is ToolCallContent => part.type === "toolCall");
}
