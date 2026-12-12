import type { Metadata } from "next";
import { AgentManageView } from "@/components/agent/agent-manage-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return { title: dictionary["agentManage.title"] };
}

export default function Page() {
  return <AgentManageView />;
}
