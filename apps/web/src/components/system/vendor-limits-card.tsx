"use client";

import { Button, Card, CardHeader, CardTitle } from "@epoch/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { API_URL, apiError } from "@/lib/api";
import { useI18n } from "@/lib/i18n";

interface VendorLimitRow {
  vendor: string;
  prefix: string;
  hosts: string[];
  defaultDailyBudget: number;
  defaultMinIntervalMs: number;
  dailyBudget: number | null;
  minIntervalMs: number | null;
}

async function fetchVendorLimits(): Promise<VendorLimitRow[]> {
  const response = await fetch(`${API_URL}/api/v1/datasource/vendor-limits`, {
    cache: "no-store",
    credentials: "include",
  });
  if (!response.ok) throw await apiError(response);
  return ((await response.json()) as { vendors: VendorLimitRow[] }).vendors;
}

async function saveVendorLimits(
  values: Record<string, { dailyBudget: number | null; minIntervalMs: number | null }>,
): Promise<{ restartRequired: boolean }> {
  const response = await fetch(`${API_URL}/api/v1/datasource/vendor-limits`, {
    method: "PUT",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ vendors: values }),
  });
  if (!response.ok) throw await apiError(response);
  return (await response.json()) as { restartRequired: boolean };
}

/** 数据源页的「调用规则」：每个厂商单独配置日预算与最小请求间隔。 */
export function VendorLimitsCard() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["vendor-limits"], queryFn: fetchVendorLimits });
  const [draft, setDraft] = useState<
    Record<string, { dailyBudget: string; minIntervalMs: string }>
  >({});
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
      const values: Record<string, { dailyBudget: number | null; minIntervalMs: number | null }> =
        {};
      for (const [vendor, entry] of Object.entries(draft)) {
        const budget = entry.dailyBudget.trim();
        const interval = entry.minIntervalMs.trim();
        values[vendor] = {
          dailyBudget: budget.length === 0 ? null : Number(budget),
          minIntervalMs: interval.length === 0 ? null : Number(interval),
        };
      }
      const result = await saveVendorLimits(values);
      await queryClient.invalidateQueries({ queryKey: ["vendor-limits"] });
      setDraft({});
      setNotice(t(result.restartRequired ? "sources.limitRestart" : "sources.limitSaved"));
    } catch {
      setNotice(t("sources.limitError"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader className="items-center">
        <CardTitle>{t("sources.limitsTitle")}</CardTitle>
        <div className="flex items-center gap-2 text-[10px] text-faint">
          <span>{notice ?? t("sources.limitsHint")}</span>
          <Button
            size="sm"
            variant="outline"
            disabled={!dirty || saving}
            onClick={() => void save()}
          >
            {saving ? t("sources.saving") : t("sources.limitSave")}
          </Button>
        </div>
      </CardHeader>
      <div className="divide-y divide-border/60">
        {(query.data ?? []).map((row) => {
          const entry = draft[row.vendor] ?? {
            dailyBudget: row.dailyBudget === null ? "" : String(row.dailyBudget),
            minIntervalMs: row.minIntervalMs === null ? "" : String(row.minIntervalMs),
          };
          return (
            <div
              key={row.vendor}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 text-[10px]"
            >
              <span className="w-28 shrink-0 font-medium text-foreground">{row.vendor}</span>
              <label className="flex items-center gap-1 text-faint">
                {t("sources.limitBudget")}
                <input
                  value={entry.dailyBudget}
                  inputMode="numeric"
                  placeholder={String(row.defaultDailyBudget)}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      [row.vendor]: { ...entry, dailyBudget: event.target.value },
                    }))
                  }
                  className="w-20 rounded border border-border/70 bg-surface px-1.5 py-0.5 text-[10px] text-foreground placeholder:text-faint"
                />
              </label>
              <label className="flex items-center gap-1 text-faint">
                {t("sources.limitInterval")}
                <input
                  value={entry.minIntervalMs}
                  inputMode="numeric"
                  placeholder={String(row.defaultMinIntervalMs)}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      [row.vendor]: { ...entry, minIntervalMs: event.target.value },
                    }))
                  }
                  className="w-24 rounded border border-border/70 bg-surface px-1.5 py-0.5 text-[10px] text-foreground placeholder:text-faint"
                />
              </label>
              <span className="num text-[9px] text-faint">{row.hosts.join(" · ")}</span>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
