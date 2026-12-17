"use client";
import { collaborationName } from "@epoch/agent/capabilities";
import { ChevronRight, GripHorizontal, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentCatalog, AgentPreset } from "@/lib/agent-presets";
import { useI18n } from "@/lib/i18n";
import { Markdown } from "../markdown";
import { schemaProperties, ToolParamEditor } from "./agent-tool-params";
import { RosterEditor, rosterValue } from "./collaboration";
export type Entry = { kind: "skill" | "tool" | "mcp"; id: string };
type Point = { x: number; y: number };
export function Inspector({
  leader,
  presets,
  entry,
  index,
  catalog,
  defaults,
  enabled,
  locked,
  toggle,
  open,
  close,
  change,
}: {
  entry: Entry;
  leader: string;
  presets: AgentPreset[];
  index: number;
  catalog: AgentCatalog;
  defaults: Record<string, Record<string, unknown>>;
  enabled: boolean;
  locked: boolean;
  toggle: () => void;
  open: (item: Entry) => void;
  close: () => void;
  change: (name: string, key: string, value: unknown) => void;
}) {
  const { locale, t } = useI18n();
  const zh = locale === "zh";
  const { id, kind } = entry;
  const [pos, setPos] = useState(() => ({
    x: Math.max(8, Math.min(innerWidth - 430, innerWidth / 2 - 220 + index * 36)),
    y: Math.max(8, Math.min(innerHeight - 260, 108 + index * 30)),
  }));
  const drag = useRef<Point | null>(null);
  const [edit, setEdit] = useState(false);
  useEffect(() => {
    function fit() {
      setPos((p) => ({
        x: Math.max(8, Math.min(p.x, innerWidth - 430)),
        y: Math.max(8, Math.min(p.y, innerHeight - 200)),
      }));
    }
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  const tool = kind === "tool" ? catalog.tools.find((x) => x.name === id) : undefined;
  const skill = kind === "skill" ? catalog.skills.find((x) => x.id === id) : undefined;
  const server = kind === "mcp" ? catalog.mcpServers.find((x) => x.id === id) : undefined;
  const info = skill ?? server;
  const title = tool
    ? zh
      ? (tool.labelZh ?? tool.label)
      : tool.label
    : zh
      ? info?.name
      : (info?.nameEn ?? info?.name);
  const content = String(defaults.$skills?.[id] ?? skill?.prompt ?? "");
  return createPortal(
    <section
      role="dialog"
      aria-label={title ?? id}
      onPointerDownCapture={() => open(entry)}
      onFocusCapture={() => open(entry)}
      className="fixed flex w-[420px] max-w-[calc(100vw-16px)] resize flex-col overflow-hidden rounded-lg border border-border-strong bg-background text-xs text-foreground shadow-xl"
      style={{
        left: pos.x,
        top: pos.y,
        zIndex: 80 + index,
        maxHeight: `calc(100dvh - ${pos.y + 8}px)`,
        maxWidth: `calc(100vw - ${pos.x + 8}px)`,
        minHeight: 120,
      }}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border bg-panel px-3">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-move touch-none select-none items-center gap-2 py-3 text-left font-medium"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { x: e.clientX - pos.x, y: e.clientY - pos.y };
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
          onPointerMove={(e) => {
            if (drag.current)
              setPos({
                x: Math.max(8, Math.min(innerWidth - 270, e.clientX - drag.current.x)),
                y: Math.max(8, Math.min(innerHeight - 170, e.clientY - drag.current.y)),
              });
          }}
        >
          <GripHorizontal className="size-4 text-muted" />
          <span className="truncate">{title}</span>
        </button>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={enabled} disabled={locked} onChange={toggle} />
          {t("agentManage.enable")}
        </label>
        <button type="button" title={t("agentManage.close")} onClick={close}>
          <X className="size-4" />
        </button>
      </div>
      <div className="min-h-0 space-y-3 overflow-auto p-3">
        <code className="text-muted">
          {kind.toUpperCase()} · {id}
        </code>
        <p>
          {tool
            ? zh
              ? (tool.descriptionZh ?? tool.description)
              : tool.description
            : zh
              ? info?.description
              : (info?.descriptionEn ?? info?.description)}
        </p>
        {tool && (
          <>
            <p className="text-muted">{t("agentManage.detailUsage", { count: tool.usage ?? 0 })}</p>
            {!Object.keys(schemaProperties(tool.parameters)).length && (
              <p>{t("agentManage.noInputs")}</p>
            )}
            {id === collaborationName ? (
              <RosterEditor
                presets={presets}
                leader={leader}
                value={rosterValue(defaults[id])}
                change={(next) => {
                  change(id, "members", next.members);
                  change(id, "peerReview", next.peerReview);
                }}
              />
            ) : (
              <ToolParamEditor
                tool={tool}
                values={defaults[id] ?? {}}
                disabled={false}
                onChange={(key, value) => change(id, key, value)}
              />
            )}
            <details>
              <summary className="cursor-pointer text-muted">
                {t("agentManage.detailParams")}
              </summary>
              <pre className="overflow-auto text-[11px]">
                {JSON.stringify(tool.parameters, null, 2)}
              </pre>
            </details>
          </>
        )}
        {skill && (
          <>
            <div className="flex gap-3 border-b border-border pb-2">
              <button type="button" aria-pressed={!edit} onClick={() => setEdit(false)}>
                {t("agentManage.preview")}
              </button>
              <button type="button" aria-pressed={edit} onClick={() => setEdit(true)}>
                Markdown
              </button>
              <button
                className="ml-auto"
                type="button"
                title={t("agentManage.reset")}
                onClick={() => change("$skills", id, undefined)}
              >
                <RotateCcw className="size-3.5" />
              </button>
            </div>
            {edit ? (
              <textarea
                className="min-h-48 w-full rounded border border-border bg-surface p-2 font-mono"
                maxLength={8000}
                aria-label="Markdown"
                value={content}
                onChange={(e) => change("$skills", id, e.target.value)}
              />
            ) : content.trim() ? (
              <Markdown>{content}</Markdown>
            ) : (
              <p role="status">{t("agentManage.emptySkill")}</p>
            )}
          </>
        )}
        {server?.tools.map((name) => (
          <button
            key={name}
            type="button"
            className="flex w-full items-center justify-between border-t border-border pt-2 text-left hover:text-accent"
            onClick={() => open({ kind: "tool", id: name })}
          >
            {name}
            <ChevronRight className="size-4" />
          </button>
        ))}
      </div>
    </section>,
    document.body,
  );
}
