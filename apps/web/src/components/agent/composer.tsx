"use client";

import { type Effort, efforts, type WorkspaceCommand } from "@epoch/agent/workspace";
import { Button, cn } from "@epoch/ui";
import { ArrowUp, Square } from "lucide-react";
import type { AgentSession } from "@/lib/agent";
import { useI18n } from "@/lib/i18n";

interface ComposerProps {
  session: AgentSession | null;
  models: string[];
  onConfigure: (command: WorkspaceCommand) => void;
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onFollowUp: () => void;
  activeTools: number;
  disconnected: boolean;
  sending: boolean;
  onStop: () => void;
  running: boolean;
  disabled: boolean;
  notice?: string | null;
}

export function Composer({
  session,
  models,
  onConfigure,
  value,
  onChange,
  onSend,
  onFollowUp,
  activeTools,
  disconnected,
  sending,
  onStop,
  running,
  disabled,
  notice,
}: ComposerProps) {
  const { t } = useI18n();
  const locked = running || disabled || sending;
  const demo = session?.provider === "epoch" || session?.model === "epoch-demo";
  const canSend = !disabled && !sending && Boolean(value.trim());
  const status = disconnected
    ? t("agent.offline")
    : disabled
      ? t("agent.connecting")
      : activeTools
        ? t("agent.activeTools", { count: activeTools })
        : running
          ? t("agent.analyzing")
          : t("agent.ready");

  return (
    <div className="border-t border-border/70 bg-surface/30 px-2 py-2">
      {notice ? (
        <div className="mb-2 flex items-center gap-2 text-[10px] text-accent">
          <span className="size-1 rounded-full bg-accent" />
          {notice}
        </div>
      ) : null}

      <div
        className={cn(
          "rounded-xl border border-border/80 bg-background/70 transition-colors focus-within:border-accent/40 focus-within:ring-2 focus-within:ring-accent/10",
          disabled && "opacity-60",
        )}
      >
        <textarea
          aria-label={running ? t("agent.steerPlaceholder") : t("agent.inputPlaceholder")}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (canSend) onSend();
            }
          }}
          rows={1}
          maxLength={4_000}
          disabled={disabled}
          placeholder={running ? t("agent.steerPlaceholder") : t("agent.inputPlaceholder")}
          className="field-sizing-content max-h-32 min-h-[38px] w-full resize-none bg-transparent px-2.5 py-2 text-[13px] leading-relaxed text-foreground outline-none placeholder:text-faint disabled:cursor-not-allowed"
        />
        <div className="flex flex-wrap items-center justify-between gap-1 px-2 pb-1.5">
          <span role="status" className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted">
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                disconnected
                  ? "bg-down"
                  : disabled
                    ? "bg-faint"
                    : running
                      ? "bg-accent motion-safe:animate-pulse"
                      : "bg-up",
              )}
            />
            <span className="truncate">{status}</span>
          </span>
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            {value.length >= 3500 ? (
              <span className="font-mono text-[10px] text-muted">{value.length}/4000</span>
            ) : null}
            {running ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={!canSend}
                onClick={onFollowUp}
                title={t("agent.followUpHint")}
              >
                {t("agent.followUp")}
              </Button>
            ) : null}
            {running ? (
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={onStop}
                title={t("agent.stopRun")}
                aria-label={t("agent.stopRun")}
              >
                <Square className="size-3" />
              </Button>
            ) : null}
            {session ? (
              <>
                <select
                  aria-label={t("agent.think")}
                  title={t(demo ? "agent.thinkDemo" : "agent.thinkHint")}
                  className="h-7 max-w-28 rounded-md border border-border bg-surface px-1.5 text-[11px] text-muted disabled:opacity-65"
                  value={session.effort ?? "auto"}
                  disabled={locked || demo}
                  onChange={(event) =>
                    onConfigure({ action: "effort", effort: event.target.value as Effort })
                  }
                >
                  {efforts.map((value) => (
                    <option key={value} value={value}>
                      {t(`agent.think.${value}`)}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={t("agent.model")}
                  title={session.model}
                  className="h-7 min-w-0 max-w-40 rounded-md border border-border bg-surface px-1.5 text-[11px] text-foreground"
                  value={session.model}
                  disabled={locked || models.length < 2}
                  onChange={(event) => onConfigure({ action: "model", model: event.target.value })}
                >
                  {models.map((model) => (
                    <option key={model} value={model}>
                      {model}
                    </option>
                  ))}
                </select>
              </>
            ) : null}
            <Button
              variant="accent"
              size="sm"
              onClick={onSend}
              disabled={!canSend}
              className="gap-1.5"
            >
              {running ? t("agent.steer") : t("agent.send")}
              <ArrowUp className="size-3.5" />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
