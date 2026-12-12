"use client";

import { Badge, Button, Card, CardHeader, CardTitle, cn } from "@epoch/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Copy, Plus, Save, Trash2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import {
  type AgentToolInfo,
  createAgentPreset,
  deleteAgentPreset,
  listAgentPresets,
  listAgentTools,
  updateAgentPreset,
} from "@/lib/agent-presets";
import { useI18n } from "@/lib/i18n";
import { ToolParamEditor } from "./agent-tool-params";

interface Draft {
  tools: string[];
  skills: string[];
  mcpServers: string[];
  systemPrompt: string;
  model: string;
  toolDefaults: Record<string, Record<string, unknown>>;
}

const EMPTY_DRAFT: Draft = {
  tools: [],
  skills: [],
  mcpServers: [],
  systemPrompt: "",
  model: "",
  toolDefaults: {},
};

/**
 * Agent 工具管理（/agent/manage）。
 *
 * 从 Agent 页齿轮进入：顶部选模式 + 模型覆盖，下面管理该模式的
 * 工具 / MCP / SKILL 与系统提示词；「发现」页看未接入的 MCP 建议与工具用量。
 */
export function AgentManageView({ embedded = false }: { embedded?: boolean } = {}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const presetsQuery = useQuery({ queryKey: ["agent-presets"], queryFn: listAgentPresets });
  const catalogQuery = useQuery({ queryKey: ["agent-tools"], queryFn: listAgentTools });
  const presets = presetsQuery.data ?? [];
  const catalog = catalogQuery.data;

  const [selectedId, setSelectedId] = useState("standard");

  // Remember the last edited mode so a reload returns to it.
  useEffect(() => {
    const saved = window.localStorage.getItem("epoch.agent.manage.preset");
    if (saved !== null && saved.length > 0) setSelectedId(saved);
  }, []);
  useEffect(() => {
    window.localStorage.setItem("epoch.agent.manage.preset", selectedId);
  }, [selectedId]);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [view, setView] = useState<"installed" | "discover">("installed");
  const [detailTool, setDetailTool] = useState<AgentToolInfo | null>(null);

  const selected = useMemo(
    () => presets.find((preset) => preset.id === selectedId) ?? presets[0] ?? null,
    [presets, selectedId],
  );

  useEffect(() => {
    if (selected !== null) {
      setDraft({
        tools: selected.tools,
        skills: selected.skills,
        mcpServers: selected.mcpServers,
        systemPrompt: selected.systemPrompt,
        model: selected.model ?? "",
        toolDefaults: selected.toolDefaults ?? {},
      });
    }
  }, [selected?.id]);

  const allToolNames = (catalog?.tools ?? []).map((tool) => tool.name);
  const effectiveTools =
    draft.tools.length === 0
      ? allToolNames
      : draft.tools.filter((name) => allToolNames.includes(name));
  const dirty =
    selected !== null &&
    (draft.systemPrompt !== selected.systemPrompt ||
      draft.model !== (selected.model ?? "") ||
      JSON.stringify(draft.toolDefaults) !== JSON.stringify(selected.toolDefaults ?? {}) ||
      JSON.stringify([...draft.tools].sort()) !== JSON.stringify([...selected.tools].sort()) ||
      JSON.stringify([...draft.skills].sort()) !== JSON.stringify([...selected.skills].sort()) ||
      JSON.stringify([...draft.mcpServers].sort()) !==
        JSON.stringify([...selected.mcpServers].sort()));

  function toggleTool(name: string): void {
    if (draft.tools.length === 0) {
      setDraft((current) => ({ ...current, tools: allToolNames.filter((item) => item !== name) }));
      return;
    }
    setDraft((current) => {
      const next = current.tools.includes(name)
        ? current.tools.filter((item) => item !== name)
        : [...current.tools, name];
      return { ...current, tools: next.length === allToolNames.length ? [] : next };
    });
  }

  function toggleList(key: "skills" | "mcpServers", id: string): void {
    setDraft((current) => {
      const list = current[key];
      return {
        ...current,
        [key]: list.includes(id) ? list.filter((item) => item !== id) : [...list, id],
      };
    });
  }

  const draftModel = (): string | null =>
    draft.model.trim().length === 0 ? null : draft.model.trim();

  async function save(): Promise<void> {
    if (selected === null || selected.builtin || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      await updateAgentPreset(selected.id, { ...draft, model: draftModel() });
      await queryClient.invalidateQueries({ queryKey: ["agent-presets"] });
      setNotice(t("agentManage.saved"));
    } catch {
      setNotice(t("agentManage.saveError"));
    } finally {
      setBusy(false);
    }
  }

  async function copyToCustom(): Promise<void> {
    if (selected === null || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const created = await createAgentPreset({
        name: `${selected.name} ${t("agentManage.copySuffix")}`,
        description: selected.description,
        systemPrompt: draft.systemPrompt,
        model: draftModel(),
        tools: draft.tools,
        skills: draft.skills,
        mcpServers: draft.mcpServers,
        toolDefaults: draft.toolDefaults,
      });
      await queryClient.invalidateQueries({ queryKey: ["agent-presets"] });
      setSelectedId(created.id);
      setNotice(t("agentManage.copied"));
    } catch {
      setNotice(t("agentManage.saveError"));
    } finally {
      setBusy(false);
    }
  }

  async function createMode(): Promise<void> {
    if (newName.trim().length === 0 || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const created = await createAgentPreset({
        name: newName.trim(),
        description: newDescription.trim(),
      });
      await queryClient.invalidateQueries({ queryKey: ["agent-presets"] });
      setSelectedId(created.id);
      setNewOpen(false);
      setNewName("");
      setNewDescription("");
      setNotice(t("agentManage.created"));
    } catch {
      setNotice(t("agentManage.saveError"));
    } finally {
      setBusy(false);
    }
  }

  async function removeMode(): Promise<void> {
    if (selected === null || selected.builtin || busy) return;
    if (!window.confirm(t("agentManage.deleteConfirm", { name: selected.name }))) return;
    setBusy(true);
    try {
      await deleteAgentPreset(selected.id);
      await queryClient.invalidateQueries({ queryKey: ["agent-presets"] });
      setSelectedId("standard");
      setNotice(t("agentManage.deleted"));
    } catch {
      setNotice(t("agentManage.saveError"));
    } finally {
      setBusy(false);
    }
  }

  const zh = locale === "zh";
  const toolTitle = (tool: AgentToolInfo): string =>
    zh ? (tool.labelZh ?? tool.label) : tool.label || tool.name;
  const usageSorted = [...(catalog?.tools ?? [])].sort(
    (left, right) => (right.usage ?? 0) - (left.usage ?? 0),
  );

  return (
    <div
      className={
        embedded ? "flex min-h-0 flex-col gap-2 p-2" : "page-shell flex flex-col gap-2 py-3"
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        {embedded ? null : (
          <Link
            href="/agent"
            className="inline-flex items-center gap-1 text-[10px] text-faint transition-colors hover:text-foreground"
          >
            <ArrowLeft className="size-3" /> {t("agentManage.back")}
          </Link>
        )}
        <h1 className="text-base font-semibold tracking-tight text-foreground">
          {t("agentManage.title")}
        </h1>
        <span className="text-[10px] text-faint">{t("agentManage.hint")}</span>

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <input
            value={draft.model}
            onChange={(event) => setDraft((current) => ({ ...current, model: event.target.value }))}
            disabled={selected?.builtin === true}
            placeholder={t("agentManage.modelPlaceholder")}
            aria-label={t("agentManage.modelLabel")}
            className="h-7 w-36 rounded border border-border/70 bg-surface px-2 font-mono text-[10px] text-foreground disabled:opacity-50"
          />
          <select
            value={selected?.id ?? "standard"}
            onChange={(event) => setSelectedId(event.target.value)}
            aria-label={t("agentManage.mode")}
            className="h-7 rounded border border-border/70 bg-surface px-1.5 text-[11px] text-foreground"
          >
            {presets.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.name}
                {preset.builtin ? ` · ${t("agentManage.builtinTag")}` : ""}
              </option>
            ))}
          </select>
          <Button size="sm" variant="outline" onClick={() => setNewOpen((open) => !open)}>
            <Plus className="size-3" /> {t("agentManage.newMode")}
          </Button>
          {selected?.builtin ? (
            <Button size="sm" variant="outline" onClick={() => void copyToCustom()} disabled={busy}>
              <Copy className="size-3" /> {t("agentManage.copyToCustom")}
            </Button>
          ) : (
            <>
              <Button
                size="sm"
                variant="accent"
                onClick={() => void save()}
                disabled={!dirty || busy}
              >
                <Save className="size-3" /> {busy ? t("agentManage.saving") : t("agentManage.save")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void removeMode()}
                disabled={busy}
                aria-label={t("agentManage.delete")}
                title={t("agentManage.delete")}
              >
                <Trash2 className="size-3" />
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div
          role="tablist"
          aria-label={t("agentManage.title")}
          className="flex items-center gap-0.5 rounded-md border border-border/70 bg-surface/60 p-0.5"
        >
          {(["installed", "discover"] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={view === value}
              onClick={() => setView(value)}
              className={cn(
                "rounded px-2 py-0.5 text-[10px] font-medium transition-colors",
                view === value
                  ? "bg-panel text-foreground shadow-sm"
                  : "text-muted hover:text-foreground",
              )}
            >
              {t(value === "installed" ? "agentManage.tabInstalled" : "agentManage.tabDiscover")}
            </button>
          ))}
        </div>
        {notice === null ? null : <span className="text-[10px] text-accent">{notice}</span>}
        {selected?.builtin ? (
          <span className="text-[10px] text-faint">{t("agentManage.builtinReadonly")}</span>
        ) : null}
      </div>

      {newOpen ? (
        <Card className="p-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              placeholder={t("agentManage.namePlaceholder")}
              className="h-7 w-40 rounded border border-border/70 bg-surface px-2 text-[11px] text-foreground"
            />
            <input
              value={newDescription}
              onChange={(event) => setNewDescription(event.target.value)}
              placeholder={t("agentManage.descriptionPlaceholder")}
              className="h-7 min-w-[220px] flex-1 rounded border border-border/70 bg-surface px-2 text-[11px] text-foreground"
            />
            <Button size="sm" onClick={() => void createMode()} disabled={busy}>
              {t("agentManage.create")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setNewOpen(false)}>
              {t("agentManage.cancel")}
            </Button>
          </div>
        </Card>
      ) : null}

      {catalogQuery.isPending ? (
        <p className="px-1 py-6 text-center text-[10px] text-faint">{t("agentManage.loading")}</p>
      ) : view === "installed" ? (
        <div className="grid gap-2 lg:grid-cols-2">
          <Card className="p-0">
            <CardHeader className="items-center border-b border-border/60 px-2 py-1.5">
              <CardTitle className="text-xs">{t("agentManage.tools")}</CardTitle>
              <span className="text-[9px] text-faint">{t("agentManage.toolsHint")}</span>
            </CardHeader>
            <div className="divide-y divide-border/50">
              {(catalog?.tools ?? []).map((tool) => (
                <SwitchRow
                  key={tool.name}
                  title={toolTitle(tool)}
                  subtitle={`${tool.name} · ${zh ? (tool.descriptionZh ?? tool.description) : tool.description}`}
                  checked={effectiveTools.includes(tool.name)}
                  disabled={selected?.builtin === true}
                  onChange={() => toggleTool(tool.name)}
                  label={tool.name}
                  onOpen={() => setDetailTool(tool)}
                />
              ))}
            </div>
          </Card>

          <div className="flex flex-col gap-2">
            <Card className="p-0">
              <CardHeader className="items-center border-b border-border/60 px-2 py-1.5">
                <CardTitle className="text-xs">{t("agentManage.mcp")}</CardTitle>
                <span className="text-[9px] text-faint">{t("agentManage.mcpHint")}</span>
              </CardHeader>
              <div className="divide-y divide-border/50">
                {(catalog?.mcpServers ?? []).map((server) => (
                  <SwitchRow
                    key={server.id}
                    title={zh ? server.name : (server.nameEn ?? server.name)}
                    subtitle={`${server.id} · ${server.tools.length} ${t("agentManage.toolsCount")} · ${zh ? server.description : (server.descriptionEn ?? server.description)}`}
                    checked={draft.mcpServers.includes(server.id)}
                    disabled={selected?.builtin === true}
                    onChange={() => toggleList("mcpServers", server.id)}
                    label={server.id}
                  />
                ))}
              </div>
            </Card>

            <Card className="p-0">
              <CardHeader className="items-center border-b border-border/60 px-2 py-1.5">
                <CardTitle className="text-xs">{t("agentManage.skills")}</CardTitle>
                <span className="text-[9px] text-faint">{t("agentManage.skillsHint")}</span>
              </CardHeader>
              <div className="divide-y divide-border/50">
                {(catalog?.skills ?? []).map((skill) => (
                  <SwitchRow
                    key={skill.id}
                    title={zh ? skill.name : (skill.nameEn ?? skill.name)}
                    subtitle={`${skill.id} · ${zh ? skill.description : (skill.descriptionEn ?? skill.description)}`}
                    checked={draft.skills.includes(skill.id)}
                    disabled={selected?.builtin === true}
                    onChange={() => toggleList("skills", skill.id)}
                    label={skill.id}
                  />
                ))}
              </div>
            </Card>

            <Card className="p-0">
              <CardHeader className="items-center border-b border-border/60 px-2 py-1.5">
                <CardTitle className="text-xs">{t("agentManage.prompt")}</CardTitle>
                <Badge variant="outline" className="text-[9px]">
                  {selected?.name ?? ""}
                </Badge>
              </CardHeader>
              <textarea
                value={draft.systemPrompt}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, systemPrompt: event.target.value }))
                }
                disabled={selected?.builtin === true}
                rows={3}
                placeholder={t("agentManage.promptPlaceholder")}
                className="w-full resize-none bg-transparent px-2 py-1.5 font-mono text-[10px] leading-relaxed text-foreground outline-none disabled:opacity-60"
              />
            </Card>
          </div>
        </div>
      ) : (
        <div className="grid gap-2 lg:grid-cols-2">
          <Card className="p-0">
            <CardHeader className="items-center border-b border-border/60 px-2 py-1.5">
              <CardTitle className="text-xs">{t("agentManage.discoverTitle")}</CardTitle>
              <span className="text-[9px] text-faint">{t("agentManage.discoverHint")}</span>
            </CardHeader>
            <div className="divide-y divide-border/50">
              {(catalog?.discover ?? []).map((server) => (
                <div key={server.id} className="flex items-center gap-2 px-2 py-1.5">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[11px] text-foreground">
                      {zh ? server.name : server.nameEn}
                    </div>
                    <div className="truncate text-[9px] text-faint" title={server.description}>
                      {server.id} · {zh ? server.description : server.descriptionEn}
                    </div>
                  </div>
                  <Badge variant="outline" className="shrink-0 text-[8px] text-faint">
                    {t("agentManage.notConnected")}
                  </Badge>
                </div>
              ))}
            </div>
          </Card>

          <Card className="p-0">
            <CardHeader className="items-center border-b border-border/60 px-2 py-1.5">
              <CardTitle className="text-xs">{t("agentManage.usageTitle")}</CardTitle>
              <span className="text-[9px] text-faint">{t("agentManage.usageHint")}</span>
            </CardHeader>
            <div className="divide-y divide-border/50">
              {usageSorted.map((tool) => (
                <SwitchRow
                  key={tool.name}
                  title={toolTitle(tool)}
                  subtitle={`${tool.name} · ${t("agentManage.usageCount", { count: tool.usage ?? 0 })}`}
                  checked={effectiveTools.includes(tool.name)}
                  disabled={selected?.builtin === true}
                  onChange={() => toggleTool(tool.name)}
                  label={tool.name}
                  onOpen={() => setDetailTool(tool)}
                />
              ))}
            </div>
          </Card>
        </div>
      )}

      {detailTool === null ? null : (
        <div className="fixed inset-0 z-50 flex">
          <button
            type="button"
            aria-label={t("agentManage.close")}
            className="flex-1 bg-black/40"
            onClick={() => setDetailTool(null)}
          />
          <aside className="flex h-full w-full max-w-[420px] flex-col border-l border-border/70 bg-background">
            <header className="flex items-center justify-between border-b border-border/70 px-3 py-2">
              <span className="text-xs font-medium text-foreground">{toolTitle(detailTool)}</span>
              <Button size="sm" variant="ghost" onClick={() => setDetailTool(null)}>
                {t("agentManage.close")}
              </Button>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto p-3 text-[11px]">
              <p className="font-mono text-[10px] text-faint">{detailTool.name}</p>
              <p className="mt-1 text-muted">
                {zh ? (detailTool.descriptionZh ?? detailTool.description) : detailTool.description}
              </p>
              <p className="mt-2 text-[10px] text-faint">
                {t("agentManage.detailUsage", { count: detailTool.usage ?? 0 })}
              </p>
              <ToolParamEditor
                tool={detailTool}
                values={draft.toolDefaults[detailTool.name] ?? {}}
                disabled={selected?.builtin === true}
                onChange={(key, value) =>
                  setDraft((state) => {
                    const next = { ...state.toolDefaults };
                    const toolValues = { ...(next[detailTool.name] ?? {}) };
                    if (value === undefined) delete toolValues[key];
                    else toolValues[key] = value;
                    if (Object.keys(toolValues).length === 0) delete next[detailTool.name];
                    else next[detailTool.name] = toolValues;
                    return { ...state, toolDefaults: next };
                  })
                }
              />
              <h3 className="mt-3 text-[10px] text-faint">{t("agentManage.detailParams")}</h3>
              <pre className="mt-1 max-h-[60vh] overflow-auto rounded border border-border/60 bg-surface/60 p-2 font-mono text-[9px] leading-relaxed text-foreground/90">
                {JSON.stringify(detailTool.parameters ?? {}, null, 2)}
              </pre>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}

function SwitchRow({
  title,
  subtitle,
  checked,
  disabled,
  onChange,
  label,
  onOpen,
}: {
  title: string;
  subtitle: string;
  checked: boolean;
  disabled: boolean;
  onChange: () => void;
  label: string;
  onOpen?: () => void;
}) {
  return (
    <div className="flex items-center gap-2 px-2 py-1.5">
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left" title={title}>
        <div className="truncate text-[11px] text-foreground hover:text-accent">{title}</div>
        <div className="truncate text-[9px] text-faint" title={subtitle}>
          {subtitle}
        </div>
      </button>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={onChange}
        className={cn(
          "relative h-4 w-7 shrink-0 rounded-full border transition-colors",
          checked ? "border-accent bg-accent/70" : "border-border bg-panel",
          disabled && "cursor-not-allowed opacity-50",
        )}
      >
        <span
          className={cn(
            "absolute top-0.5 size-2.5 rounded-full bg-background transition-all",
            checked ? "left-3.5" : "left-0.5",
          )}
        />
      </button>
    </div>
  );
}
