import type { Metadata } from "next";
import { SymbolView } from "@/components/symbol/symbol-view";

type PageProps = { params: Promise<{ symbol: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { symbol } = await params;
  const normalized = decodeURIComponent(symbol).toUpperCase();
  return {
    title: normalized,
    description: `${normalized} · Epoch`,
  };
}

export default async function Page({ params }: PageProps) {
  const { symbol } = await params;
  return <SymbolView symbol={decodeURIComponent(symbol).toUpperCase()} />;
}
