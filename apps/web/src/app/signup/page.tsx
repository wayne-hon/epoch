import type { Metadata } from "next";
import { AuthForm } from "@/components/auth/auth-form";
import { getDictionary } from "@/lib/i18n/dictionary";
import { getServerLocale } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const dictionary = getDictionary(await getServerLocale());
  return { title: dictionary["auth.createAccount"] };
}

export default function Page() {
  return <AuthForm mode="signup" />;
}
