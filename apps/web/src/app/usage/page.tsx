import type { Metadata } from "next";
import { UsageView } from "@/components/usage/usage-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["usage.title"],
    description: dictionary["usage.subtitle"],
  };
}

export default function Page() {
  return <UsageView />;
}
