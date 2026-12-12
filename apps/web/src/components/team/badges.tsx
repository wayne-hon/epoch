"use client";

import type {
  TeamFindingCategory,
  TeamFindingSeverity,
  TeamRunStatus,
  TeamVerdict,
} from "@epoch/core";
import { Badge } from "@epoch/ui";
import { useI18n } from "@/lib/i18n";
import {
  categoryKey,
  severityKey,
  severityTone,
  statusKey,
  statusTone,
  verdictKey,
  verdictTone,
} from "./format";

export function StatusBadge({ status }: { status: TeamRunStatus }) {
  const { t } = useI18n();
  return <Badge variant={statusTone(status)}>{t(statusKey(status))}</Badge>;
}

export function VerdictBadge({ verdict }: { verdict: TeamVerdict }) {
  const { t } = useI18n();
  return <Badge variant={verdictTone(verdict)}>{t(verdictKey(verdict))}</Badge>;
}

export function SeverityBadge({ severity }: { severity: TeamFindingSeverity }) {
  const { t } = useI18n();
  return <Badge variant={severityTone(severity)}>{t(severityKey(severity))}</Badge>;
}

export function CategoryBadge({ category }: { category: TeamFindingCategory }) {
  const { t } = useI18n();
  return <Badge variant="outline">{t(categoryKey(category))}</Badge>;
}
