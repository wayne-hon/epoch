const PRICE_FORMATTER = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const SMALL_PRICE_FORMATTER = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 4,
  maximumFractionDigits: 4,
});

const COMPACT_FORMATTER = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

const CURRENCY_SIGNS: Record<string, string> = {
  USD: "$",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
  CNY: "¥",
  HKD: "HK$",
  KRW: "₩",
};

export function currencySign(currency: string): string {
  return CURRENCY_SIGNS[currency] ?? `${currency} `;
}

export function formatPrice(value: number, currency = "USD"): string {
  const formatter = Math.abs(value) < 1 ? SMALL_PRICE_FORMATTER : PRICE_FORMATTER;
  return `${currencySign(currency)}${formatter.format(value)}`;
}

export function formatNumber(value: number, maximumFractionDigits = 2): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits }).format(value);
}

export function formatCompact(value: number, currency?: string): string {
  const prefix = currency ? currencySign(currency) : "";
  return `${prefix}${COMPACT_FORMATTER.format(value)}`;
}

/** Formats a ratio (0.0123) as a signed percentage. */
export function formatPercent(value: number, digits = 2): string {
  const sign = value > 0 ? "+" : "";
  return `${sign}${(value * 100).toFixed(digits)}%`;
}

export function formatSigned(value: number, digits = 2): string {
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(digits)}`;
}

export function formatVolume(value: number): string {
  if (value === 0) return "—";
  return COMPACT_FORMATTER.format(value);
}

export function formatIsoDate(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(iso));
}

export function formatIsoDateTime(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
    timeZoneName: "short",
  }).format(new Date(iso));
}
