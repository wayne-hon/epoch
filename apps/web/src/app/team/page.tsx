import type { Metadata } from "next";
import { TeamView } from "@/components/team/team-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["team.title"],
    description: dictionary["team.subtitle"],
  };
}

export default function Page() {
  return <TeamView />;
}
