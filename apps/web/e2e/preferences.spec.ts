import { expect, test } from "@playwright/test";
import { pinPreferences } from "./support";

/**
 * Locale and theme are cookie-backed so the server can render the right shell on
 * the very first paint. These tests verify both the switch and the persistence
 * across reloads.
 */
test.describe("preferences", () => {
  test("defaults to Chinese and switches to English", async ({ context, page }) => {
    await pinPreferences(context, { locale: "zh", theme: "dark" });
    await page.goto("/");

    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.getByRole("heading", { name: "市场", level: 1 })).toBeVisible();
    await expect(page.getByText(/合成行情/).first()).toBeVisible();

    await page.getByRole("button", { name: "偏好设置" }).click();
    await page.getByRole("button", { name: "English" }).click();

    await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
    await expect(page.getByRole("heading", { name: "Market", level: 1 })).toBeVisible();

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
    await expect(page.getByRole("heading", { name: "Market", level: 1 })).toBeVisible();
  });

  test("switches between dark and light themes without a flash", async ({ context, page }) => {
    await pinPreferences(context, { locale: "en", theme: "dark" });
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    await page.getByRole("button", { name: "Preferences" }).click();
    await page.getByRole("button", { name: "Light" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    const lightScheme = await page.evaluate(() => document.documentElement.style.colorScheme);
    expect(lightScheme).toBe("light");

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    await page.getByRole("button", { name: "Preferences" }).click();
    await page.getByRole("button", { name: "Dark" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  });

  test("translates navigation and agent research", async ({ context, page }) => {
    await pinPreferences(context, { locale: "zh", theme: "dark" });
    await page.goto("/research");

    await expect(page).toHaveURL(/\/agent$/);
    await expect(page.getByRole("tab", { name: "轨迹" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "对话" })).toBeVisible();
  });
});
