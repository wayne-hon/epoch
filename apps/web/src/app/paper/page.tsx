import type { Metadata } from "next";
import { PaperView } from "@/components/paper/paper-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["paper.title"],
    description: dictionary["paper.subtitle"],
  };
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ account?: string | string[] }>;
}) {
  const params = await searchParams;
  const account = typeof params.account === "string" ? params.account : undefined;
  return <PaperView initialAccountId={account} />;
}
