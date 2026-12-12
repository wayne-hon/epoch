import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end smoke suite.
 *
 * By default it drives a bundled Chromium: `pnpm exec playwright install chromium`.
 * On a machine that already has Edge, set
 *   PLAYWRIGHT_CHANNEL=msedge
 * to reuse the installed browser without downloading one.
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  /**
   * One worker: the specs share a single dev API and database, so parallel files
   * race on auth cookies and seeded state (observed as one random failure per
   * run). Serial execution is slower but deterministic; real isolation would
   * need a per-worker database, tracked as future work.
   */
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3000",
    channel: (process.env.PLAYWRIGHT_CHANNEL as "msedge" | "chrome" | undefined) ?? undefined,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: process.env.PLAYWRIGHT_BASE_URL
    ? undefined
    : [
        {
          command: "pnpm --filter @epoch/api start",
          url: "http://localhost:4000/health",
          reuseExistingServer: true,
          timeout: 120_000,
        },
        {
          command: "pnpm --filter @epoch/web dev",
          url: "http://localhost:3000",
          reuseExistingServer: true,
          timeout: 120_000,
        },
      ],
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
