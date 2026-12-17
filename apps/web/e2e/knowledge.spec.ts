import { expect, test } from "@playwright/test";
import { pinPreferences } from "./support";

test("short-term methods link the risk, ladder and auction checks without exposing source files", async ({
  page,
  context,
}) => {
  await pinPreferences(context, { locale: "zh", theme: "light" });
  await page.goto("/knowledge?library=business&id=business%2Fshort-term-survival.md");
  const article = page.locator("article");
  await expect(article.getByText("生存先于判断。", { exact: true })).toBeVisible();
  await article.getByRole("link", { name: "连板节点与角色" }).click();
  await expect(article).toContainText("只登记候选");
  await page.setViewportSize({ width: 390, height: 844 });
  await article.getByRole("link", { name: "竞价与分时验证" }).click();
  await expect(article).toContainText("预期差必须有事前基准");
  await expect(article.getByRole("table")).toHaveCount(3);
  await expect(article).not.toContainText("apps/api");
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(1);
});

test("public library search and mobile article navigation", async ({ page, context }) => {
  await pinPreferences(context, { locale: "zh", theme: "light" });
  await page.goto("/knowledge");
  const search = page.getByRole("searchbox", { name: /搜索标题/ });
  await search.fill("市场宽度");
  await page
    .locator("aside")
    .getByRole("button", { name: /市场宽度：涨跌家数/ })
    .click();
  await expect(page.locator("article h2").first()).toContainText("市场宽度");
  await expect(page.getByRole("button", { name: "工程知识库" })).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("article").getByRole("link", { name: "候选筛选" }).click();
  await expect(page.locator("article h2").first()).toContainText("候选筛选");
  await page.getByRole("button", { name: /文章目录/ }).click();
  await expect(search).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(1);
});
