"use client";
import {
  collaborationSnapshot,
  defaultRoster,
  type Roster,
  rosterSchema,
} from "@epoch/agent/capabilities";
import { cn } from "@epoch/ui";
import {
  Check,
  ChevronRight,
  CircleAlert,
  Loader2,
  MessagesSquare,
  Network,
  Plus,
  Trash2,
} from "lucide-react";
import type { AgentPreset } from "@/lib/agent-presets";
import { useI18n } from "@/lib/i18n";

export function RosterEditor({
  leader,
  presets,
  value,
  change,
}: {
  leader: string;
  presets: AgentPreset[];
  value: Roster;
  change: (next: Roster) => void;
}) {
  const { t } = useI18n();
  const { members, peerReview } = value;
  function update(index: number, patch: Partial<Roster["members"][number]>) {
    change({
      ...value,
      members: members.map((seat, i) => (i === index ? { ...seat, ...patch } : seat)),
    });
  }
  const valid =
    rosterSchema.safeParse(value).success &&
    members.every((m) => presets.some((p) => p.id === m.presetId));
  return (
    <section className="space-y-3">
      <div className="flex items-center gap-2 border-y border-border py-2">
        <Network className="size-4 text-accent" />
        <span className="text-muted">Leader</span>
        <strong className="truncate">{leader}</strong>
        <span className="ml-auto shrink-0 text-muted">{members.length} / 4</span>
      </div>
      {members.map((seat, i) => (
        <div key={i} className="grid grid-cols-[20px_minmax(0,1fr)_24px] items-center gap-1.5">
          <span className="num text-faint">0{i + 1}</span>
          <select
            aria-label={`${t("agent.crew.Membermode")} ${i + 1}`}
            className="min-w-0 rounded border border-border bg-background p-1.5"
            value={seat.presetId}
            onChange={(e) => update(i, { presetId: e.target.value })}
          >
            {!presets.some((p) => p.id === seat.presetId) && (
              <option disabled value={seat.presetId}>
                {t("agent.crew.Unavailablemode")}
              </option>
            )}
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="p-1 text-muted hover:text-foreground disabled:opacity-30"
            disabled={members.length <= 2}
            title={t("agent.crew.Removemember")}
            onClick={() => change({ ...value, members: members.filter((_, n) => n !== i) })}
          >
            <Trash2 className="size-3.5" />
          </button>
          <input
            aria-label={`${t("agent.crew.Focus")} ${i + 1}`}
            placeholder={t("agent.crew.Researchfocus")}
            className="col-start-2 min-w-0 rounded border border-border bg-surface p-1.5"
            maxLength={120}
            value={seat.focus}
            onChange={(e) => update(i, { focus: e.target.value })}
          />
        </div>
      ))}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          disabled={members.length >= 4}
          className="inline-flex items-center gap-1 text-accent disabled:opacity-40"
          onClick={() =>
            change({ ...value, members: [...members, { presetId: "standard", focus: "" }] })
          }
        >
          <Plus className="size-3.5" />
          {t("agent.crew.Addmember")}
        </button>
        <label className="inline-flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={peerReview}
            onChange={(e) => change({ ...value, peerReview: e.target.checked })}
          />
          {t("agent.crew.Onepeer")}
        </label>
      </div>
      {!valid && (
        <p role="alert" className="text-warning">
          {t("agent.crew.Choosevalid")}
        </p>
      )}
    </section>
  );
}

export function rosterValue(raw?: Record<string, unknown>): Roster {
  return {
    members: (raw?.members as Roster["members"] | undefined) ?? defaultRoster.members,
    peerReview: typeof raw?.peerReview === "boolean" ? raw.peerReview : defaultRoster.peerReview,
  };
}

export function CollaborationView({ details }: { details: unknown }) {
  const { t } = useI18n();
  const parsed = collaborationSnapshot.safeParse(details);
  if (!parsed.success) return null;
  const { leader, goal, phase, members } = parsed.data;
  return (
    <section
      data-collaboration={phase}
      className="min-w-0 border-t border-border px-3 py-2 text-xs"
    >
      <header className="flex flex-wrap items-center gap-2 py-1">
        <Network className="size-4 text-accent" />
        <strong>Leader · {leader}</strong>
        <span role="status" className="ml-auto text-muted">
          {t(`agent.crew.${phase}`)} · {members.filter((m) => m.report).length}/{members.length}
        </span>
      </header>
      <p className="mb-2 break-words text-muted">{goal}</p>
      {members.map((m, i) => {
        const Icon =
          m.status === "failed"
            ? CircleAlert
            : m.status === "working" || m.status === "reviewing"
              ? Loader2
              : Check;
        return (
          <details key={i} className="group/member border-t border-border/60">
            <summary className="flex cursor-pointer list-none items-center gap-2 py-2">
              <ChevronRight className="size-3.5 shrink-0 text-muted group-open/member:rotate-90" />
              <span className="min-w-0 flex-1">
                <strong className="block break-words font-medium">
                  {m.name} · {m.focus}
                </strong>
                <span className="mt-1 block break-words text-[11px] text-muted">{m.task}</span>
              </span>
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 text-[11px]",
                  m.status === "failed" ? "text-warning" : "text-muted",
                )}
              >
                <Icon className={cn("size-3", Icon === Loader2 && "animate-spin")} />
                {t(`agent.crew.${m.status === "failed" ? "incomplete" : m.status}`)}
              </span>
            </summary>
            <div className="mb-3 ml-3 space-y-2 whitespace-pre-wrap break-words border-l border-border pl-3 leading-5">
              <p className="text-[10px] text-faint">{[m.model, ...new Set(m.tools)].join(" · ")}</p>
              {m.report && <p>{m.report}</p>}
              {m.reply && (
                <div>
                  <strong className="flex items-center gap-1 text-muted">
                    <MessagesSquare className="size-3" />
                    {t("agent.crew.Peerfeedback")}
                  </strong>
                  <p>{m.reply}</p>
                </div>
              )}
            </div>
          </details>
        );
      })}
    </section>
  );
}
