import { expect, test } from "@playwright/test";
import { pinPreferences } from "./support";

const API_URL = process.env.PLAYWRIGHT_API_URL ?? "http://localhost:4000";

test.beforeEach(async ({ context }) => {
  await pinPreferences(context);
});

test("a new account can sign up and gets a personal (empty) watchlist", async ({ page }) => {
  const email = `trader+${Date.now()}@epoch.dev`;
  const password = "epoch-demo-123";

  await page.goto("/signup");
  await page.getByLabel("Name").fill("Test Trader");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: /Create account/ }).click();

  await expect(page).toHaveURL("/", { timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Account menu" })).toBeVisible();

  const session = await page.request.get(`${API_URL}/api/auth/get-session`);
  expect(session.ok()).toBeTruthy();
  const sessionBody = (await session.json()) as { user: { email: string } };
  expect(sessionBody.user.email).toBe(email);

  const watchlists = await page.request.get(`${API_URL}/api/v1/watchlists`);
  expect(watchlists.ok()).toBeTruthy();
  const body = (await watchlists.json()) as { scope: string; watchlists: unknown[] };
  expect(body.scope).toBe("user");
  expect(body.watchlists).toHaveLength(0);
});
