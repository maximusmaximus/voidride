import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

async function goToNav(page, label) {
  const menuBtn = page.locator("#mobile-menu-btn");
  if (await menuBtn.isVisible()) {
    await menuBtn.click();
  }
  await page.getByRole("button", { name: label, exact: true }).click();
}

test("portal loads all views cleanly with zero overflow and interactive cover preview", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });

  await page.goto("/");
  await expect(page.locator("#radio-heading")).toHaveText("VØIDRIDE RADIO");
  await expect(page.locator("#radio-queue-list .track-row").first()).toBeVisible({ timeout: 10_000 });

  const checkNoOverflow = async (label) => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    expect(overflow, `Horizontal overflow on ${label}`).toBe(false);
  };
  await checkNoOverflow("radio");

  await goToNav(page, "Catalog");
  await expect(page.locator("#catalog-grid .album-card").first()).toBeVisible();
  await checkNoOverflow("catalog");

  await goToNav(page, "Stats");
  await expect(page.locator("#stats-top-tracks .lb-row").first()).toBeVisible();
  await checkNoOverflow("stats");

  await goToNav(page, "Sponsor");
  await expect(page.locator("#sp-credit-preview")).toContainText("made with partial support from:");
  await page.fill("#sp-brand", "KINETIC LABS");
  await expect(page.locator("#sp-credit-preview")).toContainText("KINETIC LABS");
  await checkNoOverflow("sponsor");

  await goToNav(page, "Chat");
  await expect(page.locator("#chat-channel-title")).toHaveText("#lobby");
  await page.locator("#open-pairing-guide-btn").click();
  await expect(page.locator("#pairing-dialog")).toBeVisible();
  await page.locator("#pairing-dialog-close").click();
  await checkNoOverflow("chat");

  await goToNav(page, "Radio");
  await page.locator("#hero-share-btn").click();
  await expect(page.locator("#share-dialog .discord-embed")).toBeVisible();
  await expect(page.locator("#share-dialog .x-card")).toBeVisible();
  await page.locator("#share-dialog-close").click();

  await goToNav(page, "Agents");
  await expect(page.locator("#mcp-tools-list .tool-item")).toHaveCount(13);
  await checkNoOverflow("agents");

  await expect(page.locator(".radio-dock")).toBeVisible();

  const unexpected = errors.filter((e) => !/\/api\/|\/ws\/|Failed to load resource/.test(e));
  expect(unexpected).toEqual([]);
});

test("home view passes WCAG 2.2 AA contrast & accessibility checks", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#radio-queue-list .track-row").first()).toBeVisible({ timeout: 10_000 });
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag22aa"])
    .analyze();
  expect(results.violations.map((v) => ({ id: v.id, nodes: v.nodes.length }))).toEqual([]);
});
