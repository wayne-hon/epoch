import { expect, test } from "@playwright/test";
import { pinPreferences } from "./support";

test("configure a team on a leader mode and reopen it", async ({ page, context }) => {
  await pinPreferences(context);
  const session = {
    id: crypto.randomUUID(),
    title: "New analysis",
    updatedAt: new Date().toISOString(),
    effort: "auto",
    workspaceId: null,
    model: "base",
    provider: "mock",
    running: false,
    messages: [],
  };
  let leader = {
    id: "standard",
    name: "Leader",
    builtin: true,
    description: "",
    systemPrompt: "",
    tools: [] as string[],
    skills: [],
    mcpServers: [],
    toolDefaults: {} as Record<string, unknown>,
  };
  await page.route("**/api/v1/agent/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const headers = {
      "Access-Control-Allow-Origin": new URL(page.url()).origin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Headers": "content-type",
      "Access-Control-Allow-Methods": "GET,POST,PUT,OPTIONS",
    };
    if (req.method() === "OPTIONS") return route.fulfill({ headers, status: 204 });
    if (path.endsWith("/events"))
      return route.fulfill({
        headers,
        contentType: "text/event-stream",
        body: `event: snapshot\ndata: ${JSON.stringify({ session, messages: [], seq: 0 })}\n\n`,
      });
    if (path.endsWith("/presets/standard")) {
      leader = { ...leader, ...req.postDataJSON() };
      return route.fulfill({ headers, json: { preset: leader } });
    }
    if (path.endsWith("/tools"))
      return route.fulfill({
        headers,
        json: {
          skills: [],
          mcpServers: [],
          tools: [
            {
              name: "team_collaborate",
              label: "Team collaboration",
              description: "Review",
              optIn: true,
              parameters: { properties: { members: { type: "array" } } },
            },
          ],
        },
      });
    return route.fulfill({
      headers,
      json: {
        ...session,
        session,
        sessions: [session],
        workspaces: [],
        models: ["base"],
        presets: [
          leader,
          { ...leader, id: "minimal", name: "Minimal" },
          { ...leader, id: "dragon", name: "Dragon" },
        ],
      },
    });
  });
  await page.goto("/agent");
  const settings = page.getByRole("button", { name: "Agent settings", exact: true });
  await settings.click();
  await page.getByRole("switch", { name: "team_collaborate" }).click();
  const team = page.getByTitle("Team collaboration", { exact: true });
  await team.click();
  const dialog = page.getByRole("dialog", { name: "Team collaboration" });
  await dialog.getByRole("button", { name: "Add member" }).click();
  await dialog.getByLabel("Member mode 3").selectOption("minimal");
  await dialog.getByLabel("Focus 3").fill("Verify dates");
  await dialog.getByLabel("One peer review round").uncheck();
  await dialog.getByTitle("Close").click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .poll(() => leader.toolDefaults.team_collaborate)
    .toMatchObject({
      peerReview: false,
      members: [
        { presetId: "dragon" },
        { presetId: "minimal" },
        { presetId: "minimal", focus: "Verify dates" },
      ],
    });
  await page.reload();
  await settings.click();
  await team.click();
  await expect(dialog.getByLabel("Focus 3")).toHaveValue("Verify dates");
});

test("workspace controls, trace lanes and compact layouts", async ({ page, context }) => {
  await pinPreferences(context);
  const session = {
    id: crypto.randomUUID(),
    title: "Test workspace",
    enabledTools: [
      "short_term_ledger",
      "team_collaborate",
      "team_review",
      "research_memory",
      "get_candles",
      "get_indicators",
    ],
    archived: false,
    running: false,
    model: "base",
    provider: "openai",
    effort: "auto",
    workspaceId: null as string | null,
    updatedAt: new Date().toISOString(),
  };
  const factorReport = {
    version: 1,
    source: "CN · 1D · discover_market",
    from: "2026-01-01",
    to: "2026-01-21",
    comparison: {
      baseline: 0.02,
      tied: false,
      excluded: { short: 1, invalid: 0, stale: 0, misaligned: 0 },
      filters: { minVolumeRatio: 1.5, rank: "volume" },
    },
    blocks: [
      {
        kind: "table",
        topic: "candidates",
        total: 4,
        eligible: 3,
        matched: 2,
        columns: [
          { label: "symbol", format: "symbol" },
          { label: "volumeRatio", format: "multiple" },
          { label: "relative", format: "points" },
        ],
        rows: [
          ["600519.SH", 1.9, 0.12],
          ["000001.SZ", 1.5, -0.07],
        ],
      },
      {
        kind: "table",
        topic: "industries",
        total: 1,
        eligible: 1,
        matched: 1,
        columns: [
          { label: "sector", format: "text" },
          { label: "breadth", format: "share" },
        ],
        rows: [["Energy", 2 / 3]],
      },
    ],
  };
  const messages = [
    { id: "1", role: "user", timestamp: 1, content: "Query" },
    {
      id: "2",
      role: "assistant",
      timestamp: 2,
      model: "base",
      usage: { totalTokens: 25 },
      content: [
        { type: "toolCall", id: "scan", name: "discover_market", arguments: {} },
        { type: "toolCall", id: "fixed", name: "review_participation", arguments: {} },
        { type: "toolCall", id: "c", name: "get_candles", arguments: { symbol: "600519.SH" } },
        { type: "toolCall", id: "crew", name: "team_collaborate", arguments: {} },
      ],
    },
    {
      id: "fixed-result",
      timestamp: 3,
      role: "toolResult",
      toolName: "review_participation",
      toolCallId: "fixed",
      content: "fixed cohort",
      details: {
        summary: {
          observed: 3,
          underwaterFirst: 2,
          reclaimedOpen: 1,
          newlyUnderwater: 1,
          aboveOpen: 1,
          secondUp: 2,
        },
        report: {
          version: 1,
          source: "cn.equity.minute_bars",
          from: "2026-12-14 09:45",
          to: "2026-12-14 10:00",
          blocks: [
            {
              kind: "table",
              total: 3,
              eligible: 3,
              matched: 3,
              columns: [
                { label: "symbol", format: "symbol" },
                { label: "secondMove", format: "percent" },
              ],
              rows: [
                ["600011.SH", -0.0137],
                ["600012.SH", 0.02],
                ["600013.SH", 0.01],
              ],
            },
          ],
        },
      },
    },
    {
      id: "scan-result",
      timestamp: 3,
      role: "toolResult",
      toolName: "discover_market",
      toolCallId: "scan",
      content: "scan",
      details: { report: factorReport },
    },
    {
      id: "3",
      timestamp: 3,
      role: "toolResult",
      toolName: "get_candles",
      toolCallId: "c",
      content: "done",
      durationMs: 12,
    },
    {
      id: "crew-result",
      timestamp: 4,
      role: "toolResult",
      toolName: "team_collaborate",
      toolCallId: "crew",
      content: "handoff",
      details: {
        kind: "collaboration",
        phase: "handoff",
        leader: "Market desk",
        goal: "Check market breadth",
        members: ["Prices", "Evidence"].map((focus) => ({
          focus,
          presetId: "minimal",
          name: "Minimal",
          model: "base",
          status: "done",
          report: "Research delivered",
          reply: "Peer response",
          task: `Verify ${focus}`,
          tools: ["get_instrument"],
        })),
      },
    },
  ];
  // Keep the simulated stream open so the composer can change settings.
  await page.addInitScript(
    ({ session, messages }) => {
      if (sessionStorage.getItem("test-tools-off")) session.enabledTools = [];
      class MockStream extends EventTarget {
        constructor() {
          super();
          setTimeout(
            () =>
              this.dispatchEvent(
                new MessageEvent("snapshot", {
                  data: JSON.stringify({ session, messages, seq: 0 }),
                }),
              ),
            0,
          );
        }
        close() {}
      }
      Object.defineProperty(window, "EventSource", { value: MockStream });
    },
    { session, messages },
  );
  await page.route("**/api/v1/agent/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = {
      "Access-Control-Allow-Origin": new URL(page.url()).origin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Headers": "content-type",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    };
    if (request.method() === "OPTIONS") return route.fulfill({ headers, status: 204 });
    if (url.pathname.endsWith("/workspace")) {
      if (request.method() === "GET")
        return route.fulfill({ headers, json: [{ name: "notes.md", content: "Evidence" }] });
      const cmd = request.postDataJSON();
      if (cmd.action === "rename") session.title = cmd.title;
      if (cmd.action === "archive") session.archived = cmd.archived;
      if (cmd.action === "effort") session.effort = cmd.effort;
      if (cmd.action === "move") session.workspaceId = cmd.workspaceId;
      if (cmd.action === "model") session.model = cmd.model;
      return route.fulfill({ headers, json: { session } });
    }
    return route.fulfill({
      headers,
      json: {
        ...session,
        session,
        messages,
        sessions: [session],
        workspaces: [{ id: "00000000-0000-4000-8000-000000000005", name: "Reports" }],
        models: ["base", "deep"],
        presets: [{ id: "standard", name: "Standard" }],
      },
    });
  });
  await page.goto("/agent");
  await expect(page.getByRole("tab", { name: "Research memory" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Team review", exact: true })).toBeVisible();
  const collaborate = page.getByRole("button", { name: "Team collaboration", exact: true });
  await expect(collaborate).toBeVisible();
  const ledger = page.locator("summary").filter({ hasText: "Plan ledger" });
  await ledger.click();
  await page.getByRole("button", { name: "Draft next session plan" }).click();
  await expect(page.locator("textarea").first()).toHaveValue(/^Freeze plan:/);
  await page.locator("textarea").first().fill("");
  const card = page.locator('[data-collaboration="handoff"]').first();
  await card.getByText("Verify Prices").click();
  await expect(
    card.locator("details[open]").getByText("Peer response", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("combobox", { name: "Model", exact: true }).locator("option"),
  ).toHaveCount(2);
  await page.getByRole("combobox", { name: "Model", exact: true }).selectOption("deep");
  await expect.poll(() => session.model).toBe("deep");
  await page.getByRole("combobox", { name: "Thinking effort" }).selectOption("high");
  await expect.poll(() => session.effort).toBe("high");
  await expect(page.getByText("1.90×", { exact: true })).toBeVisible();
  await expect(page.getByText("66.7%", { exact: true })).toBeVisible();
  await expect(
    page
      .getByText(/Reclaimed open/)
      .filter({ hasText: /1\/2/ })
      .first(),
  ).toBeVisible();
  await expect(page.getByText("-1.37%", { exact: true })).toBeVisible();
  await expect(page.getByText(/Newly below open/).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "600519.SH", exact: true })).toHaveAttribute(
    "title",
    "Review factors 600519.SH",
  );
  await expect(page.getByText("By volume multiple", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Trace" }).click();
  for (const name of ["User", "Model", "Tools"])
    await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
  const search = page.getByRole("searchbox", { name: "Search events, arguments or results" });
  await search.fill("get_candles");
  await page.locator("button[aria-pressed][title*='get_candles']").first().click();
  await expect(page.getByText("Arguments", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText("get_candles", { exact: true }).first()).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(1);
  await page.getByRole("button", { name: "Workspace", exact: true }).click();
  await page.getByRole("button", { name: "Manage session: Test workspace" }).click();
  await page.getByRole("combobox", { name: "Move to" }).selectOption({ label: "Reports" });
  await expect.poll(() => session.workspaceId).toBe("00000000-0000-4000-8000-000000000005");
  await page.getByText("notes.md", { exact: true }).first().click();
  await expect(page.getByText("Evidence")).toBeVisible();
  await page.getByRole("button", { name: "Review finding" }).click();
  const review = page
    .locator("dialog")
    .filter({ has: page.locator("textarea") })
    .last();
  await expect(review.locator("textarea")).toHaveValue("");
  await expect(review.getByRole("checkbox")).toBeDisabled();
  await review.getByText(/Reference only/).click();
  await expect(review.getByText("Evidence", { exact: true })).toBeVisible();
  const original = {
    id: crypto.randomUUID(),
    title: "Old title",
    body: "Same observation",
    evidence: "Prior source",
    scope: "Last month",
    revision: 3,
    searchable: false,
  };
  let revision = 0;
  await page.route("**/api/v1/knowledge*", async (route) => {
    const req = route.request();
    const headers = {
      "Access-Control-Allow-Origin": new URL(page.url()).origin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Headers": "content-type",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    };
    if (req.method() === "OPTIONS") return route.fulfill({ headers, status: 204 });
    if (req.method() === "GET") return route.fulfill({ headers, json: { article: original } });
    const data = req.postDataJSON();
    if (data.action === "create")
      return route.fulfill({
        headers,
        status: 409,
        json: { error: { code: "DUPLICATE_CLAIM", details: original } },
      });
    if (data.id === original.id && data.draft.evidence === "New source") revision = data.revision;
    return route.fulfill({ headers, json: { id: original.id } });
  });
  await review.getByPlaceholder("Note title").fill("New title");
  await review.locator("textarea").fill("Evidence");
  await expect(review.getByRole("button", { name: "Save private draft" })).toBeDisabled();
  await review.locator("textarea").fill(original.body);
  await review.getByRole("button", { name: "Save private draft" }).click();
  await review.getByRole("button", { name: "Revise original" }).click();
  await expect(review.getByPlaceholder("Note title")).toHaveValue(original.title);
  await review.getByPlaceholder(/Evidence: data source/).fill("New source");
  await review.getByRole("button", { name: "Save note" }).click();
  await expect.poll(() => revision).toBe(3);
  await expect(review).toHaveCount(0);
  await page.getByRole("textbox", { name: "Rename" }).fill("New title");
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  await expect.poll(() => session.title).toBe("New title");
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await expect(page.getByRole("button", { name: "Restore session" })).toBeVisible();
  await page.getByRole("button", { name: "Delete permanently" }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Other sessions" })).toHaveCount(0);
  session.enabledTools = [];
  await page.evaluate(() => sessionStorage.setItem("test-tools-off", "1"));
  await page.reload();
  await expect(page.getByRole("tab", { name: "Trace" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Research memory" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Team review", exact: true })).toHaveCount(0);
  await expect(collaborate).toHaveCount(0);
  await expect(ledger).toHaveCount(0);
  await expect(card).toBeVisible();
});
