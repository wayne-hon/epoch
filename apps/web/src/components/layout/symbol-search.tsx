"use client";

import { formatPercent, formatPrice } from "@epoch/core";
import { cn } from "@epoch/ui";
import { useQuery } from "@tanstack/react-query";
import { Search, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { instrumentsQuery } from "@/lib/queries";

export function SymbolSearch() {
  const router = useRouter();
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), 160);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        inputRef.current?.focus();
        setOpen(true);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    function onPointerDown(event: MouseEvent) {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    }
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, []);

  const { data, isFetching } = useQuery({
    ...instrumentsQuery({ q: debounced, limit: 8, market: "all" }),
    enabled: debounced.length > 0,
  });

  const results = useMemo(() => data?.instruments ?? [], [data]);

  function go(symbol: string) {
    setOpen(false);
    setQuery("");
    setDebounced("");
    router.push(`/symbols/${symbol}`);
  }

  return (
    <div ref={containerRef} className="relative min-w-0">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setOpen(true);
            setActive(0);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setOpen(false);
              inputRef.current?.blur();
            }
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setActive((current) => Math.min(current + 1, Math.max(results.length - 1, 0)));
            }
            if (event.key === "ArrowUp") {
              event.preventDefault();
              setActive((current) => Math.max(current - 1, 0));
            }
            if (event.key === "Enter") {
              const hit = results[active] ?? results[0];
              if (hit) go(hit.symbol);
            }
          }}
          placeholder={t("common.searchSymbols")}
          aria-label={t("common.searchSymbols")}
          className="h-8 w-28 max-w-full rounded-md border border-border/80 bg-background/60 pl-8 pr-7 text-xs text-foreground outline-none transition-all placeholder:text-faint focus:w-40 focus:border-accent/50 focus:ring-2 focus:ring-accent/15 sm:w-52 sm:focus:w-64"
        />
        {query ? (
          <button
            type="button"
            aria-label={t("common.clearSearch")}
            onClick={() => {
              setQuery("");
              setDebounced("");
              inputRef.current?.focus();
            }}
            className="absolute right-2 top-1/2 -translate-y-1/2 text-faint transition-colors hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        ) : (
          <kbd className="pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 rounded border border-border/80 px-1 font-mono text-[9px] text-faint sm:block">
            ⌘K
          </kbd>
        )}
      </div>

      {open && debounced.length > 0 ? (
        <div className="absolute -left-10 top-full z-50 mt-2 w-72 max-w-[calc(100vw-2rem)] sm:right-0 sm:left-auto overflow-hidden rounded-lg border border-border bg-surface shadow-2xl shadow-black/40">
          {isFetching && results.length === 0 ? (
            <div className="px-3 py-3 text-xs text-faint">{t("common.searching")}</div>
          ) : results.length === 0 ? (
            <div className="px-3 py-3 text-xs text-faint">
              {t("common.noResults", { query: debounced })}
            </div>
          ) : (
            <ul className="max-h-80 overflow-y-auto py-1">
              {results.map((instrument, index) => {
                const positive = instrument.quote.changePercent >= 0;
                return (
                  <li key={instrument.symbol}>
                    <button
                      type="button"
                      onMouseEnter={() => setActive(index)}
                      onClick={() => go(instrument.symbol)}
                      className={cn(
                        "flex w-full items-center justify-between gap-3 px-3 py-2 text-left transition-colors",
                        index === active ? "bg-panel/70" : "hover:bg-panel/40",
                      )}
                    >
                      <span className="min-w-0">
                        <span className="block text-xs font-medium text-foreground">
                          {instrument.symbol}
                        </span>
                        <span className="block truncate text-[11px] text-faint">
                          {instrument.name}
                        </span>
                      </span>
                      <span className="text-right">
                        <span className="num block text-[11px] text-foreground">
                          {formatPrice(instrument.quote.price, instrument.currency)}
                        </span>
                        <span
                          className={`num block text-[10px] ${positive ? "text-up" : "text-down"}`}
                        >
                          {formatPercent(instrument.quote.changePercent)}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="border-t border-border/70 px-3 py-1.5 text-[10px] text-faint">
            {t("common.searchHint")}
          </div>
        </div>
      ) : null}
    </div>
  );
}
