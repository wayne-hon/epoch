import type { Metadata } from "next";
import { WorkbenchShell } from "@/components/workbench/workbench-shell";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["workbench.title"],
    description: dictionary["workbench.subtitle"],
  };
}

export default function Page() {
  return <WorkbenchShell />;
}
