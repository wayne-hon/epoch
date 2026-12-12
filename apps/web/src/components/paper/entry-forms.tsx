"use client";

import { Button, Card, CardContent, Input, Label } from "@epoch/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Save } from "lucide-react";
import { type FormEvent, useState } from "react";
import { ApiErrorText } from "@/components/ui/api-error-text";
import { apiErrorStatus } from "@/lib/api-error";
import { useI18n } from "@/lib/i18n";
import { type PaperNavInput, savePaperFill, savePaperNav } from "@/lib/queries";
import { isIsoDate, sideKey, toLocalIsoDate } from "./format";
import { PaperNotice, PaperPanel } from "./states";

/** Parses an optional non-negative amount; `null` means "invalid". */
function optionalAmount(raw: string): number | null | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Manual evidence entry for a paper account.
 *
 * Both forms sit behind the same session guard as the API writes. The NAV form
 * maps onto the `(accountId, date)` upsert — re-posting a day corrects it — and
 * the fill form appends. Every successful write invalidates the account detail
 * query so the overview, both gates, the curve and the fills recompute from the
 * freshly stored rows instead of a locally guessed number.
 */
export function EntryForms({ accountId }: { accountId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const [navDate, setNavDate] = useState(() => toLocalIsoDate());
  const [navValue, setNavValue] = useState("");
  const [cash, setCash] = useState("");
  const [positions, setPositions] = useState("");
  const [navIssue, setNavIssue] = useState<string | null>(null);
  const [navNotice, setNavNotice] = useState<string | null>(null);

  const [fillDate, setFillDate] = useState(() => toLocalIsoDate());
  const [symbol, setSymbol] = useState("");
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [qty, setQty] = useState("");
  const [price, setPrice] = useState("");
  const [fee, setFee] = useState("0");
  const [fillIssue, setFillIssue] = useState<string | null>(null);
  const [fillNotice, setFillNotice] = useState<string | null>(null);

  const invalidateAccount = () =>
    queryClient.invalidateQueries({ queryKey: ["paper", "account", accountId] });

  const navMutation = useMutation({
    mutationFn: (input: PaperNavInput) => savePaperNav(accountId, input),
    onSuccess: (_point, variables) => {
      setNavNotice(t("paper.navForm.success", { date: variables.date }));
      setNavValue("");
      setCash("");
      setPositions("");
      void invalidateAccount();
    },
  });

  const fillMutation = useMutation({
    mutationFn: (input: Parameters<typeof savePaperFill>[1]) => savePaperFill(accountId, input),
    onSuccess: (_fill, variables) => {
      setFillNotice(
        t("paper.fillForm.success", {
          side: t(sideKey(variables.side)),
          symbol: variables.symbol,
        }),
      );
      setQty("");
      setPrice("");
      setFee("0");
      void invalidateAccount();
    },
  });

  function submitNav(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!isIsoDate(navDate)) {
      setNavIssue(t("paper.navForm.dateInvalid"));
      return;
    }
    const nav = Number(navValue);
    if (!navValue.trim() || !Number.isFinite(nav) || nav < 0) {
      setNavIssue(t("paper.navForm.navInvalid"));
      return;
    }
    const cashValue = optionalAmount(cash);
    if (cashValue === null) {
      setNavIssue(t("paper.navForm.cashInvalid"));
      return;
    }
    const positionsValue = optionalAmount(positions);
    if (positionsValue === null) {
      setNavIssue(t("paper.navForm.positionsInvalid"));
      return;
    }
    setNavIssue(null);
    setNavNotice(null);
    navMutation.mutate({
      date: navDate,
      nav,
      ...(cashValue === undefined ? {} : { cash: cashValue }),
      ...(positionsValue === undefined ? {} : { positionsValue }),
    });
  }

  function submitFill(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!isIsoDate(fillDate)) {
      setFillIssue(t("paper.fillForm.dateInvalid"));
      return;
    }
    const trimmedSymbol = symbol.trim();
    if (!trimmedSymbol) {
      setFillIssue(t("paper.fillForm.symbolInvalid"));
      return;
    }
    const qtyValue = Number(qty);
    if (!qty.trim() || !Number.isFinite(qtyValue) || qtyValue <= 0) {
      setFillIssue(t("paper.fillForm.qtyInvalid"));
      return;
    }
    const priceValue = Number(price);
    if (!price.trim() || !Number.isFinite(priceValue) || priceValue <= 0) {
      setFillIssue(t("paper.fillForm.priceInvalid"));
      return;
    }
    const feeValue = Number(fee.trim() || "0");
    if (!Number.isFinite(feeValue) || feeValue < 0) {
      setFillIssue(t("paper.fillForm.feeInvalid"));
      return;
    }
    setFillIssue(null);
    setFillNotice(null);
    fillMutation.mutate({
      date: fillDate,
      symbol: trimmedSymbol,
      side,
      qty: qtyValue,
      price: priceValue,
      fee: feeValue,
    });
  }

  return (
    <PaperPanel title={t("paper.entry.title")} subtitle={t("paper.entry.subtitle")}>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Card className="min-w-0">
          <CardContent className="space-y-3 p-4">
            <div>
              <h3 className="text-xs font-medium text-foreground">{t("paper.navForm.title")}</h3>
              <p className="mt-1 text-[10px] leading-relaxed text-faint">
                {t("paper.navForm.hint")}
              </p>
            </div>
            <form onSubmit={submitNav} className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="min-w-0">
                  <Label htmlFor="paper-nav-date">{t("paper.navForm.date")}</Label>
                  <Input
                    id="paper-nav-date"
                    type="date"
                    value={navDate}
                    onChange={(event) => setNavDate(event.target.value)}
                    className="num"
                  />
                </div>
                <div className="min-w-0">
                  <Label htmlFor="paper-nav-value">{t("paper.navForm.nav")}</Label>
                  <Input
                    id="paper-nav-value"
                    type="number"
                    min={0}
                    step="any"
                    inputMode="decimal"
                    value={navValue}
                    onChange={(event) => setNavValue(event.target.value)}
                    className="num"
                  />
                </div>
                <div className="min-w-0">
                  <Label htmlFor="paper-nav-cash">{t("paper.navForm.cash")}</Label>
                  <Input
                    id="paper-nav-cash"
                    type="number"
                    min={0}
                    step="any"
                    inputMode="decimal"
                    value={cash}
                    onChange={(event) => setCash(event.target.value)}
                    className="num"
                  />
                </div>
                <div className="min-w-0">
                  <Label htmlFor="paper-nav-positions">{t("paper.navForm.positions")}</Label>
                  <Input
                    id="paper-nav-positions"
                    type="number"
                    min={0}
                    step="any"
                    inputMode="decimal"
                    value={positions}
                    onChange={(event) => setPositions(event.target.value)}
                    className="num"
                  />
                </div>
              </div>
              {navIssue ? (
                <p className="text-[10px] leading-relaxed text-warning">{navIssue}</p>
              ) : null}
              {navMutation.isError ? (
                <PaperNotice
                  tone={apiErrorStatus(navMutation.error) === 401 ? "warning" : "error"}
                  onDismiss={() => navMutation.reset()}
                >
                  {apiErrorStatus(navMutation.error) === 401 ? (
                    t("paper.readOnly.body")
                  ) : (
                    <ApiErrorText error={navMutation.error} />
                  )}
                </PaperNotice>
              ) : null}
              {navNotice ? (
                <PaperNotice tone="success" onDismiss={() => setNavNotice(null)}>
                  {navNotice}
                </PaperNotice>
              ) : null}
              <Button type="submit" variant="accent" size="sm" disabled={navMutation.isPending}>
                <Save className="size-3.5" />
                {navMutation.isPending ? t("paper.navForm.pending") : t("paper.navForm.submit")}
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card className="min-w-0">
          <CardContent className="space-y-3 p-4">
            <div>
              <h3 className="text-xs font-medium text-foreground">{t("paper.fillForm.title")}</h3>
              <p className="mt-1 text-[10px] leading-relaxed text-faint">
                {t("paper.fillForm.hint")}
              </p>
            </div>
            <form onSubmit={submitFill} className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="min-w-0">
                  <Label htmlFor="paper-fill-date">{t("paper.fillForm.date")}</Label>
                  <Input
                    id="paper-fill-date"
                    type="date"
                    value={fillDate}
                    onChange={(event) => setFillDate(event.target.value)}
                    className="num"
                  />
                </div>
                <div className="min-w-0">
                  <Label htmlFor="paper-fill-symbol">{t("paper.fillForm.symbol")}</Label>
                  <Input
                    id="paper-fill-symbol"
                    value={symbol}
                    placeholder={t("paper.fillForm.symbolPlaceholder")}
                    onChange={(event) => setSymbol(event.target.value)}
                    className="num"
                  />
                </div>
                <div className="min-w-0">
                  <Label htmlFor="paper-fill-side">{t("paper.fillForm.side")}</Label>
                  <select
                    id="paper-fill-side"
                    value={side}
                    onChange={(event) => setSide(event.target.value === "sell" ? "sell" : "buy")}
                    className="h-9 w-full rounded-md border border-border bg-background/60 px-3 text-sm text-foreground outline-none transition-colors focus-visible:border-accent/60 focus-visible:ring-2 focus-visible:ring-accent/20"
                  >
                    <option value="buy">{t("paper.fills.side.buy")}</option>
                    <option value="sell">{t("paper.fills.side.sell")}</option>
                  </select>
                </div>
                <div className="min-w-0">
                  <Label htmlFor="paper-fill-qty">{t("paper.fillForm.qty")}</Label>
                  <Input
                    id="paper-fill-qty"
                    type="number"
                    min={0}
                    step="any"
                    inputMode="decimal"
                    value={qty}
                    onChange={(event) => setQty(event.target.value)}
                    className="num"
                  />
                </div>
                <div className="min-w-0">
                  <Label htmlFor="paper-fill-price">{t("paper.fillForm.price")}</Label>
                  <Input
                    id="paper-fill-price"
                    type="number"
                    min={0}
                    step="any"
                    inputMode="decimal"
                    value={price}
                    onChange={(event) => setPrice(event.target.value)}
                    className="num"
                  />
                </div>
                <div className="min-w-0">
                  <Label htmlFor="paper-fill-fee">{t("paper.fillForm.fee")}</Label>
                  <Input
                    id="paper-fill-fee"
                    type="number"
                    min={0}
                    step="any"
                    inputMode="decimal"
                    value={fee}
                    onChange={(event) => setFee(event.target.value)}
                    className="num"
                  />
                </div>
              </div>
              {fillIssue ? (
                <p className="text-[10px] leading-relaxed text-warning">{fillIssue}</p>
              ) : null}
              {fillMutation.isError ? (
                <PaperNotice
                  tone={apiErrorStatus(fillMutation.error) === 401 ? "warning" : "error"}
                  onDismiss={() => fillMutation.reset()}
                >
                  {apiErrorStatus(fillMutation.error) === 401 ? (
                    t("paper.readOnly.body")
                  ) : (
                    <ApiErrorText error={fillMutation.error} />
                  )}
                </PaperNotice>
              ) : null}
              {fillNotice ? (
                <PaperNotice tone="success" onDismiss={() => setFillNotice(null)}>
                  {fillNotice}
                </PaperNotice>
              ) : null}
              <Button type="submit" variant="accent" size="sm" disabled={fillMutation.isPending}>
                <Plus className="size-3.5" />
                {fillMutation.isPending ? t("paper.fillForm.pending") : t("paper.fillForm.submit")}
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    </PaperPanel>
  );
}
