import type { Metadata } from "next";
import { ConfigView } from "@/components/system/config-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["system.config.title"],
    description: dictionary["system.config.subtitle"],
  };
}

export default function Page() {
  return <ConfigView />;
}
