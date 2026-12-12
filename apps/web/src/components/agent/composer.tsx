"use client";

import { Button, cn } from "@epoch/ui";
import { ArrowUp, Square } from "lucide-react";
import { useRef } from "react";
import { useI18n } from "@/lib/i18n";

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  running: boolean;
  disabled: boolean;
  notice?: string | null;
}

export function Composer({
  value,
  onChange,
  onSend,
  onStop,
  running,
  disabled,
  notice,
}: ComposerProps) {
  const { t } = useI18n();
  const textareaRef = useRef<HTMLTextAreaElement>(null);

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
          ref={textareaRef}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (value.trim() && !disabled) onSend();
            }
          }}
          rows={1}
          maxLength={4_000}
          disabled={disabled}
          placeholder={running ? t("agent.steerPlaceholder") : t("agent.inputPlaceholder")}
          className="max-h-32 min-h-[38px] w-full resize-none bg-transparent px-2.5 py-2 text-[13px] leading-relaxed text-foreground outline-none placeholder:text-faint disabled:cursor-not-allowed"
        />
        <div className="flex items-center justify-between gap-3 px-2 pb-1.5">
          <span />
          <div className="flex items-center gap-1.5">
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
            <Button
              variant="accent"
              size="sm"
              onClick={onSend}
              disabled={disabled || !value.trim()}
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
