import type { Metadata } from "next";
import { MarketsView } from "@/components/markets/markets-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["markets.title"],
    description: dictionary["markets.subtitle"],
  };
}

export default function Page() {
  return <MarketsView />;
}
