"use client";

import type {
  AgentMessage,
  AssistantMessage,
  SummaryMessage,
  ToolCallContent,
  ToolResultMessage,
  UserMessage,
} from "@epoch/agent";
import { cn } from "@epoch/ui";
import { Sparkles } from "lucide-react";
import { useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { LiveToolRun } from "@/lib/agent";
import { useI18n } from "@/lib/i18n";
import { ToolCard } from "./tool-card";

interface MessageListProps {
  messages: AgentMessage[];
  streaming: AssistantMessage | null;
  liveRuns: Record<string, LiveToolRun>;
}

export function MessageList({ messages, streaming, liveRuns }: MessageListProps) {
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
  message,
  results,
  liveRuns,
  streaming,
}: {
  message: AssistantMessage;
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

function Markdown({ children }: { children: string }) {
  return (
    <div
      className={cn(
        "text-sm leading-relaxed text-foreground/90",
        "[&_p]:my-2 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
        "[&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5",
        "[&_li]:my-0.5 [&_li]:pl-0.5",
        "[&_strong]:font-semibold [&_strong]:text-foreground",
        "[&_em]:text-foreground/80",
        "[&_a]:text-accent [&_a]:underline [&_a]:underline-offset-2",
        "[&_h1]:mt-4 [&_h1]:text-base [&_h1]:font-semibold [&_h1]:text-foreground",
        "[&_h2]:mt-4 [&_h2]:text-sm [&_h2]:font-semibold [&_h2]:text-foreground",
        "[&_h3]:mt-3 [&_h3]:text-sm [&_h3]:font-medium [&_h3]:text-foreground",
        "[&_code]:rounded [&_code]:bg-panel [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.85em]",
        "[&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-border/70 [&_pre]:bg-background/60 [&_pre]:p-3",
        "[&_pre_code]:bg-transparent [&_pre_code]:p-0",
        "[&_table]:my-3 [&_table]:w-full [&_table]:text-xs",
        "[&_th]:border-b [&_th]:border-border [&_th]:px-2 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-medium",
        "[&_td]:border-b [&_td]:border-border/50 [&_td]:px-2 [&_td]:py-1.5",
        "[&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted",
        "[&_hr]:my-4 [&_hr]:border-border/60",
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children: label }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {label}
            </a>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
