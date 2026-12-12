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
    await expect(page.getByRole("heading", { name: "A-share overview" })).toBeVisible();
    await expect(page.getByText("Synthetic feed")).toBeVisible();
    // The home watchlist module moved to /watchlist; the desk keeps the heatmap.
    await expect(page.getByRole("heading", { name: "Sector heatmap" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Market breadth" })).toBeVisible();

    // The limit-up pool is vendor data and may be empty outside the session; the
    // industry ranking is DB-backed, so assert on that table and wait for it.
    const industryRows = page
      .locator("table")
      .filter({ hasText: "Avg change" })
      .locator("tbody tr");
    await expect(industryRows.first()).toBeVisible();
    // The desk first paints the treemap fallback (two breadth buckets) and swaps
    // to the whole-market map when it lands, so poll instead of counting once.
    await expect.poll(() => industryRows.count(), { timeout: 15_000 }).toBeGreaterThan(3);

    // Prices are rendered with a currency symbol, not as placeholders.
    await expect(
      page
        .locator("table tbody")
        .getByText(/[¥$€]\d/)
        .first(),
    ).toBeVisible();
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
  test("filters the universe and switches market modules", async ({ page }) => {
    await page.goto("/markets");
    await expect(page.getByRole("heading", { name: "Markets" })).toBeVisible();
    // The page opens on the market-cap heatmap; the table lives in its own tab.
    await page.getByRole("tab", { name: "Instrument list" }).click();
    const rows = page.locator("table tbody tr");
    await expect(rows.first()).toBeVisible();
    expect(await rows.count()).toBeGreaterThan(10);

    await page.getByRole("tab", { name: "US USD" }).click();
    await expect(page.locator("table tbody")).toContainText("AAPL");

    await page.getByRole("tab", { name: "Crypto USD" }).click();
    await expect(page.locator("table tbody tr")).toHaveCount(2);
    await expect(page.locator("table tbody")).toContainText("BTC-USD");
  });
});

test.describe("symbol", () => {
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

test.describe("validation", () => {
  test("runs walk-forward validation and reports gates", async ({ page }) => {
    await page.goto("/validation");
    await expect(page.getByRole("heading", { name: "Validation workbench" })).toBeVisible();

    await page.getByRole("button", { name: /Run validation/ }).click();

    await expect(page.getByText(/GATE 01/).first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText("Deflated Sharpe").first()).toBeVisible();
    await expect(page.getByText("PBO").first()).toBeVisible();
    await expect(page.getByText("Walk-forward folds")).toBeVisible();
    await expect(page.getByText("Variant family")).toBeVisible();
  });
});

test.describe("research", () => {
  test("runs a backtest and reports metrics", async ({ page }) => {
    await page.goto("/research");
    await expect(page.getByRole("heading", { name: "Backtest lab" })).toBeVisible();
    await page.getByRole("button", { name: /Run backtest/ }).click();

    await expect(page.getByText("Equity curve")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Total return")).toBeVisible();
    await expect(page.getByText("Max drawdown")).toBeVisible();
    await expect(
      page
        .locator("table")
        .getByText(/Buy|Sell/)
        .first(),
    ).toBeVisible();
  });
});
