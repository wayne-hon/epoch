import type { Metadata } from "next";
import { BacktestView } from "@/components/research/backtest-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["research.title"],
    description: dictionary["research.subtitle"],
  };
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ symbol?: string | string[] }>;
}) {
  const params = await searchParams;
  const symbol = typeof params.symbol === "string" ? params.symbol : undefined;
  return <BacktestView initialSymbol={symbol} />;
}
