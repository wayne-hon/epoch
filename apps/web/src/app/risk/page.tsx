import type { Metadata } from "next";
import { RiskView } from "@/components/risk/risk-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["risk.title"],
    description: dictionary["risk.subtitle"],
  };
}

export default function Page() {
  return <RiskView />;
}
