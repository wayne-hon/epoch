import type { Metadata } from "next";
import { LedgerView } from "@/components/ledger/ledger-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return {
    title: dictionary["ledger.title"],
    description: dictionary["ledger.subtitle"],
  };
}

export default function Page() {
  return <LedgerView />;
}
