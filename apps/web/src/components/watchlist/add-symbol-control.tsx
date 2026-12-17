"use client";
import { useQuery } from "@tanstack/react-query";
import { Plus, Star, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { instrumentsQuery, watchlistsQuery } from "@/lib/queries";
import {
  createLocalGroup,
  moveWatchlistSymbol,
  resolveWatchlistGroups,
  type WatchlistGroup,
} from "./model";
import { useLocalWatchlist } from "./use-local-watchlist";
export function SymbolWatchlist({ symbol }: { symbol: string }) {
  const local = useLocalWatchlist();
  const query = useQuery(watchlistsQuery);
  const groups = resolveWatchlistGroups(query.data?.watchlists ?? [], local.state);
  return (
    <AddSymbolControl
      key={symbol}
      symbol={symbol}
      local={local}
      groups={groups}
      pending={query.isPending}
    />
  );
}
export function AddSymbolControl({
  symbol,
  groups,
  local,
  pending,
  onAdded,
}: {
  symbol?: string;
  groups: readonly WatchlistGroup[];
  local: ReturnType<typeof useLocalWatchlist>;
  pending: boolean;
  onAdded?: (id: string) => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState("");
  const [term, setTerm] = useState("");
  const [target, setTarget] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setTerm(text.trim()), 180);
    return () => clearTimeout(timer);
  }, [text]);
  const search = useQuery({
    ...instrumentsQuery({ market: "all", q: term, limit: 8 }),
    enabled: !symbol && !!term,
  });
  const membership = (code: string) => groups.find((g) => g.symbols.includes(code));
  const current = symbol ? membership(symbol) : undefined;
  const destination =
    groups.find((g) => g.id === target) ?? groups.find((g) => g.source === "local") ?? groups[0];
  const label = symbol ? t(current ? "watchlist.added" : "watchlist.join") : t("watchlist.add");
  function add(code: string) {
    if (membership(code)) return;
    const next = destination ? local.state : createLocalGroup(local.state, t("watchlist.default"));
    const id = destination?.id ?? next.created.at(-1)?.id;
    if (!id) return;
    local.setState(moveWatchlistSymbol(next, code, id));
    onAdded?.(id);
    dialog.current?.close();
  }
  return (
    <>
      <button
        type="button"
        disabled={pending || !local.hydrated}
        onClick={() => {
          setTarget("");
          dialog.current?.showModal();
        }}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-accent/50 bg-accent/10 px-2.5 py-1.5 text-xs font-medium text-accent hover:bg-accent/20 disabled:opacity-60"
      >
        {symbol ? (
          <Star aria-hidden className="size-3.5" fill={current ? "currentColor" : "none"} />
        ) : (
          <Plus aria-hidden className="size-3.5" />
        )}
        {label}
      </button>
      <dialog
        ref={dialog}
        aria-label={label}
        onClose={() => {
          setText("");
          setTerm("");
        }}
        className="fixed inset-0 m-auto w-96 max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-background p-4 text-foreground shadow-xl backdrop:bg-black/50"
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">
            {label} {symbol}
          </h2>
          <button
            type="button"
            aria-label={t("watchlist.group.cancel")}
            onClick={() => dialog.current?.close()}
          >
            <X className="size-4" />
          </button>
        </div>
        {current && symbol ? (
          <>
            <p className="break-words text-xs">
              {groups
                .filter((g) => g.symbols.includes(symbol))
                .map((g) => g.name)
                .join(" · ")}
            </p>
            <button
              type="button"
              className="mt-4 w-full rounded border border-border p-2 text-xs text-warning"
              onClick={() => {
                local.setState(moveWatchlistSymbol(local.state, symbol, null));
                dialog.current?.close();
              }}
            >
              {t("watchlist.row.moveOut")}
            </button>
          </>
        ) : (
          <>
            {!symbol && (
              <input
                type="search"
                aria-label={t("common.searchSymbols")}
                placeholder={t("common.searchSymbols")}
                value={text}
                onChange={(e) => setText(e.target.value)}
                className="mb-3 w-full rounded border border-border bg-surface p-2 text-sm focus:border-accent"
              />
            )}
            <label className="flex items-center gap-2 text-xs text-muted">
              {t("watchlist.target")}
              <select
                className="min-w-0 flex-1 rounded border border-border bg-surface p-2 text-foreground"
                value={destination?.id ?? ""}
                onChange={(e) => setTarget(e.target.value)}
              >
                {!groups.length && <option value="">{t("watchlist.default")}</option>}
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </label>
            {symbol ? (
              <button
                type="button"
                className="mt-3 w-full rounded bg-accent/15 p-2 text-xs font-medium text-accent"
                onClick={() => add(symbol)}
              >
                {t("watchlist.join")}
              </button>
            ) : text.trim() ? (
              <div className="mt-2 max-h-[40vh] overflow-y-auto text-xs" aria-live="polite">
                {term !== text.trim() || search.isPending ? (
                  "…"
                ) : search.isError ? (
                  <button type="button" onClick={() => void search.refetch()}>
                    {t("watchlist.refresh")}
                  </button>
                ) : search.data.instruments.length === 0 ? (
                  t("markets.empty")
                ) : (
                  search.data.instruments.map((row) => {
                    const member = membership(row.symbol);
                    return (
                      <button
                        type="button"
                        key={row.symbol}
                        disabled={!!member}
                        onClick={() => add(row.symbol)}
                        className="flex w-full items-center gap-2 border-b border-border/50 py-3 text-left hover:bg-panel disabled:opacity-60"
                      >
                        <span className="num">{row.symbol}</span>
                        <span className="truncate">{row.name}</span>
                        <span className="ml-auto shrink-0 text-accent">
                          {t(member ? "watchlist.added" : "watchlist.join")}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            ) : null}
          </>
        )}
        <p className="mt-3 text-[11px] text-faint">{t("watchlist.localNote")}</p>
      </dialog>
    </>
  );
}
