/**
 * Cross-platform capabilities.
 *
 * One codebase, three shells (Web / Tauri desktop / Capacitor mobile). Business
 * code asks for *capabilities*, never for the platform name, so a new shell can
 * enable a feature without another `if (isAndroid)` branch (see docs/design/platforms.md).
 *
 * SSR safety: every browser access sits behind a `typeof window` guard, so the
 * server always resolves the web profile and this module never throws while
 * being imported by a Server Component.
 *
 * Snapshots are taken at module evaluation on purpose: native bridges
 * (`window.__TAURI__`, `window.Capacitor`) are injected before application
 * bundles run. Do not branch JSX on these values during SSR — server and client
 * would disagree — read them in effects or event handlers instead.
 */

export const platforms = ["web", "desktop", "android", "ios"] as const;
export type Platform = (typeof platforms)[number];

export interface Capabilities {
  readonly platform: Platform;
  readonly isNative: boolean;
  /** Native share sheet (Capacitor Share) or the Web Share API. */
  readonly hasShare: boolean;
  /** Can hand a file to the OS (download, save dialog or share sheet). */
  readonly hasFileExport: boolean;
  /** System notification API is reachable from the shell. */
  readonly hasNotifications: boolean;
}

export interface SafeArea {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

interface CapacitorBridge {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
}

interface TauriBridge {
  // Global plugins injected by `app.withGlobalTauri`. They only exist when the
  // matching Rust plugin is installed, which makes them honest feature probes.
  dialog?: unknown;
  fs?: unknown;
  notification?: unknown;
}

declare global {
  interface Window {
    /** Tauri 2 global API (`app.withGlobalTauri: true`). */
    __TAURI__?: TauriBridge;
    /** Capacitor bridge, present only when a native shell loads the page. */
    Capacitor?: CapacitorBridge;
  }
}

function inBrowser(): boolean {
  return typeof window !== "undefined";
}

function detectPlatform(): Platform {
  if (!inBrowser()) return "web";
  if (window.__TAURI__) return "desktop";

  const capacitor = window.Capacitor;
  if (capacitor?.isNativePlatform?.()) {
    switch (capacitor.getPlatform?.()) {
      case "ios":
        return "ios";
      case "android":
        return "android";
      case "desktop":
      case "electron":
        return "desktop";
      default:
        break;
    }
  }

  // Plain browser: keep the platform useful for safe-area / back-gesture UX.
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/android/i.test(ua)) return "android";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  return "web";
}

function detectIsNative(): boolean {
  if (!inBrowser()) return false;
  if (window.__TAURI__) return true;
  return window.Capacitor?.isNativePlatform?.() === true;
}

function detectShare(platform: Platform, isNative: boolean): boolean {
  if (platform === "desktop") return false;
  // The mobile shell ships @capacitor/share; browsers fall back to Web Share.
  if (platform === "android" || platform === "ios") {
    if (isNative) return true;
  }
  return typeof navigator !== "undefined" && typeof navigator.share === "function";
}

function detectFileExport(platform: Platform): boolean {
  if (!inBrowser()) return false;
  if (window.__TAURI__) {
    // Desktop export needs the dialog/fs plugin; until it is installed the shell
    // cannot write a file, so the capability stays false (honest detection).
    return Boolean(window.__TAURI__.dialog || window.__TAURI__.fs);
  }
  if (window.Capacitor?.isNativePlatform?.()) {
    // Mobile "export" is the share sheet (save to Files / send to another app).
    return platform === "android" || platform === "ios";
  }
  // Browsers always have Blob + <a download>; File System Access is a bonus.
  return true;
}

function detectNotifications(platform: Platform): boolean {
  if (!inBrowser()) return false;
  if (window.__TAURI__) return Boolean(window.__TAURI__.notification);
  // Capacitor notifications (local or FCM) are not wired into the shell yet.
  if (platform === "android" || platform === "ios") return false;
  return typeof Notification !== "undefined";
}

function detectCapabilities(): Capabilities {
  const platform = detectPlatform();
  const isNative = detectIsNative();
  return Object.freeze({
    platform,
    isNative,
    hasShare: detectShare(platform, isNative),
    hasFileExport: detectFileExport(platform),
    hasNotifications: detectNotifications(platform),
  });
}

/** Web profile on the server, detected profile in the browser. */
export const capabilities: Capabilities = detectCapabilities();

const SAFE_AREA_VARS = {
  top: "--safe-top",
  right: "--safe-right",
  bottom: "--safe-bottom",
  left: "--safe-left",
} as const;

function toPx(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Reads the CSS safe-area tokens (`--safe-*`, backed by `env(safe-area-inset-*)`).
 * Returns zeros on the server and on devices without a safe area.
 */
export function safeArea(): SafeArea {
  if (!inBrowser() || typeof document === "undefined") {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  const styles = window.getComputedStyle(document.documentElement);
  return {
    top: toPx(styles.getPropertyValue(SAFE_AREA_VARS.top)),
    right: toPx(styles.getPropertyValue(SAFE_AREA_VARS.right)),
    bottom: toPx(styles.getPropertyValue(SAFE_AREA_VARS.bottom)),
    left: toPx(styles.getPropertyValue(SAFE_AREA_VARS.left)),
  };
}

/** True on phones/tablets (native shell or mobile browser). */
export function isMobile(): boolean {
  return capabilities.platform === "android" || capabilities.platform === "ios";
}

/**
 * Back navigation for mobile shells.
 *
 * Prefers the WebView history (Android back button / iOS edge swipe both land
 * there); the caller can pass `fallback` for the "cold start" case where there
 * is no entry to pop. Desktop and web navigate normally, so it returns false.
 */
export function goBack(fallback?: () => void): boolean {
  if (!inBrowser() || !isMobile()) return false;
  if (window.history.length > 1) {
    window.history.back();
    return true;
  }
  fallback?.();
  return false;
}

/**
 * Inline script placed as the first child of <body>.
 *
 * SSR renders `data-platform="web"` (a deterministic default); this runs before
 * the first paint and before hydration, so the real shell is known immediately
 * and no layout shifts. The value is written to <html> (safe: that element
 * carries `suppressHydrationWarning`) and to <body>.
 *
 * Keep the detection rules in sync with `detectPlatform()` above.
 */
export const platformInitScript = `(function(){try{var w=window,d=w.document,u=w.navigator.userAgent||"",c=w.Capacitor,p="web";if(w.__TAURI__){p="desktop";}else if(c&&typeof c.isNativePlatform==="function"&&c.isNativePlatform()){p=typeof c.getPlatform==="function"&&c.getPlatform()==="ios"?"ios":"android";}else if(/android/i.test(u)){p="android";}else if(/iphone|ipad|ipod/i.test(u)){p="ios";}var a=function(){try{if(d.documentElement)d.documentElement.dataset.platform=p;if(d.body)d.body.dataset.platform=p;}catch(e){}};a();d.addEventListener("DOMContentLoaded",a);w.addEventListener("load",a);}catch(e){}})();`;
