import type { Metadata } from "next";
import { DailyView } from "@/components/daily/daily-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["daily.title"],
    description: dictionary["daily.subtitle"],
  };
}

export default function Page() {
  return <DailyView />;
}
