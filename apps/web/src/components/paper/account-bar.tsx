"use client";

import { Button, Card, CardContent, Input, Label } from "@epoch/ui";
import { useMutation } from "@tanstack/react-query";
import { FolderOpen, Plus, RefreshCw, X } from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
import { ApiErrorText } from "@/components/ui/api-error-text";
import { apiErrorStatus } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";
import { createPaperAccount, type PaperAccount } from "@/lib/queries";
import { isUuid } from "./format";
import { PaperNotice } from "./states";

interface AccountBarProps {
  accounts: PaperAccount[];
  selectedId: string | null;
  signedIn: boolean;
  loading: boolean;
  onSelect: (accountId: string) => void;
  onCreated: (account: PaperAccount) => void;
  onRefresh: () => void;
}

const DEFAULT_CAPITAL = 1_000_000;

/**
 * Account switcher + creation/open forms.
 *
 * There is no "list accounts" read in the paper API, so the switcher lists the
 * accounts this browser remembers; any other account can be opened by pasting
 * its UUID (reads are public). Creation is gated by the session, matching the
 * API's write guard.
 */
export function AccountBar({
  accounts,
  selectedId,
  signedIn,
  loading,
  onSelect,
  onCreated,
  onRefresh,
}: AccountBarProps) {
  const { t } = useI18n();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [strategyId, setStrategyId] = useState("");
  const [capital, setCapital] = useState(String(DEFAULT_CAPITAL));
  const [createIssue, setCreateIssue] = useState<string | null>(null);
  const [openId, setOpenId] = useState("");
  const [openIssue, setOpenIssue] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const options = useMemo(() => {
    if (selectedId && !accounts.some((account) => account.id === selectedId)) {
      // A shared link can point at an account this browser has not fetched yet;
      // keep the current selection visible instead of silently snapping to the
      // first remembered row.
      return [
        { id: selectedId, name: selectedId, strategyId: "", initialCapital: 0, createdAt: "" },
      ];
    }
    return accounts;
  }, [accounts, selectedId]);

  const createMutation = useMutation({
    mutationFn: createPaperAccount,
    onSuccess: (account) => {
      setCreating(false);
      setName("");
      setStrategyId("");
      setCapital(String(DEFAULT_CAPITAL));
      setNotice(t("paper.account.create.success", { name: account.name }));
      onCreated(account);
    },
  });

  function submitCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedName = name.trim();
    const trimmedStrategy = strategyId.trim();
    const initialCapital = Number(capital);
    if (!trimmedName || !trimmedStrategy) {
      setCreateIssue(t("paper.account.create.body"));
      return;
    }
    if (!Number.isFinite(initialCapital) || initialCapital <= 0) {
      setCreateIssue(t("paper.account.field.capital"));
      return;
    }
    setCreateIssue(null);
    setNotice(null);
    createMutation.mutate({
      name: trimmedName,
      strategyId: trimmedStrategy,
      initialCapital,
    });
  }

  function submitOpen(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const candidate = openId.trim();
    if (!isUuid(candidate)) {
      setOpenIssue(t("paper.account.open.invalid"));
      return;
    }
    setOpenIssue(null);
    setNotice(null);
    setOpenId("");
    onSelect(candidate);
  }

  const createError = createMutation.error;
  const createUnauthorized = apiErrorStatus(createError) === 401;

  return (
    <Card className="min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/70 px-5 py-4">
        <div className="min-w-0">
          <h2 className="text-sm font-medium tracking-tight text-foreground">
            {t("paper.account.title")}
          </h2>
          <p className="mt-1 max-w-2xl text-[11px] leading-relaxed text-muted">
            {t("paper.account.subtitle")}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("paper.account.refresh")}
            onClick={onRefresh}
            disabled={loading || !selectedId}
          >
            <RefreshCw className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
          </Button>
          {signedIn ? (
            <Button
              variant={creating ? "outline" : "accent"}
              size="sm"
              onClick={() => {
                setCreating((current) => !current);
                setCreateIssue(null);
              }}
            >
              {creating ? <X className="size-3.5" /> : <Plus className="size-3.5" />}
              {creating ? t("paper.account.cancel") : t("paper.account.create")}
            </Button>
          ) : null}
        </div>
      </div>

      <CardContent className="min-w-0 space-y-4">
        {notice ? (
          <PaperNotice tone="success" onDismiss={() => setNotice(null)}>
            {notice}
          </PaperNotice>
        ) : null}

        <div className="min-w-0">
          <Label htmlFor="paper-account-select">{t("paper.account.select")}</Label>
          <div className="flex flex-wrap items-center gap-2">
            <select
              id="paper-account-select"
              value={selectedId ?? ""}
              onChange={(event) => {
                if (event.target.value) onSelect(event.target.value);
              }}
              className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background/60 px-3 text-sm text-foreground outline-none transition-colors focus-visible:border-accent/60 focus-visible:ring-2 focus-visible:ring-accent/20 sm:max-w-sm"
            >
              <option value="">{t("paper.account.none")}</option>
              {options.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name}
                </option>
              ))}
            </select>
          </div>
          {selectedId ? (
            <p className="num mt-1 truncate text-[10px] text-faint" title={selectedId}>
              {t("paper.account.id")}: {selectedId}
            </p>
          ) : null}
        </div>

        <form onSubmit={submitOpen} className="min-w-0 border-t border-border/60 pt-3">
          <Label htmlFor="paper-account-open">{t("paper.account.open.label")}</Label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id="paper-account-open"
              value={openId}
              placeholder={t("paper.account.open.placeholder")}
              onChange={(event) => {
                setOpenId(event.target.value);
                if (openIssue) setOpenIssue(null);
              }}
              aria-invalid={openIssue ? true : undefined}
              aria-describedby={openIssue ? "paper-account-open-error" : "paper-account-open-hint"}
              className="num min-w-0 flex-1 sm:max-w-sm"
            />
            <Button type="submit" variant="outline" disabled={!openId.trim()}>
              <FolderOpen className="size-3.5" />
              {t("paper.account.open.action")}
            </Button>
          </div>
          <p
            id={openIssue ? "paper-account-open-error" : "paper-account-open-hint"}
            className={
              openIssue
                ? "mt-1 text-[10px] leading-relaxed text-warning"
                : "mt-1 text-[10px] text-faint"
            }
          >
            {openIssue ?? t("paper.account.open.hint")}
          </p>
        </form>

        {creating ? (
          <form
            onSubmit={submitCreate}
            className="min-w-0 space-y-3 rounded-lg border border-border/70 bg-panel/20 p-3.5"
          >
            <div className="min-w-0">
              <h3 className="text-xs font-medium text-foreground">
                {t("paper.account.create.title")}
              </h3>
              <p className="mt-1 text-[10px] leading-relaxed text-muted">
                {t("paper.account.create.body")}
              </p>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <Label htmlFor="paper-account-name">{t("paper.account.field.name")}</Label>
                <Input
                  id="paper-account-name"
                  value={name}
                  placeholder={t("paper.account.field.namePlaceholder")}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              <div className="min-w-0">
                <Label htmlFor="paper-account-strategy">{t("paper.account.field.strategy")}</Label>
                <Input
                  id="paper-account-strategy"
                  value={strategyId}
                  placeholder={t("paper.account.field.strategyPlaceholder")}
                  onChange={(event) => setStrategyId(event.target.value)}
                  className="num"
                />
              </div>
              <div className="min-w-0">
                <Label htmlFor="paper-account-capital">{t("paper.account.field.capital")}</Label>
                <Input
                  id="paper-account-capital"
                  type="number"
                  min={0}
                  step="any"
                  inputMode="decimal"
                  value={capital}
                  onChange={(event) => setCapital(event.target.value)}
                  className="num"
                />
              </div>
              <div className="flex items-end">
                <Button
                  type="submit"
                  variant="accent"
                  className="w-full sm:w-auto"
                  disabled={createMutation.isPending}
                >
                  {createMutation.isPending
                    ? t("paper.account.create.pending")
                    : t("paper.account.create.action")}
                </Button>
              </div>
            </div>
            {createIssue ? (
              <p className="text-[10px] leading-relaxed text-warning">{createIssue}</p>
            ) : null}
            {createError ? (
              <PaperNotice
                tone={createUnauthorized ? "warning" : "error"}
                onDismiss={() => createMutation.reset()}
              >
                {createUnauthorized ? (
                  t("paper.readOnly.body")
                ) : (
                  <ApiErrorText error={createError} />
                )}
              </PaperNotice>
            ) : null}
          </form>
        ) : null}
      </CardContent>
    </Card>
  );
}
