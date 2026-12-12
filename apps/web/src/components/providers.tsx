"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { AgentDockProvider } from "@/components/agent/agent-dock";
import { I18nProvider, type Locale } from "@/lib/i18n";
import { type ThemePreference, ThemeProvider } from "@/lib/theme";

export function Providers({
  children,
  initialLocale,
  initialTheme,
}: {
  children: ReactNode;
  initialLocale: Locale;
  initialTheme: ThemePreference;
}) {
  // One client per browser session, created lazily so the server never shares
  // cache between requests.
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 20_000,
            refetchOnWindowFocus: false,
            retry: 1,
          },
        },
      }),
  );

  return (
    <ThemeProvider initialTheme={initialTheme}>
      <I18nProvider initialLocale={initialLocale}>
        <QueryClientProvider client={queryClient}>
          <AgentDockProvider>{children}</AgentDockProvider>
        </QueryClientProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}
