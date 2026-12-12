import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { SiteFooter } from "@/components/layout/site-footer";
import { SiteHeader } from "@/components/layout/site-header";
import { Providers } from "@/components/providers";
import { getDictionary } from "@/lib/i18n/dictionary";
import { localeTag } from "@/lib/i18n/labels";
import { getServerLocale } from "@/lib/i18n/server";
import { platformInitScript } from "@/lib/platform";
import { themeInitScript } from "@/lib/theme/config";
import { getServerTheme } from "@/lib/theme/server";
import "./globals.css";

/** `--color-background` from globals.css, converted for the mobile browser chrome. */
const themeColors = { light: "#f9fafc", dark: "#070a0f" } as const;

export async function generateViewport(): Promise<Viewport> {
  const theme = await getServerTheme();
  return {
    width: "device-width",
    initialScale: 1,
    viewportFit: "cover",
    // The theme is cookie-driven, so a single color cannot follow it; "system"
    // lets the browser pick the same scheme `themeInitScript` resolves to.
    themeColor:
      theme === "system"
        ? [
            { media: "(prefers-color-scheme: light)", color: themeColors.light },
            { media: "(prefers-color-scheme: dark)", color: themeColors.dark },
          ]
        : themeColors[theme],
  };
}

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getServerLocale();
  const dictionary = getDictionary(locale);
  return {
    title: {
      default: dictionary["meta.title"],
      template: "%s · Epoch",
    },
    description: dictionary["meta.description"],
    applicationName: "Epoch",
  };
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const [locale, theme] = await Promise.all([getServerLocale(), getServerTheme()]);
  const initialTheme = theme === "system" ? undefined : theme;

  return (
    <html
      lang={localeTag(locale)}
      data-theme={initialTheme}
      suppressHydrationWarning
      className={`${GeistSans.variable} ${GeistMono.variable}`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body
        className="min-h-dvh"
        data-platform="web"
        // The inline script below rewrites `data-platform` before paint, so the
        // DOM attribute legitimately differs from the deterministic SSR default.
        suppressHydrationWarning
      >
        <script dangerouslySetInnerHTML={{ __html: platformInitScript }} />
        <Providers initialLocale={locale} initialTheme={theme}>
          <div className="flex min-h-dvh flex-col">
            <SiteHeader />
            <main className="flex-1">{children}</main>
            <SiteFooter />
          </div>
        </Providers>
      </body>
    </html>
  );
}
