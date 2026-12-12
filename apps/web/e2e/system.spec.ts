import { expect, test } from "@playwright/test";
import { pinPreferences } from "./support";

test.beforeEach(async ({ context }) => {
  await pinPreferences(context);
});

test.describe("system pages", () => {
  test("loads the system config for a signed-in operator", async ({ page }) => {
    const email = `system-config+${Date.now()}@epoch.dev`;
    await page.goto("/signup");
    await page.getByLabel("Name").fill("Config Tester");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("epoch-demo-123");
    await page.getByRole("button", { name: /Create account/ }).click();
    await expect(page).toHaveURL("/", { timeout: 15_000 });

    const responsePromise = page.waitForResponse(
      (response) =>
        response.url().includes("/api/v1/system/config") && response.request().method() === "GET",
    );
    await page.goto("/system/config");
    const response = await responsePromise;
    // Regression: the operator guard was added server-side, and these calls are
    // cross-origin (:3000 → :4000), so the browser must send the session cookie.
    expect(response.status()).toBe(200);
    await expect(page.getByRole("heading", { name: "System config" })).toBeVisible();
    await expect(page.getByText("Could not read the configuration")).toHaveCount(0);
  });
});
