import { useQuery } from "@tanstack/react-query";
import { listAgentSessions } from "@/lib/agent";
import { useI18n } from "@/lib/i18n";

export function SessionBinding({
  preset,
  selected,
  onChange,
}: {
  preset: string;
  selected: string;
  onChange?: (id: string) => void;
}) {
  const { t } = useI18n();
  const query = useQuery({ queryKey: ["agent-sessions"], queryFn: listAgentSessions });
  const sessions =
    query.data?.sessions.filter(
      (s) => !s.archived && (s.presetId ?? "standard") === (preset || "standard"),
    ) ?? [];
  const unavailable = !!selected && !sessions.some((s) => s.id === selected);
  return (
    <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
      {t("agent.binding.label")}
      <select
        name="sessionId"
        className="max-w-full rounded-md border border-border bg-background px-2 py-1.5 text-foreground"
        aria-label={t("agent.binding.label")}
        disabled={query.isPending || query.isError}
        {...(onChange
          ? { value: selected, onChange: (e) => onChange(e.target.value) }
          : { defaultValue: selected })}
      >
        <option value="">{t("agent.binding.new")}</option>
        {unavailable && (
          <option value={selected} disabled>
            {t("agent.binding.unavailable")}
          </option>
        )}
        {sessions.map((s) => (
          <option key={s.id} value={s.id}>
            {s.title} · {s.id.slice(0, 6)}
          </option>
        ))}
      </select>
      {query.isError && <span role="alert">{t("agent.binding.unavailable")}</span>}
    </label>
  );
}
