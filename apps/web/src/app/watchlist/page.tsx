import type { Metadata } from "next";
import { WatchlistView } from "@/components/watchlist/watchlist-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["watchlist.title"],
    description: dictionary["watchlist.subtitle"],
  };
}

export default function Page() {
  return <WatchlistView />;
}
