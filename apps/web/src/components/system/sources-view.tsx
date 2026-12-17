"use client";

import { Badge, Card, CardHeader, CardTitle, cn } from "@epoch/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, RefreshCw, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { apiError, client } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { EventBoard } from "../agent/event-board";
import { FeedCalendar } from "../agent/feed-calendar";
import { CoverageCard } from "./coverage-card";
import { CoverageGroupsCard } from "./coverage-groups-card";
import { VendorLimitsCard } from "./vendor-limits-card";

/**
 * 数据源控制台（`/system/sources`）。
 *
 * 两个互补视角，围绕同一个读模型：
 *
 * 1. **按数据源 → 接口**：以厂商为主体，列出它提供的每条能力与端点。
 *    这回答的是「这个付费源到底给我们提供了什么」，也是商务/排障最常问的问题；
 * 2. **按接口 → 数据源**：以能力为主体，展示解析后的执行链路（主源、备选、
 *    主机治理、缓存）。这回答的是「这条能力现在会请求谁」。
 *
 * 页面只渲染 API 返回的既有顺序，不在前端推导链路；排序按钮写回后端。
 */
interface ChainRow {
  priority: number;
  endpointId: string;
  vendor: string | null;
  vendorName: string | null;
  tier: string | null;
  title: string | null;
  runnable: boolean;
  spare: boolean;
  minIntervalMs: number | null;
  maxConcurrent: number | null;
  dailyBudget: number | null;
  cacheTtlSec: number | null;
}

interface Capability {
  id: string;
  available: boolean;
  primary: string | null;
  endpoints: ChainRow[];
  excluded: Array<{ id: string; reason: string }>;
}

interface Vendor {
  id: string;
  name: string;
  costTier: string;
  status: string;
  needsEnv: string[];
  endpointCount: number;
  capabilityCount: number;
  capabilities: Array<{ id: string; endpointIds: string[] }>;
}

interface EnvFlag {
  key: string;
  value: string | null;
  configured: boolean;
  secret: boolean;
  note: string;
}

interface Overview {
  vendors: Vendor[];
  vendorPriority: string[];
  capabilities: Capability[];
  env: EnvFlag[];
  totals: { vendors: number; capabilities: number; endpoints: number; paidVendors: number };
  generatedAt: string;
}

const overviewQuery = {
  queryKey: ["datasource", "overview"],
  queryFn: async () => {
    const response = await client.api.v1.datasource.overview.$get();
    if (!response.ok) throw await apiError(response);
    return (await response.json()) as unknown as Overview;
  },
  refetchInterval: 30_000,
} as const;

const COST_BADGE_VARIANT = (costTier: string): "accent" | "neutral" =>
  costTier === "paid" ? "accent" : "neutral";

function formatPolicy(row: ChainRow): string {
  const parts: string[] = [];
  if (row.minIntervalMs !== null) parts.push(`${row.minIntervalMs}ms`);
  if (row.maxConcurrent !== null) parts.push(`×${row.maxConcurrent}`);
  if (row.dailyBudget !== null) parts.push(`/${row.dailyBudget}`);
  return parts.length === 0 ? "—" : parts.join(" · ");
}

/** First dotted segment (`equity.daily.cn` → `equity`), used for grouping. */
function capabilityGroup(id: string): string {
  return id.split(".")[0] ?? id;
}

const VENDOR_PREVIEW = 6;

export function SourcesView() {
  const { t, locale } = useI18n();
  const [detail, show] = useState<"calendar" | "events" | null>(null);
  const overview = useQuery({ ...overviewQuery, enabled: !detail });
  const [view, setView] = useState<"vendor" | "capability">("vendor");
  const [search, setSearch] = useState("");
  const [expandedVendors, setExpandedVendors] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);

  const priority = useMutation({
    mutationFn: async (vendorIds: string[]) => {
      const response = await client.api.v1.datasource["vendor-priority"].$put({
        json: { vendorIds },
      });
      if (!response.ok) throw await apiError(response);
      return response.json();
    },
    onMutate: () => setSaving(true),
    onSettled: () => setSaving(false),
    onSuccess: () => void overview.refetch(),
  });

  const data = overview.data;
  const term = search.trim().toLowerCase();
  const matches = (value: string | null | undefined): boolean =>
    term.length === 0 || value?.toLowerCase().includes(term) === true;

  const priorityIds = data?.vendorPriority ?? [];
  const titles = useMemo(
    () =>
      new Map(
        data?.capabilities.flatMap((c) => c.endpoints.map((e) => [e.endpointId, e.title] as const)),
      ),
    [data],
  );
  const orderedVendors = useMemo(() => {
    if (data === undefined) return [];
    return [
      ...priorityIds
        .map((id) => data.vendors.find((vendor) => vendor.id === id))
        .filter((vendor): vendor is Vendor => vendor !== undefined),
      ...data.vendors.filter((vendor) => !priorityIds.includes(vendor.id)),
    ];
  }, [data, priorityIds.join(",")]);

  const visibleVendors = useMemo(() => {
    return orderedVendors.flatMap((vendor) => {
      if (!term || matches(vendor.id) || matches(vendor.name)) return [vendor];
      const capabilities = vendor.capabilities.filter(
        (c) => matches(c.id) || c.endpointIds.some((id) => matches(id) || matches(titles.get(id))),
      );
      return capabilities.length ? [{ ...vendor, capabilities }] : [];
    });
  }, [orderedVendors, term, titles]);

  const visibleCapabilities = useMemo(() => {
    return (data?.capabilities ?? [])
      .filter((capability) => {
        if (term.length === 0) return true;
        return (
          matches(capability.id) ||
          matches(capability.primary) ||
          capability.endpoints.some(
            (row) =>
              matches(row.endpointId) ||
              matches(row.title) ||
              matches(row.vendor) ||
              matches(row.vendorName),
          )
        );
      })
      .slice()
      .sort((left, right) => left.id.localeCompare(right.id));
  }, [data, term]);

  const capabilityGroups = useMemo(() => {
    const groups = new Map<string, Capability[]>();
    for (const capability of visibleCapabilities) {
      const key = capabilityGroup(capability.id);
      groups.set(key, [...(groups.get(key) ?? []), capability]);
    }
    return [...groups.entries()];
  }, [visibleCapabilities]);

  const move = (index: number, delta: number) => {
    const next = orderedVendors.map((vendor) => vendor.id);
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    const [moved] = next.splice(index, 1);
    if (moved === undefined) return;
    next.splice(target, 0, moved);
    priority.mutate(next);
  };

  const toggleVendor = (id: string) => {
    setExpandedVendors((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (detail)
    return (
      <div className="mx-auto w-full max-w-6xl space-y-4 px-4 py-5 sm:px-8">
        <button
          type="button"
          aria-label={t("agent.feeds.back")}
          className="text-xs text-accent"
          onClick={() => show(null)}
        >
          ← {t("agent.feeds.back")}
        </button>
        {detail === "calendar" ? <FeedCalendar /> : <EventBoard view="events" />}
      </div>
    );
  if (overview.isError) {
    return (
      <Card className="p-4 text-[11px] text-down">
        {t("sources.error")}
        <button type="button" className="ml-2 underline" onClick={() => void overview.refetch()}>
          {t("sources.refresh")}
        </button>
      </Card>
    );
  }

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <header className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-[15px] font-semibold text-foreground">{t("sources.title")}</h1>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" className="text-xs text-accent" onClick={() => show("calendar")}>
            {t("agent.feeds.calendar")}
          </button>
          <button type="button" className="text-xs text-accent" onClick={() => show("events")}>
            {t("agent.feeds.trace")}
          </button>
          {data === undefined ? null : (
            <span className="num text-[10px] text-faint">
              {t("sources.generatedAt", {
                time: new Date(data.generatedAt).toLocaleTimeString(
                  locale === "zh" ? "zh-CN" : "en-US",
                ),
              })}
            </span>
          )}
          <button
            type="button"
            onClick={() => void overview.refetch()}
            className="inline-flex items-center gap-1 rounded border border-border/70 px-2 py-1 text-[10px] text-muted transition-colors hover:border-border-strong hover:text-foreground"
          >
            <RefreshCw
              className={cn("size-3", overview.isFetching && "animate-spin")}
              aria-hidden
            />
            {t("sources.refresh")}
          </button>
        </div>
      </header>

      {data === undefined ? null : (
        <p className="text-[10px] text-faint">
          {t("sources.totals", {
            vendors: data.totals.vendors,
            capabilities: data.totals.capabilities,
            endpoints: data.totals.endpoints,
            paid: data.totals.paidVendors,
          })}
        </p>
      )}

      <CoverageCard />
      <CoverageGroupsCard />
      <VendorLimitsCard />

      <Card>
        <CardHeader className="items-center">
          <CardTitle>{t("sources.vendorPriority")}</CardTitle>
          <span className="text-[10px] text-faint">
            {saving ? t("sources.saving") : t("sources.priorityHint")}
          </span>
        </CardHeader>
        <div className="flex flex-wrap gap-2 p-2">
          {orderedVendors.map((vendor, index) => {
            const active = index < priorityIds.length;
            return (
              <div
                key={vendor.id}
                className={cn(
                  "flex items-center gap-1.5 rounded border px-2 py-1",
                  active ? "border-border bg-panel/70" : "border-border/60 bg-transparent",
                )}
              >
                <span className="num text-[10px] text-faint">{index + 1}</span>
                <span className="text-[11px] font-medium text-foreground">{vendor.name}</span>
                <Badge variant={COST_BADGE_VARIANT(vendor.costTier)}>
                  {vendor.costTier === "paid" ? t("sources.paid") : t("sources.free")}
                </Badge>
                <span className="num text-[9px] text-faint">{vendor.id}</span>
                <button
                  type="button"
                  aria-label={`${t("sources.moveUp")}: ${vendor.name}`}
                  disabled={index === 0 || priority.isPending}
                  onClick={() => move(index, -1)}
                  className="rounded border border-border/60 p-0.5 text-faint hover:text-foreground disabled:opacity-40"
                >
                  <ArrowUp className="size-3" aria-hidden />
                </button>
                <button
                  type="button"
                  aria-label={`${t("sources.moveDown")}: ${vendor.name}`}
                  disabled={index === orderedVendors.length - 1 || priority.isPending}
                  onClick={() => move(index, 1)}
                  className="rounded border border-border/60 p-0.5 text-faint hover:text-foreground disabled:opacity-40"
                >
                  <ArrowDown className="size-3" aria-hidden />
                </button>
              </div>
            );
          })}
        </div>
      </Card>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex overflow-hidden rounded border border-border/70" role="tablist">
          {(
            [
              ["vendor", t("sources.view.vendor")],
              ["capability", t("sources.view.capability")],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={view === value}
              onClick={() => setView(value)}
              className={cn(
                "px-2.5 py-1 text-[11px] transition-colors",
                view === value ? "bg-panel/80 text-foreground" : "text-faint hover:text-muted",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="relative ml-auto flex items-center">
          <Search className="pointer-events-none absolute left-2 size-3 text-faint" aria-hidden />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t("sources.searchPlaceholder")}
            className="w-64 rounded border border-border/70 bg-transparent py-1 pl-7 pr-2 text-[11px] text-foreground placeholder:text-faint focus:border-border-strong focus:outline-none"
          />
        </label>
      </div>

      {view === "vendor" ? (
        <div className="grid gap-2 xl:grid-cols-2">
          {visibleVendors.map((vendor) => {
            const rankIndex = priorityIds.indexOf(vendor.id);
            const expanded = expandedVendors.has(vendor.id);
            const shown = expanded
              ? vendor.capabilities
              : vendor.capabilities.slice(0, VENDOR_PREVIEW);
            return (
              <Card key={vendor.id} className="flex min-w-0 flex-col">
                <CardHeader className="items-start gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {rankIndex >= 0 ? (
                      <span className="num text-[10px] text-faint">#{rankIndex + 1}</span>
                    ) : null}
                    <CardTitle className="text-[13px]">{vendor.name}</CardTitle>
                    <span className="num text-[10px] text-faint">{vendor.id}</span>
                    <Badge variant={COST_BADGE_VARIANT(vendor.costTier)}>
                      {vendor.costTier === "paid" ? t("sources.paid") : t("sources.free")}
                    </Badge>
                    <Badge variant={vendor.needsEnv.length > 0 ? "down" : "neutral"}>
                      {vendor.needsEnv.length > 0 ? t("sources.needsEnv") : vendor.status}
                    </Badge>
                  </div>
                  <span className="num shrink-0 text-[10px] text-muted">
                    {t("sources.counts", {
                      endpoints: vendor.endpointCount,
                      capabilities: vendor.capabilityCount,
                    })}
                  </span>
                </CardHeader>
                <div className="flex max-h-96 flex-col divide-y divide-border/40 overflow-y-auto">
                  {shown.map((capability) => (
                    <div
                      key={capability.id}
                      className="flex flex-wrap items-baseline gap-x-2 gap-y-1 px-3 py-1.5"
                    >
                      <span className="text-[11px] text-muted" title={capability.id}>
                        {capability.endpointIds.length === 1
                          ? (titles.get(capability.endpointIds[0]!) ?? capability.id)
                          : capability.id}
                      </span>
                      <span className="flex min-w-0 flex-wrap gap-1">
                        {capability.endpointIds.map((endpointId) => (
                          <span
                            key={endpointId}
                            className="num rounded-sm border border-border/60 px-1 text-[9px] text-faint"
                          >
                            {endpointId}
                          </span>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>
                {vendor.capabilities.length > VENDOR_PREVIEW ? (
                  <button
                    type="button"
                    onClick={() => toggleVendor(vendor.id)}
                    className="flex items-center justify-center gap-1 border-t border-border/40 py-1 text-[10px] text-faint transition-colors hover:text-foreground"
                  >
                    {expanded ? (
                      <ChevronUp className="size-3" aria-hidden />
                    ) : (
                      <ChevronDown className="size-3" aria-hidden />
                    )}
                    {vendor.capabilities.length}
                  </button>
                ) : null}
                {vendor.needsEnv.length > 0 ? (
                  <p className="border-t border-border/40 px-3 py-1 text-[9px] text-warn">
                    {t("sources.needsEnv")}: {vendor.needsEnv.join(", ")}
                  </p>
                ) : null}
              </Card>
            );
          })}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {capabilityGroups.map(([group, capabilities]) => (
            <section key={group} className="flex flex-col gap-1.5">
              <h2 className="num px-1 text-[10px] uppercase tracking-wide text-faint">
                {group}.* · {capabilities.length}
              </h2>
              {capabilities.map((capability) => (
                <Card key={capability.id}>
                  <div className="flex flex-wrap items-center gap-2 border-b border-border/50 px-3 py-1.5">
                    <span className="num text-[11px] font-medium text-foreground">
                      {capability.id}
                    </span>
                    <Badge variant={capability.available ? "up" : "down"}>
                      {capability.available ? t("sources.available") : t("sources.unavailable")}
                    </Badge>
                    {capability.primary === null ? null : (
                      <span className="text-[9px] text-faint">
                        {t("sources.primary")}: <span className="num">{capability.primary}</span>
                      </span>
                    )}
                    <span className="num ml-auto text-[9px] text-faint">
                      {capability.endpoints.length}
                    </span>
                  </div>
                  <div className="hidden grid-cols-[2.2rem_minmax(0,1fr)_8rem_4.5rem_9rem_3.5rem] gap-2 border-b border-border/30 px-3 py-1 text-[9px] text-faint lg:grid">
                    <span>#</span>
                    <span>{t("sources.colEndpoint")}</span>
                    <span>{t("sources.colVendor")}</span>
                    <span>{t("sources.colTier")}</span>
                    <span>{t("sources.colPolicy")}</span>
                    <span>{t("sources.colCache")}</span>
                  </div>
                  <div className="flex flex-col divide-y divide-border/30">
                    {capability.endpoints.map((row) => (
                      <div
                        key={row.endpointId}
                        className="grid gap-x-2 gap-y-0.5 px-3 py-1 text-[10px] lg:grid-cols-[2.2rem_minmax(0,1fr)_8rem_4.5rem_9rem_3.5rem] lg:items-center"
                      >
                        <span className="num text-faint">{row.priority}</span>
                        <span className="min-w-0 truncate text-foreground">
                          <span className="num">{row.endpointId}</span>
                          {row.title === null ? null : (
                            <span className="ml-1 text-faint">{row.title}</span>
                          )}
                          {row.spare ? (
                            <span className="ml-1 text-[9px] text-warn">
                              ({t("sources.spare")})
                            </span>
                          ) : null}
                        </span>
                        <span className="truncate text-muted">
                          {row.vendorName ?? row.vendor ?? "—"}
                        </span>
                        <span className="text-muted">{row.tier ?? "—"}</span>
                        <span className="num text-muted">{formatPolicy(row)}</span>
                        <span className="num text-muted">
                          {row.cacheTtlSec === 0 || row.cacheTtlSec === null
                            ? t("sources.cacheOff")
                            : `${row.cacheTtlSec}s`}
                        </span>
                      </div>
                    ))}
                  </div>
                  {capability.excluded.length === 0 ? null : (
                    <p className="border-t border-border/40 px-3 py-1 text-[9px] text-faint">
                      {t("sources.excluded")}:{" "}
                      {capability.excluded.map((skip) => `${skip.id} (${skip.reason})`).join(", ")}
                    </p>
                  )}
                </Card>
              ))}
            </section>
          ))}
        </div>
      )}

      {data !== undefined &&
      (view === "vendor" ? visibleVendors.length === 0 : visibleCapabilities.length === 0) ? (
        <p className="rounded border border-dashed border-border/70 p-4 text-center text-[11px] text-faint">
          {t("sources.emptyFilter")}
        </p>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>{t("sources.env")}</CardTitle>
        </CardHeader>
        <table className="w-full table-fixed text-[10px]">
          <thead className="text-faint">
            <tr className="text-left">
              <th className="w-56 px-2 font-normal">{t("sources.colKey")}</th>
              <th className="w-40 px-2 font-normal">{t("sources.colValue")}</th>
              <th className="px-2 font-normal">{t("sources.colNote")}</th>
            </tr>
          </thead>
          <tbody>
            {(data?.env ?? []).map((flag) => (
              <tr key={flag.key} className="border-t border-border/40">
                <td className="num px-2 py-0.5 text-foreground">{flag.key}</td>
                <td className="num px-2 py-0.5">
                  {flag.configured ? (
                    <span className="text-muted">{flag.value}</span>
                  ) : (
                    <span className="text-faint">{t("sources.missing")}</span>
                  )}
                </td>
                <td className="px-2 py-0.5 text-faint">{flag.note}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
