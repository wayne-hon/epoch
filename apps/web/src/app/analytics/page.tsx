import type { Metadata } from "next";
import { AnalyticsView } from "@/components/analytics/analytics-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["analytics.title"],
    description: dictionary["analytics.subtitle"],
  };
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ account?: string | string[] }>;
}) {
  const params = await searchParams;
  const account = typeof params.account === "string" ? params.account : undefined;
  return <AnalyticsView initialAccountId={account} />;
}
