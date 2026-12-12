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
    await expect(page.getByRole("heading", { name: /A 股总览|A股总览/ })).toBeVisible();
    await expect(page.getByText(/合成行情/).first()).toBeVisible();

    await page.getByRole("button", { name: "偏好设置" }).click();
    await page.getByRole("button", { name: "English" }).click();

    await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
    await expect(page.getByRole("heading", { name: "A-share overview" })).toBeVisible();

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
    await expect(page.getByRole("heading", { name: "A-share overview" })).toBeVisible();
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

  test("translates navigation and the research workbench", async ({ context, page }) => {
    await pinPreferences(context, { locale: "zh", theme: "dark" });
    await page.goto("/research");

    await expect(page.getByRole("heading", { name: "回测实验室" })).toBeVisible();
    await expect(page.getByRole("button", { name: /运行回测/ })).toBeVisible();

    await page.getByRole("link", { name: "行情" }).first().click();
    await expect(page.getByRole("heading", { name: "行情" })).toBeVisible();

    await page.getByRole("link", { name: "研究助手" }).first().click();
    await expect(page.getByRole("tab", { name: "对话" })).toBeVisible();
  });
});
