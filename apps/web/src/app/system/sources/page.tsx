import type { Metadata } from "next";
import { SourcesView } from "@/components/system/sources-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["sources.title"],
    description: dictionary["sources.subtitle"],
  };
}

export default function Page() {
  return <SourcesView />;
}
