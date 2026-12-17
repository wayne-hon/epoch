import { Suspense } from "react";
import { KnowledgeView } from "@/components/knowledge/knowledge-view";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";
export async function generateMetadata() {
  return { title: getDictionary(await getServerLocale())["nav.knowledge"] };
}
export default function Page() {
  return (
    <Suspense>
      <KnowledgeView />
    </Suspense>
  );
}
