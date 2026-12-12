import type { Metadata } from "next";
import { AgentView } from "@/components/agent/agent-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["agent.title"],
    description: dictionary["agent.subtitle"],
  };
}

export default function Page() {
  return <AgentView />;
}
