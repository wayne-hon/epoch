import type { Metadata } from "next";
import { DashboardView } from "@/components/dashboard/dashboard-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["nav.overview"],
    description: dictionary["meta.description"],
  };
}

export default async function Page() {
  // The client owns polling, parsing and the pools/boards fallback.
  return <DashboardView />;
}
