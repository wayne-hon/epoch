import { expect, test } from "@playwright/test";
import { pinPreferences } from "./support";

/**
 * Layout guard: dense financial tables are the usual source of horizontal
 * overflow. This runs at a small phone width where it is easiest to break.
 */
test.use({ viewport: { width: 390, height: 844 } });

test.beforeEach(async ({ context }) => {
  await pinPreferences(context, { locale: "zh", theme: "dark" });
});

const pages = [
  "/",
  "/daily",
  "/markets",
  "/cockpit",
  "/watchlist",
  "/agent",
  "/usage",
  "/team",
  "/research",
  "/validation",
  "/paper",
  "/risk",
  "/analytics",
  "/ledger",
  "/workbench",
  "/symbols/600519.SH",
];

for (const path of pages) {
  test(`fits the viewport on ${path}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.goto(path);
    await page.waitForTimeout(600);

    const metrics = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      bodyOverflow: document.body.scrollWidth - window.innerWidth,
    }));

    expect(metrics.overflow, `${path} document overflow`).toBeLessThanOrEqual(0);
    expect(metrics.bodyOverflow, `${path} body overflow`).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
  });
}

test("keeps the header usable on a phone", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Epoch home" })).toBeVisible();
  await expect(page.getByRole("button", { name: "偏好设置" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "A 股总览" })).toBeVisible();
});

/**
 * The phone header replaces fourteen flat links with four collapsible groups.
 * Expanding them all is the widest state the header can reach, so it is the one
 * that has to stay inside 390px.
 */
test("groups the phone navigation without overflowing", async ({ page }) => {
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "主导航" });

  // The group owning the current page starts expanded; the others do not.
  await expect(nav.getByRole("button", { name: "市场" })).toHaveAttribute("aria-expanded", "true");
  await expect(nav.getByRole("link", { name: "观察台" })).toBeVisible();

  await nav.getByRole("button", { name: "研究" }).click();
  await nav.getByRole("button", { name: "交易" }).click();
  await nav.getByRole("button", { name: "系统" }).click();
  await expect(nav.getByRole("link", { name: "研究助手" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "API 文档" })).toBeVisible();

  const metrics = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    bodyOverflow: document.body.scrollWidth - window.innerWidth,
  }));
  expect(metrics.overflow, "expanded phone navigation overflow").toBeLessThanOrEqual(0);
  expect(metrics.bodyOverflow, "expanded phone navigation body overflow").toBeLessThanOrEqual(0);
});

test.describe("desktop grouped navigation", () => {
  test.use({ viewport: { width: 1366, height: 900 } });

  test("opens a group dropdown, navigates and marks the current page", async ({ page }) => {
    await page.goto("/");
    const nav = page.getByRole("navigation", { name: "主导航" });
    const market = nav.getByRole("button", { name: "市场" });
    await market.click();

    const cockpitLink = nav.getByRole("link", { name: "观察台" });
    await expect(cockpitLink).toBeVisible();
    await cockpitLink.click();

    await expect(page).toHaveURL(/\/cockpit$/);
    await expect(page.getByRole("heading", { name: "观察台", level: 1 })).toBeVisible();

    // After the client-side navigation the same group reopens with the current
    // page marked, which is also the rule the pure nav helper is tested on.
    await market.click();
    await expect(nav.getByRole("link", { name: "观察台" })).toHaveAttribute("aria-current", "page");

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow, "desktop navigation overflow").toBeLessThanOrEqual(0);
  });
});

/**
 * The market desk is a one-screen terminal: the document itself must not scroll
 * at either desktop size in the acceptance matrix, the frame must be exactly
 * `viewport − header`, and the three columns are the only layout containers.
 * A 1px tolerance absorbs sub-pixel rounding in `100dvh`.
 */
for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
]) {
  test.describe(`market desk one-screen ${viewport.width}×${viewport.height}`, () => {
    test.use({ viewport });

    test("keeps the whole desk inside the viewport", async ({ page }) => {
      await page.goto("/");
      await expect(page.getByRole("heading", { name: "A 股总览" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "行业热力图" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "市场宽度" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "行业排行" })).toBeVisible();

      // The frame is measured after hydration (viewport − header); wait for it so
      // the assertion is about the final layout, not the pre-measurement frame.
      await page.locator("[data-desk-frame]").waitFor({ state: "attached" });
      await page.waitForTimeout(800);

      const metrics = await page.evaluate(() => {
        const frame = document.querySelector("[data-desk-frame]");
        const header = document.querySelector("header");
        return {
          overflowY: document.documentElement.scrollHeight - window.innerHeight,
          bodyOverflowY: document.body.scrollHeight - window.innerHeight,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          frameHeight: frame ? Number(frame.getAttribute("data-desk-frame")) : null,
          headerHeight: header ? Math.round(header.getBoundingClientRect().height) : null,
          innerHeight: window.innerHeight,
          tileCount: document.querySelectorAll("a[href^='/symbols/']").length,
        };
      });

      expect(metrics.overflowY, "desk page overflow").toBeLessThanOrEqual(1);
      expect(metrics.bodyOverflowY, "desk body overflow").toBeLessThanOrEqual(1);
      expect(metrics.overflowX, "desk horizontal overflow").toBeLessThanOrEqual(0);
      expect(metrics.frameHeight, "frame = viewport − header").not.toBeNull();
      expect(
        Math.abs((metrics.frameHeight ?? 0) - (metrics.innerHeight - (metrics.headerHeight ?? 0))),
        "frame height matches the measured header",
      ).toBeLessThanOrEqual(1);
      // The heatmap really is populated: tiles are links into the symbol pages.
      expect(metrics.tileCount).toBeGreaterThan(4);
    });

    test("fills every corner of the grid with content", async ({ page }) => {
      await page.goto("/");
      await page.locator("[data-desk-frame]").waitFor({ state: "attached" });
      await page.waitForTimeout(800);

      const density = await page.evaluate(() => {
        const grid = document.querySelector("[data-desk-frame] > div:last-child");
        const panels = grid ? [...grid.querySelectorAll("section")] : [];
        return {
          panels: panels.length,
          // Every column is a direct child of the grid wrapper; none may grow
          // the page horizontally.
          columnWidths: grid
            ? [...grid.children].map((child) => Math.round(child.getBoundingClientRect().width))
            : [],
          viewportWidth: window.innerWidth,
        };
      });

      expect(density.panels, "desk panels").toBeGreaterThanOrEqual(6);
      expect(density.columnWidths).toHaveLength(3);
      expect(density.columnWidths.reduce((sum, width) => sum + width, 0)).toBeLessThanOrEqual(
        density.viewportWidth,
      );
    });
  });
}

test.describe("watchlist page", () => {
  test.use({ viewport: { width: 1366, height: 900 } });

  test("opens comparison charts beside the grouped table", async ({ page }) => {
    await page.goto("/watchlist");

    // The server watchlist is rendered as one group with constituent rows, and
    // the group header carries the aggregate statistics.
    const group = page.locator("[data-watchlist-group]").first();
    await expect(group).toBeVisible();
    await expect(group.locator("[data-watchlist-stats]")).toContainText("只");
    const rows = page.locator("[data-watchlist-row]");
    await expect(rows.first()).toBeVisible();

    // Clicking a symbol opens a chart panel without navigating away.
    await rows.first().getByRole("button").first().click();
    await expect(page).toHaveURL(/\/watchlist$/);
    await expect(page.locator("[data-chart-panel]")).toHaveCount(1);
    await expect(page.locator("[data-watchlist-charts]")).toContainText("1/4 个面板");

    // A second chart splits the area left/right instead of up/down.
    await rows.nth(1).getByRole("button").first().click();
    await expect(page.locator("[data-chart-panel]")).toHaveCount(2);
    const chartGrid = page.locator("[data-chart-layout]");
    await expect(chartGrid).toHaveAttribute("data-chart-layout", "rows");
    await page.getByRole("button", { name: /切换分割方向/ }).click();
    await expect(chartGrid).toHaveAttribute("data-chart-layout", "cols");

    // Closing one panel keeps the other, and the candles render as a canvas.
    await page
      .locator("[data-chart-panel]")
      .first()
      .getByRole("button", { name: /关闭图表/ })
      .click();
    await expect(page.locator("[data-chart-panel]")).toHaveCount(1);
    await expect(page.locator("[data-watchlist-charts] canvas").first()).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow, "watchlist horizontal overflow").toBeLessThanOrEqual(0);
  });

  test("caps the comparison area at four panels", async ({ page }) => {
    await page.goto("/watchlist");
    const rows = page.locator("[data-watchlist-row]");
    for (let index = 0; index < 5; index += 1) {
      await rows.nth(index).getByRole("button").first().click();
    }
    await expect(page.locator("[data-chart-panel]")).toHaveCount(4);
    await expect(page.locator("[data-watchlist-charts]")).toContainText("4/4 个面板");
  });

  test("creates a local group and persists it across reloads", async ({ page }) => {
    await page.goto("/watchlist");
    await page.getByRole("button", { name: "新建分组" }).click();
    await page.getByRole("textbox", { name: "分组名称" }).fill("核心观察");
    await page.getByRole("button", { name: "创建" }).click();
    await expect(page.getByText("核心观察")).toBeVisible();

    // The overlay lives in localStorage, so it survives a full document reload.
    await page.reload();
    await expect(page.getByText("核心观察")).toBeVisible();
  });
});

test.describe("watchlist charts on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("opens the chart layer full screen", async ({ page }) => {
    await page.goto("/watchlist");
    await page.locator("[data-watchlist-row]").first().getByRole("button").first().click();
    const overlay = page.locator("[data-chart-overlay]");
    await expect(overlay).toBeVisible();
    await expect(overlay.locator("[data-chart-panel]")).toHaveCount(1);
    await overlay.getByRole("button", { name: "返回列表" }).click();
    await expect(overlay).toHaveCount(0);
  });
});

test("home no longer renders a watchlist module", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "行业热力图" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "自选" })).toHaveCount(0);
});
