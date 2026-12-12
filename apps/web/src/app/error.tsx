"use client";

import { Button } from "@epoch/ui";
import { RotateCcw } from "lucide-react";
import { useEffect } from "react";
import { useI18n } from "@/lib/i18n";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const { t } = useI18n();

  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div className="page-shell flex min-h-[60vh] flex-col items-center justify-center py-20 text-center">
      <span className="font-mono text-[11px] uppercase tracking-[0.2em] text-down">
        {t("error.eyebrow")}
      </span>
      <h1 className="mt-3 text-2xl font-semibold tracking-tight text-foreground">
        {t("error.title")}
      </h1>
      <p className="mt-2 max-w-sm text-sm text-muted">{error.message || t("error.body")}</p>
      <Button variant="outline" size="sm" className="mt-6" onClick={reset}>
        <RotateCcw className="size-3.5" /> {t("error.retry")}
      </Button>
    </div>
  );
}
