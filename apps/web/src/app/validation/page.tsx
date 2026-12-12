import type { Metadata } from "next";
import { ValidationView } from "@/components/research/validation-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["validation.title"],
    description: dictionary["validation.subtitle"],
  };
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ symbol?: string | string[] }>;
}) {
  const params = await searchParams;
  const symbol = typeof params.symbol === "string" ? params.symbol : undefined;
  return <ValidationView initialSymbol={symbol} />;
}
