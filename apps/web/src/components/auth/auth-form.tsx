"use client";

import { Button, Card, Input, Label } from "@epoch/ui";
import { ArrowRight, Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";
import { ApiErrorDetails } from "@/components/ui/api-error-text";
import { type LocalizedApiError, localizeApiError } from "@/lib/api-error";
import { authClient } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";

export function AuthForm({ mode }: { mode: "login" | "signup" }) {
  const router = useRouter();
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authError, setAuthError] = useState<LocalizedApiError | null>(null);
  const [pending, setPending] = useState(false);

  const isSignup = mode === "signup";

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setAuthError(null);

    const response = isSignup
      ? await authClient.signUp.email({ email, password, name })
      : await authClient.signIn.email({ email, password });

    setPending(false);

    if (response.error) {
      const localized = localizeApiError(response.error, t);
      // "Please sign in" would be nonsense on the sign-in page itself: a refused
      // credential keeps the auth-specific sentence, with the provider's reason
      // folded underneath. A transport failure keeps its own copy.
      setAuthError(
        localized.code === "NETWORK" || localized.code === "TIMEOUT"
          ? localized
          : { ...localized, message: t("auth.failed") },
      );
      return;
    }

    router.push("/");
    router.refresh();
  }

  return (
    <div className="page-shell flex min-h-[72vh] items-center justify-center py-12">
      <div className="w-full max-w-sm">
        <div className="mb-6 text-center">
          <div className="mx-auto grid size-10 place-items-center rounded-xl border border-border bg-panel/70">
            <svg viewBox="0 0 24 24" className="size-5" aria-hidden="true">
              <path
                d="M5 19V9.5M11 19V5M17 19v-6.5"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                className="text-foreground/80"
              />
              <circle cx="17" cy="9.5" r="2" className="fill-accent" />
            </svg>
          </div>
          <h1 className="mt-4 text-xl font-semibold tracking-tight text-foreground">
            {isSignup ? t("auth.signup.title") : t("auth.login.title")}
          </h1>
          <p className="mt-1.5 text-xs text-muted">
            {isSignup ? t("auth.signup.subtitle") : t("auth.login.subtitle")}
          </p>
        </div>

        <Card className="p-6">
          <form onSubmit={onSubmit} className="space-y-4">
            {isSignup ? (
              <div>
                <Label htmlFor="name">{t("auth.name")}</Label>
                <Input
                  id="name"
                  autoComplete="name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t("auth.namePlaceholder")}
                  required
                />
              </div>
            ) : null}
            <div>
              <Label htmlFor="email">{t("auth.email")}</Label>
              <Input
                id="email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder={t("auth.emailPlaceholder")}
                required
              />
            </div>
            <div>
              <Label htmlFor="password">{t("auth.password")}</Label>
              <Input
                id="password"
                type="password"
                autoComplete={isSignup ? "new-password" : "current-password"}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder={t("auth.passwordPlaceholder")}
                minLength={8}
                required
              />
            </div>

            {authError ? (
              <div className="rounded-md border border-down/25 bg-down/10 px-3 py-2 text-xs text-down">
                <p>{authError.message}</p>
                <ApiErrorDetails details={authError.details} className="text-left" />
              </div>
            ) : null}

            <Button type="submit" variant="accent" className="w-full" disabled={pending}>
              {pending ? <Loader2 className="size-4 animate-spin" /> : null}
              {isSignup ? t("auth.createAccount") : t("auth.signIn")}
              {!pending ? <ArrowRight className="size-3.5" /> : null}
            </Button>
          </form>

          <p className="mt-5 text-center text-xs text-muted">
            {isSignup ? t("auth.haveAccount") : t("auth.newToEpoch")}{" "}
            <Link
              href={isSignup ? "/login" : "/signup"}
              className="font-medium text-accent transition-colors hover:text-accent/80"
            >
              {isSignup ? t("auth.signIn") : t("auth.createOne")}
            </Link>
          </p>
        </Card>

        <p className="mt-4 text-center text-[11px] leading-relaxed text-faint">
          {t("auth.localNote")}
        </p>
      </div>
    </div>
  );
}
