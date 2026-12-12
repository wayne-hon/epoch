"use client";

import { Badge, Button, Card, CardHeader, CardTitle } from "@epoch/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";
import {
  fetchModelCatalogApi,
  getSystemConfig,
  type SystemConfigFieldView,
  saveSystemConfig,
} from "@/lib/system-config";

/**
 * 系统配置页（环境变量型配置）：只渲染服务端白名单返回的字段。
 * secret 读取永远是掩码；输入框留空表示不改，点「清除」则发空值删除。
 */
export function ConfigView() {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["system-config"], queryFn: getSystemConfig });
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setDraft({});
  }, [query.data]);

  const dirty = Object.keys(draft).length > 0;

  async function save() {
    if (!dirty || saving) return;
    setSaving(true);
    setNotice(null);
    try {
      const result = await saveSystemConfig(draft);
      queryClient.setQueryData(["system-config"], result.config);
      setDraft({});
      setNotice(t(result.restartRequired ? "system.config.restartNote" : "system.config.saved"));
    } catch {
      setNotice(t("system.config.saveError"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="page-shell py-6 lg:py-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="eyebrow">{t("system.config.eyebrow")}</div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
            {t("system.config.title")}
          </h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted">
            {t("system.config.subtitle")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!dirty || saving}
            onClick={() => void save()}
          >
            {saving ? t("system.config.saving") : t("system.config.save")}
          </Button>
        </div>
      </div>
      {notice === null ? null : (
        <div className="mt-3 rounded-lg border border-accent/30 bg-accent/10 px-3 py-2 text-xs text-accent">
          {notice}
        </div>
      )}
      {query.isError ? (
        <div className="mt-4 rounded-lg border border-down/30 bg-down/10 px-3 py-2 text-xs text-down">
          {t("system.config.loadError")}
        </div>
      ) : null}
      {query.isPending ? <div className="mt-4 h-40 animate-pulse rounded-lg bg-panel/30" /> : null}
      <div className="mt-5 grid gap-4">
        {(query.data?.groups ?? []).map((group) => (
          <Card key={group.id}>
            <CardHeader>
              <CardTitle>
                {t(
                  group.id === "datasource"
                    ? "system.config.group.datasource"
                    : "system.config.group.agent",
                )}
              </CardTitle>
              <Badge variant="outline">{t("system.config.restartBadge")}</Badge>
            </CardHeader>
            {group.id === "agent" ? (
              <ModelCatalogPanel draft={draft} setDraft={setDraft} fields={group.fields} />
            ) : null}
            <div className="divide-y divide-border/60">
              {group.fields.map((field) => (
                <FieldRow
                  key={field.key}
                  field={field}
                  label={locale === "zh" ? field.zh : field.en}
                  note={locale === "zh" ? field.noteZh : field.noteEn}
                  draft={draft[field.key]}
                  onChange={(value) => setDraft((current) => ({ ...current, [field.key]: value }))}
                />
              ))}
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}

function FieldRow({
  field,
  label,
  note,
  draft,
  onChange,
}: {
  field: SystemConfigFieldView;
  label: string;
  note?: string;
  draft: string | undefined;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const value = draft ?? field.value ?? "";
  const isSecret = field.kind === "secret";
  const inputId = `config-${field.key}`;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-xs">
      <label htmlFor={inputId} className="w-40 shrink-0 text-foreground">
        {label}
        <span className="ml-1 font-mono text-[10px] text-faint">{field.key}</span>
      </label>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {field.kind === "select" ? (
          <select
            value={value}
            onChange={(event) => onChange(event.target.value)}
            className="w-full max-w-[240px] rounded-md border border-border/70 bg-surface px-2 py-1 text-xs text-foreground"
          >
            {field.options?.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
            {value !== "" && field.options?.includes(value) !== true ? (
              <option value={value}>{value}</option>
            ) : null}
          </select>
        ) : (
          <input
            id={inputId}
            type={isSecret ? "password" : "text"}
            inputMode={field.kind === "number" ? "decimal" : undefined}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            placeholder={
              isSecret
                ? field.set
                  ? `${t("system.config.secretSet")} · ${field.hint ?? ""}`
                  : t("system.config.secretUnset")
                : ""
            }
            className="w-full max-w-[360px] rounded-md border border-border/70 bg-surface px-2 py-1 text-xs text-foreground placeholder:text-faint"
          />
        )}
        {isSecret ? (
          <Button
            size="sm"
            variant="ghost"
            className="text-faint"
            onClick={() => onChange("")}
            disabled={!field.set && draft === undefined}
          >
            {t("system.config.clear")}
          </Button>
        ) : null}
      </span>
      {note === undefined ? null : (
        <span className="w-full pl-40 text-[10px] text-faint">{note}</span>
      )}
    </div>
  );
}

function ModelCatalogPanel({
  draft,
  setDraft,
  fields,
}: {
  draft: Record<string, string>;
  setDraft: (updater: (current: Record<string, string>) => Record<string, string>) => void;
  fields: readonly SystemConfigFieldView[];
}) {
  const { t } = useI18n();
  const [models, setModels] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fieldByKey = new Map(fields.map((field) => [field.key, field]));
  const currentModel = draft.AGENT_MODEL ?? fieldByKey.get("AGENT_MODEL")?.value ?? "";

  async function load() {
    setBusy(true);
    setError(null);
    try {
      const baseUrl = draft.AGENT_BASE_URL ?? fieldByKey.get("AGENT_BASE_URL")?.value ?? "";
      const apiKey = draft.AGENT_API_KEY ?? "";
      const protocol = draft.AGENT_PROTOCOL ?? fieldByKey.get("AGENT_PROTOCOL")?.value ?? "openai";
      const list = await fetchModelCatalogApi({
        ...(baseUrl.length === 0 ? {} : { baseUrl }),
        ...(apiKey.length === 0 ? {} : { apiKey }),
        protocol,
      });
      setModels(list);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("system.config.modelsError"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="border-b border-border/60 px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">{t("system.config.models")}</span>
        <Button size="sm" variant="outline" onClick={() => void load()} disabled={busy}>
          {busy ? t("system.config.modelsFetching") : t("system.config.modelsFetch")}
        </Button>
      </div>
      {error === null ? null : <p className="mt-1 text-[10px] text-down">{error}</p>}
      {models === null ? null : models.length === 0 ? (
        <p className="mt-1 text-[10px] text-faint">{t("system.config.modelsEmpty")}</p>
      ) : (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {models.map((model) => (
            <Button
              key={model}
              size="sm"
              variant={model === currentModel ? "accent" : "ghost"}
              onClick={() => setDraft((current) => ({ ...current, AGENT_MODEL: model }))}
            >
              {model}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
