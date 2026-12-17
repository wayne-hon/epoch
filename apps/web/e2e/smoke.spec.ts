import { expect, test } from "@playwright/test";
import { pinPreferences } from "./support";

test.beforeEach(async ({ context }) => {
  await pinPreferences(context);
});

test.describe("dashboard", () => {
  test("renders the market overview with live quotes", async ({ page }) => {
    const errors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    page.on("pageerror", (error) => errors.push(error.message));

    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Market", level: 1 })).toBeVisible();
    await expect(page.getByText("Synthetic feed")).toBeVisible();
    // The home watchlist module moved to /watchlist; the desk keeps the heatmap.
    await expect(page.getByRole("tab", { name: "Market cap" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Market breadth" })).toBeVisible();

    // The limit-up pool is vendor data and may be empty outside the session; the
    // industry ranking is DB-backed, so assert on that table and wait for it.
    const industryRows = page
      .locator("table")
      .filter({ hasText: "Avg change" })
      .locator("tbody tr");
    await expect(industryRows.first()).toBeVisible();
    // The offline seed may only have the unclassified bucket. Check actual data, not vendor coverage.
    const ranking = page.getByRole("region", { name: "Industry ranking" });
    await expect(
      ranking.getByText(`${await industryRows.count()} industries`, { exact: true }),
    ).toBeVisible();
    await expect(industryRows.first().getByRole("cell").nth(1)).toHaveText(/[+-]?\d+\.\d+%/);
    await expect(industryRows.first().getByRole("link")).toHaveAttribute("href", /^\/symbols\//);
    expect(errors).toEqual([]);
  });

  test("navigates from the dashboard to an instrument", async ({ page }) => {
    await page.goto("/");
    // Index tiles always exist (DB-backed), unlike the vendor pool rows.
    await page
      .getByRole("link", { name: /000001\.SH/ })
      .first()
      .click();
    await expect(page).toHaveURL(/\/symbols\//);
    // Crypto/US watchlist rows have no intraday canvas, so assert the page shell
    // (symbol header + chart panel tabs) rather than a canvas.
    await expect(page.locator("body")).toContainText(/Intraday|分时/);
  });
});

test.describe("markets", () => {
  test("switches heatmap weights and redirects retired routes", async ({ page }) => {
    await page.goto("/markets");
    await expect(page).toHaveURL(/\/$/);
    const turnover = page.getByRole("tab", { name: "Turnover", exact: true });
    const map = page.waitForRequest(
      (req) =>
        req.url().includes("/market/map?") &&
        new URL(req.url()).searchParams.get("weight") === "amount",
    );
    await turnover.click();
    await map;
    await expect(turnover).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tab", { name: "Instrument list" })).toHaveCount(0);
    await page.goto("/cockpit");
    await expect(page).toHaveURL(/\/watchlist$/);
  });
});

test("watchlist search, persistence and symbol actions", async ({ page }) => {
  await page.route("**/api/v1/watchlists*", (route) => route.fulfill({ json: { watchlists: [] } }));
  await page.goto("/watchlist");
  const dialog = page.getByRole("dialog");
  await page.getByRole("button", { name: "Add symbol" }).click();
  await dialog.getByRole("searchbox").fill("600519");
  await dialog.getByRole("button", { name: /600519/ }).click();
  const rows = page.locator("[data-watchlist-row]");
  await expect(rows).toHaveCount(1);
  await page.reload();
  await expect(rows.first()).toContainText("600519");
  await page.goto("/symbols/600519.SH");
  await page.getByRole("button", { name: "Watching", exact: true }).click();
  await dialog.getByRole("button", { name: "Remove from watchlist" }).click();
  await page.getByRole("button", { name: "Add to watchlist", exact: true }).click();
  await dialog.getByRole("button", { name: "Add to watchlist" }).click();
  await expect(page.getByRole("button", { name: "Watching", exact: true })).toBeVisible();
});

test.describe("symbol", () => {
  test("falls back to daily candles without React key warnings", async ({ page }) => {
    const warnings: string[] = [];
    page.on("console", (message) => {
      if (/unique .*key.* prop/i.test(message.text())) warnings.push(message.text());
    });
    await page.route("**/instruments/601288.SH/intraday*", (route) =>
      route.fulfill({ json: { status: "unavailable" } }),
    );
    await page.goto("/symbols/601288.SH");
    await expect(page.getByText(/showing the daily chart instead/)).toBeVisible();
    await expect(page.locator('[data-price-chart="1d"] canvas').first()).toBeVisible();
    expect(warnings).toEqual([]);
  });

  test("shows the chart, indicators and statistics", async ({ page }) => {
    await page.goto("/symbols/600519.SH");
    // The h1 is the instrument name; the ticker lives in an adjacent span.
    await expect(page.getByText("600519.SH").first()).toBeVisible();
    await expect(page.getByText(/Key statistics|关键指标/).first()).toBeVisible();
    await expect(page.locator("canvas").first()).toBeVisible();
  });

  test("renders the not-found state for an invalid symbol", async ({ page }) => {
    // Regression: the page used to return early on a failed detail query while a
    // `useMemo` still sat below that return, so React reported "Rendered fewer
    // hooks than expected" instead of showing the not-found state.
    await page.goto("/symbols/ABC.XY");
    await expect(page.getByText(/Instrument not found|未找到该标的/).first()).toBeVisible();
    await expect(page.getByText(/Rendered fewer hooks|渲染时出了问题/)).toHaveCount(0);
  });

  test("covers a valid code outside the vendor universe", async ({ page }) => {
    // Full-market coverage: an A-share-shaped code the vendor list does not know
    // still gets a page (ad-hoc profile), never a crash or a blank screen.
    await page.goto("/symbols/939393.SH");
    await expect(page.getByText(/Not in the instrument store|未入库/).first()).toBeVisible({
      timeout: 30_000,
    });
    // The vendor has no bars for a code it does not list, so the chart degrades to
    // its explicit unavailable state — the page must not crash or go blank.
    await expect(page.getByText("939393.SH").first()).toBeVisible();
    await expect(page.getByText(/Rendered fewer hooks|渲染时出了问题/)).toHaveCount(0);
  });
});

test("legacy research links resolve to the agent", async ({ request }) => {
  for (const path of ["/research", "/team", "/validation", "/workbench"]) {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(307);
    expect(new URL(response.headers().location ?? "", response.url()).pathname).toBe("/agent");
  }
});

test("home refreshes the selected market without leaking the domestic index", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("link", { name: /000001\.SH/ }).first()).toBeVisible();
  const us = page.getByRole("tab", { name: "US USD" });
  await us.click();
  await expect(us).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "Sector heatmap" })).toBeVisible();
  await expect(page.getByRole("link", { name: /000001\.SH/ })).toHaveCount(0);
  const refreshed = page.waitForResponse((response) =>
    response.url().includes("/market/overview?market=us"),
  );
  await page.getByRole("button", { name: "Refresh market data", exact: true }).first().click();
  expect((await refreshed).ok()).toBe(true);
  await page.getByRole("tab", { name: /A-shares/ }).click();
  await expect(page.getByRole("link", { name: /000001\.SH/ }).first()).toBeVisible();
});

test("retired trading pages no longer resolve", async ({ request }) => {
  for (const path of ["/daily", "/paper", "/risk", "/analytics"]) {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status(), path).toBe(404);
  }
});
