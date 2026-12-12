"use client";

import { Badge, Button, cn, Input, Label } from "@epoch/ui";
import { useMutation } from "@tanstack/react-query";
import { AlertTriangle, Play, ShieldCheck, ShieldX, Zap } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { type RiskCheckInput, type RiskCheckResult, runRiskCheck } from "@/lib/queries";
import {
  actionKey,
  actionTone,
  checkTone,
  parsePercent,
  parsePositive,
  percentOrDash,
  violationKey,
  violationMeasures,
  violationTone,
} from "./format";
import { RiskPanel } from "./states";

const DEFAULT_NAV = "1000000";

/**
 * Manual pre-trade check form.
 *
 * The API's `/check` is pure: it takes one simplified snapshot (one position,
 * NAV, optional sector override, daily P&L, drawdown) and returns the violations
 * plus the ordered circuit-breaker actions. Nothing is persisted, so the form
 * keeps the operator's inputs after a run and can be re-submitted with a tweak.
 *
 * Percentages are entered the way a human thinks (`5` = 5%) and parsed to the
 * decimal fractions the wire contract uses; an empty optional field is omitted
 * rather than sent as 0, because the API would otherwise score a decision the
 * operator never made.
 */
export function CheckPanel() {
  const { t } = useI18n();

  const [symbol, setSymbol] = useState("");
  const [sector, setSector] = useState("");
  const [qty, setQty] = useState("");
  const [price, setPrice] = useState("");
  const [nav, setNav] = useState(DEFAULT_NAV);
  const [sectorExposure, setSectorExposure] = useState("");
  const [dailyPnl, setDailyPnl] = useState("");
  const [drawdown, setDrawdown] = useState("");
  const [issue, setIssue] = useState<string | null>(null);

  const mutation = useMutation({ mutationFn: (input: RiskCheckInput) => runRiskCheck(input) });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedSymbol = symbol.trim();
    if (!trimmedSymbol) {
      setIssue(t("risk.check.error.symbol"));
      return;
    }
    const qtyValue = parsePositive(qty);
    if (qtyValue === null) {
      setIssue(t("risk.check.error.qty"));
      return;
    }
    const priceValue = parsePositive(price);
    if (priceValue === null) {
      setIssue(t("risk.check.error.price"));
      return;
    }
    const navValue = parsePositive(nav);
    if (navValue === null) {
      setIssue(t("risk.check.error.nav"));
      return;
    }

    const sectorPercent = parsePercent(sectorExposure);
    if (
      sectorPercent.kind === "invalid" ||
      (sectorPercent.kind === "value" && sectorPercent.value < 0)
    ) {
      setIssue(t("risk.check.error.sectorExposure"));
      return;
    }
    const pnlPercent = parsePercent(dailyPnl);
    if (pnlPercent.kind === "invalid") {
      setIssue(t("risk.check.error.pnl"));
      return;
    }
    const drawdownPercent = parsePercent(drawdown);
    if (
      drawdownPercent.kind === "invalid" ||
      (drawdownPercent.kind === "value" && drawdownPercent.value < 0)
    ) {
      setIssue(t("risk.check.error.drawdown"));
      return;
    }

    setIssue(null);
    mutation.mutate({
      positions: [
        {
          symbol: trimmedSymbol,
          // An empty sector is allowed: the API aggregates it under `unknown`.
          sector: sector.trim(),
          marketValue: qtyValue * priceValue,
        },
      ],
      nav: navValue,
      // The override is keyed by the position's sector (or the symbol when the
      // sector is blank), so the authoritative weight and the holding it
      // describes always name the same bucket.
      ...(sectorPercent.kind === "value"
        ? { sectorExposure: { [sector.trim() || trimmedSymbol]: sectorPercent.value } }
        : {}),
      ...(pnlPercent.kind === "value" ? { dailyPnlPct: pnlPercent.value } : {}),
      ...(drawdownPercent.kind === "value" ? { drawdownPct: drawdownPercent.value } : {}),
    });
  }

  return (
    <RiskPanel title={t("risk.check.title")} subtitle={t("risk.check.subtitle")}>
      <div className="space-y-4">
        <form onSubmit={submit} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="min-w-0">
              <Label htmlFor="risk-check-symbol">{t("risk.check.symbol")}</Label>
              <Input
                id="risk-check-symbol"
                value={symbol}
                placeholder={t("risk.check.symbolPlaceholder")}
                onChange={(event) => setSymbol(event.target.value)}
              />
            </div>
            <div className="min-w-0">
              <Label htmlFor="risk-check-sector">{t("risk.check.sector")}</Label>
              <Input
                id="risk-check-sector"
                value={sector}
                placeholder={t("risk.check.sectorPlaceholder")}
                onChange={(event) => setSector(event.target.value)}
              />
            </div>
            <div className="min-w-0">
              <Label htmlFor="risk-check-qty">{t("risk.check.qty")}</Label>
              <Input
                id="risk-check-qty"
                type="number"
                min="0"
                step="any"
                value={qty}
                onChange={(event) => setQty(event.target.value)}
              />
            </div>
            <div className="min-w-0">
              <Label htmlFor="risk-check-price">{t("risk.check.price")}</Label>
              <Input
                id="risk-check-price"
                type="number"
                min="0"
                step="any"
                value={price}
                onChange={(event) => setPrice(event.target.value)}
              />
            </div>
            <div className="min-w-0">
              <Label htmlFor="risk-check-nav">{t("risk.check.nav")}</Label>
              <Input
                id="risk-check-nav"
                type="number"
                min="0"
                step="any"
                value={nav}
                onChange={(event) => setNav(event.target.value)}
              />
            </div>
            <div className="min-w-0">
              <Label htmlFor="risk-check-sector-exposure">{t("risk.check.sectorExposure")}</Label>
              <Input
                id="risk-check-sector-exposure"
                type="number"
                step="any"
                value={sectorExposure}
                onChange={(event) => setSectorExposure(event.target.value)}
              />
            </div>
            <div className="min-w-0">
              <Label htmlFor="risk-check-pnl">{t("risk.check.dailyPnl")}</Label>
              <Input
                id="risk-check-pnl"
                type="number"
                step="any"
                value={dailyPnl}
                onChange={(event) => setDailyPnl(event.target.value)}
              />
            </div>
            <div className="min-w-0">
              <Label htmlFor="risk-check-drawdown">{t("risk.check.drawdown")}</Label>
              <Input
                id="risk-check-drawdown"
                type="number"
                min="0"
                step="any"
                value={drawdown}
                onChange={(event) => setDrawdown(event.target.value)}
              />
            </div>
          </div>

          {issue ? (
            <p className="text-[10px] leading-relaxed text-down" role="alert">
              {issue}
            </p>
          ) : null}

          <Button type="submit" variant="accent" size="sm" disabled={mutation.isPending}>
            <Play className="size-3.5" />
            {mutation.isPending ? t("risk.check.pending") : t("risk.check.submit")}
          </Button>
        </form>

        <div className="border-t border-border/60 pt-3">
          {mutation.isError ? (
            <p className="break-words text-[10px] leading-relaxed text-down">
              {t("risk.check.requestFailed")}
            </p>
          ) : mutation.data ? (
            <CheckResult result={mutation.data} />
          ) : (
            <p className="text-[10px] leading-relaxed text-faint">{t("risk.check.result.empty")}</p>
          )}
        </div>
      </div>
    </RiskPanel>
  );
}

/** Renders one check verdict: violations first, then the breaker escalation. */
function CheckResult({ result }: { result: RiskCheckResult }) {
  const { t } = useI18n();

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-[10px] uppercase tracking-[0.14em] text-faint">
          {t("risk.check.result.title")}
        </h3>
        <Badge variant={checkTone(result)} className="gap-1">
          {result.ok ? <ShieldCheck className="size-3" /> : <ShieldX className="size-3" />}
          {result.ok ? t("risk.check.result.ok") : t("risk.check.result.violated")}
        </Badge>
        {result.halted ? (
          <Badge variant="down" className="gap-1">
            <Zap className="size-3" />
            {t("risk.check.result.halted")}
          </Badge>
        ) : null}
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <div className="min-w-0">
          <h4 className="text-[10px] uppercase tracking-[0.14em] text-faint">
            {t("risk.check.result.violations")}
          </h4>
          {result.violations.length === 0 ? (
            <p className="mt-1.5 text-[10px] leading-relaxed text-faint">
              {t("risk.check.result.none")}
            </p>
          ) : (
            <ul className="mt-1.5 space-y-1">
              {result.violations.map((violation, index) => {
                const labelKey = violationKey(violation.code);
                const measures = violationMeasures(violation);
                return (
                  <li
                    key={`${violation.code}-${violation.symbol ?? violation.sector ?? index}`}
                    className="rounded-md border border-border/50 bg-panel/20 px-2.5 py-1.5"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={violationTone(violation.code)} className="shrink-0">
                        {labelKey ? t(labelKey) : violation.code}
                      </Badge>
                      {violation.symbol ? (
                        <span className="num text-[10px] text-muted">{violation.symbol}</span>
                      ) : null}
                      {violation.sector ? (
                        <span className="text-[10px] text-muted">{violation.sector}</span>
                      ) : null}
                    </div>
                    <p className="mt-1 break-words text-[10px] leading-relaxed text-muted">
                      {violation.message}
                    </p>
                    {measures ? (
                      <p className="num mt-0.5 text-[10px] text-faint">
                        {t("risk.check.result.value", {
                          value: percentOrDash(measures.value, 2),
                          limit: percentOrDash(measures.limit, 2),
                        })}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="min-w-0">
          <h4 className="text-[10px] uppercase tracking-[0.14em] text-faint">
            {t("risk.check.result.actions")}
          </h4>
          {result.actions.length === 0 ? (
            <p className="mt-1.5 text-[10px] leading-relaxed text-faint">
              {t("risk.check.result.actionsNone")}
            </p>
          ) : (
            <>
              <ul className="mt-1.5 space-y-1">
                {result.actions.map((action) => (
                  <li
                    key={action}
                    className={cn(
                      "flex items-center gap-2 rounded-md border border-border/50 bg-panel/20 px-2.5 py-1.5",
                      action === "liquidate" && "border-down/40",
                    )}
                  >
                    <Badge variant={actionTone(action)} className="shrink-0">
                      {t(actionKey(action))}
                    </Badge>
                    <span className="num text-[10px] text-muted">{action}</span>
                  </li>
                ))}
              </ul>
              {result.halted ? (
                <p className="mt-1.5 flex items-start gap-1.5 text-[10px] leading-relaxed text-warning">
                  <AlertTriangle className="mt-px size-3 shrink-0" aria-hidden />
                  <span className="min-w-0 break-words">{t("risk.check.action.haltedBody")}</span>
                </p>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
