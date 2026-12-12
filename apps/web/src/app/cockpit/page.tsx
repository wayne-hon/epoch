import type { Metadata } from "next";
import { CockpitShell } from "@/components/cockpit/cockpit-shell";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["cockpit.title"],
    description: dictionary["cockpit.subtitle"],
  };
}

export default function Page() {
  return <CockpitShell />;
}
