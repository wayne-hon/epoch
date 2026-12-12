"use client";

import { buttonVariants, cn } from "@epoch/ui";
import { LogOut, Settings2, UserRound } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { authClient } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";

export function UserMenu() {
  const router = useRouter();
  const { t } = useI18n();
  const { data: session, isPending } = authClient.useSession();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function onPointerDown(event: MouseEvent) {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    }
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, []);

  if (isPending) {
    return <div className="size-8 animate-pulse rounded-full border border-border bg-panel" />;
  }

  if (!session) {
    return (
      <Link href="/login" className={cn(buttonVariants({ variant: "outline", size: "sm" }), "h-8")}>
        {t("common.signIn")}
      </Link>
    );
  }

  const initials = (session.user.name || session.user.email)
    .split(/\s+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="grid size-8 place-items-center rounded-full border border-border bg-panel text-[11px] font-medium text-foreground transition-colors hover:border-accent/40"
        aria-label={t("common.accountMenu")}
      >
        {initials || <UserRound className="size-4" />}
      </button>

      {open ? (
        <div className="absolute right-0 top-full z-50 mt-2 w-60 overflow-hidden rounded-lg border border-border bg-surface p-1 shadow-2xl shadow-black/40">
          <div className="px-2.5 py-2">
            <p className="truncate text-xs font-medium text-foreground">{session.user.name}</p>
            <p className="truncate text-[11px] text-faint">{session.user.email}</p>
          </div>
          <div className="my-1 h-px bg-border/70" />
          <Link
            href="/research"
            onClick={() => setOpen(false)}
            className="flex items-center gap-2 rounded-md px-2.5 py-2 text-xs text-muted transition-colors hover:bg-panel hover:text-foreground"
          >
            <Settings2 className="size-3.5" /> {t("common.researchWorkbench")}
          </Link>
          <button
            type="button"
            onClick={async () => {
              await authClient.signOut();
              setOpen(false);
              router.refresh();
            }}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs text-muted transition-colors hover:bg-panel hover:text-foreground"
          >
            <LogOut className="size-3.5" /> {t("common.signOut")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
