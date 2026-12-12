import type { Metadata } from "next";
import { AutomationsView } from "@/components/agent/automations-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return { title: dictionary["agent.automations.title"] };
}

export default function Page() {
  return <AutomationsView />;
}
