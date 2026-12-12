import type { CapacitorConfig } from "@capacitor/cli";

/**
 * Mobile shell configuration.
 *
 * The app is server-rendered (cookies for locale, theme and auth), so the shell
 * loads the deployed URL instead of a static export. Point `EPOCH_WEB_URL` at the
 * deployment; leave it unset to target the Android emulator's host loopback.
 *
 * `webDir` must exist and contain an `index.html`, otherwise `cap add/sync`
 * aborts. It holds only a placeholder page (`web-dist/index.html`): the real UI
 * is the remote app. The directory is called `web-dist` and not `dist` because
 * the repository `.gitignore` ignores every `dist/` directory, which would drop
 * the placeholder from version control.
 */
const DEFAULT_WEB_URL = "http://10.0.2.2:3000";

const webUrl = process.env.EPOCH_WEB_URL ?? DEFAULT_WEB_URL;
const isHttps = webUrl.startsWith("https://");

/** Hostname of the configured deployment, used to build the navigation allowlist. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

const deploymentHost = hostOf(webUrl);
const DEV_HOSTS = ["localhost", "127.0.0.1", "10.0.2.2"];

// WebView navigation outside this list is handed to an external browser, so a
// login/API redirect to another host is dropped. Keep the deployment host first.
const allowNavigation = (deploymentHost ? [deploymentHost, ...DEV_HOSTS] : DEV_HOSTS).filter(
  (host, index, all) => all.indexOf(host) === index,
);

const config: CapacitorConfig = {
  appId: "dev.epoch.terminal",
  appName: "Epoch",
  webDir: "web-dist",
  server: {
    url: webUrl,
    // Only local development over http needs cleartext; an https deployment clears it.
    cleartext: !isHttps,
    allowNavigation,
  },
  android: {
    allowMixedContent: false,
    // Design tokens use `dvh`, `oklch()` and `env()`; older WebViews render them wrong.
    minWebViewVersion: 76,
  },
  plugins: {
    StatusBar: {
      style: "DARK",
      backgroundColor: "#101317",
    },
  },
};

export default config;
