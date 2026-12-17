import { expect, type Page, test } from "@playwright/test";
import { pinPreferences } from "./support";

async function signUp(page: Page) {
  await page.goto("/signup");
  await page.getByLabel("Name").fill("Agent Tester");
  await page.getByLabel("Email").fill(`agent+${crypto.randomUUID()}@epoch.dev`);
  await page.getByLabel("Password").fill("epoch-demo-123");
  await page.getByRole("button", { name: /Create account/ }).click();
  await expect(page).toHaveURL("/", { timeout: 15_000 });
}

test.beforeEach(async ({ context }) => {
  await pinPreferences(context);
});

test.describe("agent", () => {
  test("opens the agent tool manager and saves a mode", async ({ page }) => {
    await signUp(page);

    await page.goto("/agent");
    await expect(page.getByRole("tab", { name: "Chat" })).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "Agent settings" }).click();
    await expect(page).not.toHaveURL(/\/agent\/manage/, { timeout: 10_000 });
    await expect(page.getByRole("heading", { name: "Agent tool manager" })).toBeVisible();
    await expect(page.getByRole("switch").first()).toBeVisible({ timeout: 10_000 });

    await page.getByRole("tab", { name: "Discover" }).click();
    await expect(page.getByText("Browser automation")).toBeVisible({ timeout: 10_000 });
    await page.getByRole("tab", { name: "Installed" }).click();
    await page.getByRole("button", { name: /^Epoch Market epoch-market/ }).click();
    const market = page.getByRole("dialog", { name: "Epoch Market" });
    await market.getByRole("button", { name: "get_market_overview" }).click();
    await expect(page.getByText("Parameter schema")).toBeVisible({ timeout: 10_000 });
    await market.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();

    await page.getByRole("button", { name: "New mode" }).click();
    await page.getByPlaceholder("Mode name, e.g. Long-horizon").fill("Long-horizon");
    await page.getByRole("button", { name: "Create", exact: true }).last().click();
    const save = page.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeVisible({ timeout: 10_000 });
    await page.getByRole("switch", { name: "trend-following" }).click();
    await save.click();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 10_000 });
  });

  test("runs a tool-using analysis and restores the session", async ({ page }) => {
    // Agent sessions are user-owned records: sign in first.
    await signUp(page);

    const errors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    page.on("pageerror", (error) => errors.push(error.message));

    await page.goto("/agent");
    await expect(page.getByRole("tab", { name: "Chat" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Trace" })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Backtest 600519.SH with 20/50 SMA" }),
    ).toBeVisible({ timeout: 20_000 });

    await page.getByRole("button", { name: "Backtest 600519.SH with 20/50 SMA" }).click();

    await expect(page.getByText("run_backtest", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText(/Synthetic demo data/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/Total return/)).toBeVisible();
    await expect(page.getByText(/Backtest: 600519\.SH/).first()).toBeVisible();

    expect(errors).toEqual([]);

    await page.reload();
    await expect(page.getByText("run_backtest", { exact: true })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByText(/Synthetic demo data/).first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByText(/Backtest: 600519\.SH/).first()).toBeVisible();
  });

  test("fits one screen and exposes the trace tab", async ({ page }) => {
    await signUp(page);

    await page.goto("/agent");
    await expect(page.getByRole("tab", { name: "Chat" })).toBeVisible({ timeout: 20_000 });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollHeight - window.innerHeight,
    );
    expect(overflow, "agent page must not scroll").toBeLessThanOrEqual(1);

    await page.getByRole("tab", { name: "Trace" }).click();
    await expect(
      page.getByRole("searchbox", { name: "Search events, arguments or results" }),
    ).toBeVisible();
    await expect(page.getByRole("tab", { name: "Trace" })).toHaveAttribute("aria-selected", "true");
  });

  test("streams a user-owned session after sign-up", async ({ page }) => {
    await signUp(page);

    await page.goto("/agent");
    await expect(page.getByRole("button", { name: "Analyze 600519.SH technicals" })).toBeVisible({
      timeout: 20_000,
    });
    await page.getByRole("button", { name: "Analyze 600519.SH technicals" }).click();
    await expect(page.getByText("get_indicators", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText("600519.SH technicals", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
  });

  test("creates daily and condition automations from the agent sidebar", async ({ page }) => {
    await signUp(page);

    await page.goto("/agent");
    await page.getByRole("button", { name: "Automations" }).click();
    await expect(page).not.toHaveURL(/\/agent\/automations/, { timeout: 10_000 });
    await expect(page.getByRole("heading", { name: "Automations" })).toBeVisible();

    await page.getByRole("button", { name: "New task" }).click();
    await page.getByLabel("Name").fill("Pre-market briefing");
    await page.getByLabel("Prompt sent to the agent").fill("Write the pre-market briefing.");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Automation created")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("Pre-market briefing", { exact: true })).toBeVisible();

    await page.reload();
    await page.getByRole("button", { name: "Automations" }).click();
    await expect(page.getByText("Pre-market briefing", { exact: true })).toBeVisible({
      timeout: 10_000,
    });

    await page.getByRole("button", { name: "New task" }).click();
    await page.getByLabel("Name").fill("Move alert");
    await page.getByRole("button", { name: "Condition trigger" }).click();
    const binding = page.getByLabel(/Bound conversation/);
    const existing = await binding
      .locator("option")
      .filter({ hasText: "Pre-market briefing" })
      .getAttribute("value");
    expect(existing).toBeTruthy();
    await binding.selectOption(existing!);
    await page.getByLabel("Symbol", { exact: true }).fill("600519.SH");
    await page.getByLabel("Threshold").fill("1500");
    await page.getByLabel("Prompt sent to the agent").fill("Check the move.");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Move alert", { exact: true })).toBeVisible({ timeout: 10_000 });
    await page.reload();
    await page.getByRole("button", { name: "Automations" }).click();
    await expect(
      page.getByRole("button", { name: new RegExp(`Open session.*${existing!.slice(0, 6)}`, "i") }),
    ).toHaveCount(2);
  });
});
