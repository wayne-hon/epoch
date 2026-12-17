"use client";

import type {
  AgentMessage,
  AssistantMessage,
  SummaryMessage,
  ToolCallContent,
  ToolResultMessage,
  UserMessage,
} from "@epoch/agent";
import { Sparkles } from "lucide-react";
import { useMemo } from "react";
import type { LiveToolRun } from "@/lib/agent";
import { useI18n } from "@/lib/i18n";
import { Markdown } from "../markdown";
import { ToolCard } from "./tool-card";

interface MessageListProps {
  onAnswer?: (answer: string) => void;
  tools?: string[];
  messages: AgentMessage[];
  streaming: AssistantMessage | null;
  liveRuns: Record<string, LiveToolRun>;
}

export function MessageList({
  messages,
  streaming,
  liveRuns,
  onAnswer,
  tools = [],
}: MessageListProps) {
  const results = useMemo(() => {
    const map = new Map<string, ToolResultMessage>();
    for (const message of messages) {
      if (message.role === "toolResult") map.set(message.toolCallId, message);
    }
    return map;
  }, [messages]);

  const visible = messages.filter(
    (message) => message.role !== "system" && message.role !== "toolResult",
  );

  return (
    <div className="space-y-7">
      {visible.map((message) => {
        switch (message.role) {
          case "user":
            return <UserBubble key={message.id} message={message} />;
          case "assistant":
            return (
              <AssistantBlock
                key={message.id}
                message={message}
                onAnswer={tools.includes("ask_user") ? onAnswer : undefined}
                onResearch={
                  tools.includes("get_candles") && tools.includes("get_indicators")
                    ? onAnswer
                    : undefined
                }
                latest={message === visible.at(-1)}
                results={results}
                liveRuns={liveRuns}
              />
            );
          case "summary":
            return <SummaryCard key={message.id} message={message} />;
          default:
            return null;
        }
      })}

      {streaming ? (
        <AssistantBlock message={streaming} results={results} liveRuns={liveRuns} streaming />
      ) : null}
    </div>
  );
}

function UserBubble({ message }: { message: UserMessage }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] rounded-2xl rounded-br-md border border-accent/20 bg-accent/[0.07] px-4 py-2.5 text-sm leading-relaxed text-foreground">
        <p className="whitespace-pre-wrap">{message.content}</p>
      </div>
    </div>
  );
}

function AssistantBlock({
  latest,
  onAnswer,
  onResearch,
  message,
  results,
  liveRuns,
  streaming,
}: {
  message: AssistantMessage;
  latest?: boolean;
  onAnswer?: (answer: string) => void;
  onResearch?: (answer: string) => void;
  results: Map<string, ToolResultMessage>;
  liveRuns: Record<string, LiveToolRun>;
  streaming?: boolean;
}) {
  const toolCalls = message.content.filter(
    (part): part is ToolCallContent => part.type === "toolCall",
  );
  const { t, formatDate } = useI18n();
  const thinking = message.content
    .filter((part) => part.type === "thinking")
    .map((part) => (part.type === "thinking" ? part.text : ""))
    .join("");
  const hasVisibleContent = message.content.some(
    (part) => (part.type === "text" && part.text.length > 0) || part.type === "toolCall",
  );

  return (
    <div className="flex gap-3">
      <div className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-md border border-accent/25 bg-accent/10 text-accent">
        <Sparkles className="size-3.5" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="mb-1.5 flex items-center gap-2">
          <span className="text-[11px] font-medium text-foreground">Epoch Analyst</span>
          <span className="text-[10px] text-faint">
            {streaming
              ? t("agent.streaming")
              : formatDate(message.timestamp, { dateStyle: undefined, timeStyle: "short" })}
          </span>
          {message.usage.totalTokens > 0 ? (
            <span className="font-mono text-[9px] text-faint">
              {t("agent.tokensShort", { count: message.usage.totalTokens })}
            </span>
          ) : null}
        </div>

        <div className="space-y-2">
          {message.content.map((part, index) => {
            if (part.type === "text") {
              if (!part.text) return null;
              return <Markdown key={`text-${index}`}>{part.text}</Markdown>;
            }
            if (part.type === "toolCall") {
              return (
                <ToolCard
                  key={part.id}
                  call={part}
                  onAnswer={latest ? onAnswer : undefined}
                  onResearch={onResearch}
                  result={results.get(part.id)}
                  live={liveRuns[part.id]}
                />
              );
            }
            return null;
          })}
        </div>

        {thinking ? (
          <details className="mt-2 rounded border border-border/60 bg-panel/20 px-3 py-2">
            <summary className="cursor-pointer text-[10px] text-faint">
              {t("agent.reasoning")}
            </summary>
            <p className="mt-2 whitespace-pre-wrap text-[11px] leading-relaxed text-muted">
              {thinking}
            </p>
          </details>
        ) : null}

        {!hasVisibleContent && streaming ? (
          <div className="flex items-center gap-1.5 rounded-md border border-border/60 bg-panel/30 px-3 py-2 text-[11px] text-faint">
            <span className="size-1.5 animate-pulse rounded-full bg-accent" />
            {t("agent.thinking")}
          </div>
        ) : null}

        {message.errorMessage ? (
          <div className="mt-2 rounded-md border border-down/25 bg-down/10 px-3 py-2 text-[11px] text-down">
            {message.errorMessage}
          </div>
        ) : null}

        {toolCalls.length === 0 && !hasVisibleContent && !message.errorMessage ? (
          <p className="text-[11px] text-faint">{t("agent.noResponse")}</p>
        ) : null}
      </div>
    </div>
  );
}

function SummaryCard({ message }: { message: SummaryMessage }) {
  const { t, formatNumber } = useI18n();
  return (
    <details className="rounded-lg border border-warning/20 bg-warning/[0.04] px-4 py-3">
      <summary className="cursor-pointer text-[11px] font-medium text-warning">
        {t("agent.summary")} ·{" "}
        {t("agent.tokensBefore", { count: formatNumber(message.tokensBefore) })}
      </summary>
      <p className="mt-3 whitespace-pre-wrap text-xs leading-relaxed text-muted">
        {message.summary}
      </p>
    </details>
  );
}
