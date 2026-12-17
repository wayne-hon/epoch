"use client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, Save } from "lucide-react";
import { API_URL, fetchJson } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { SessionBinding } from "./session-binding";

type Config = {
  sessionId: string | null;
  focused: boolean;
  enabled: boolean;
  notify: boolean;
  coverage: number;
};
type Flow = Config & {
  available: boolean;
  runs: {
    day: string;
    stage: string;
    size: number | null;
    frozenAt: number | null;
    session: string | null;
    attempts: number;
    observed: number;
    updated: number;
  }[];
};
const endpoint = `${API_URL}/api/v1/agent/auction-subscription`;

export function AuctionFlow({
  open,
  editing = false,
}: {
  open: (id: string) => void;
  editing?: boolean;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const stages: Record<string, string> = {
    prepare: t("agent.auction.stagePrepare"),
    preparing: t("agent.auction.stagePreparing"),
    missed: t("agent.auction.stageMissed"),
    cancelled: t("agent.auction.stageCancelled"),
    prepare_failed: t("agent.auction.stagePlanFailed"),
    preparing_failed: t("agent.auction.stagePlanFailed"),
    waiting: t("agent.auction.stageWaiting"),
    analysis: t("agent.auction.stageAnalysis"),
    delivery: t("agent.auction.stageDelivery"),
    delivered: t("agent.auction.stageDelivered"),
    completed: t("agent.auction.stageCompleted"),
    expired: t("agent.auction.stageExpired"),
    skipped: t("agent.auction.stageSkipped"),
    analysis_failed: t("agent.auction.stageAnalysisFailed"),
    delivery_failed: t("agent.auction.stageDeliveryFailed"),
    waiting_failed: t("agent.auction.stageWaitingFailed"),
  };
  const q = useQuery({
    queryKey: ["auction-flow"],
    queryFn: () => fetchJson<Flow | null>(endpoint, { credentials: "include" }),
    retry: false,
    refetchInterval: 15000,
  });
  const save = useMutation({
    mutationFn: (body: Config) =>
      fetchJson<Flow>(endpoint, {
        credentials: "include",
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    onSuccess: async () => {
      void client.invalidateQueries({ queryKey: ["agent-sessions"] });
      await q.refetch();
    },
  });
  const flow = q.data;
  if (q.isError) return <p role="alert">{t("agent.auction.subscriptionUnavailable")}</p>;
  if (!flow)
    return editing ? <p>{q.isPending ? "…" : t("agent.auction.signInToSubscribe")}</p> : null;
  if (!editing && !flow.sessionId && !flow.enabled && !flow.runs.length) return null;
  return (
    <section className="space-y-3 border-b border-border py-3 text-xs">
      <h2 className="font-medium">
        {t("agent.auction.dragonAuctionReadyResearchNotify")}{" "}
        <span className="text-muted">{flow.focused ? "09:00 → " : ""}09:25–09:30 UTC+8</span>
      </h2>
      <form
        key={`${flow.sessionId}-${flow.focused}-${flow.enabled}-${flow.coverage}-${flow.notify}`}
        className="flex flex-wrap items-center gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          if (!form.has("sessionId")) return;
          save.mutate({
            sessionId: String(form.get("sessionId")) || null,
            enabled: form.has("enabled"),
            focused: form.has("focused"),
            notify: form.has("notify"),
            coverage: Number(form.get("coverage")),
          });
        }}
      >
        <div className="flex w-full flex-wrap items-end gap-3">
          <SessionBinding key={flow.sessionId} preset="dragon" selected={flow.sessionId ?? ""} />
          {flow.sessionId && (
            <button
              type="button"
              className="py-2 text-accent"
              onClick={() => open(flow.sessionId ?? "")}
            >
              {t("agent.automations.openSession")}
            </button>
          )}
          <p className="max-w-lg pb-1 text-muted">{t("agent.binding.hint")}</p>
        </div>
        <label>
          <input type="checkbox" name="enabled" defaultChecked={flow.enabled} />{" "}
          {t("agent.auction.subscribe")}
        </label>
        <label>
          <input type="checkbox" name="focused" defaultChecked={flow.focused || !flow.sessionId} />{" "}
          {t("agent.auction.focus")}
        </label>
        <label>
          {t("agent.auction.coverage")}
          <input
            type="number"
            name="coverage"
            min={50}
            max={100}
            required
            defaultValue={flow.coverage}
            className="w-16 rounded border border-border bg-background p-1"
          />{" "}
          %
        </label>
        <label className="flex items-center gap-1">
          <input
            name="notify"
            type="checkbox"
            defaultChecked={flow.notify}
            disabled={!flow.available}
          />
          <Bell className="size-3" />
          {flow.available ? "Webhook" : t("agent.auction.noWebhook")}
        </label>
        <button
          className="inline-flex items-center gap-1 text-accent"
          disabled={save.isPending}
          type="submit"
        >
          <Save className="size-3" />
          {t("agent.auction.saveSubscription")}
        </button>
        {save.isError ? (
          <span role="alert">{t("agent.auction.saveFailed")}</span>
        ) : save.isSuccess ? (
          <span role="status">{t("agent.auction.saved")}</span>
        ) : null}
      </form>
      {flow.runs.map((run) => (
        <div key={run.day} className="flex flex-wrap gap-3 text-muted">
          <time>{run.day}</time>
          <span>{stages[run.stage] ?? run.stage}</span>
          {run.size && (
            <span>
              {t("agent.auction.pool")} · {run.size}
            </span>
          )}
          {run.frozenAt && (
            <span>
              {t("agent.auction.frozen")}{" "}
              {new Date(run.frozenAt + 28800000).toISOString().slice(11, 19)}
            </span>
          )}
          {(!run.size || run.attempts > 0 || run.observed > 0) && <span>{run.observed}%</span>}
          <span>
            {t("agent.auction.attempts")} {run.attempts}
          </span>
          {run.session && (
            <button
              type="button"
              className="text-accent"
              onClick={() => open(run.session as string)}
            >
              {t("agent.auction.openResearch")}
            </button>
          )}
        </div>
      ))}
    </section>
  );
}
