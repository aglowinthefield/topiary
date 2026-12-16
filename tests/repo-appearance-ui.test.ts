import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "./vite.js";

test("repository icon and color picker updates navigation and heading after save and reload", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  let browser;
  try {
    await server.listen();
    browser = await chromium.launch();
    const page = await browser.newPage();
    let board = { id: "board", repo: "/tmp/example", icon: "juniper", color: "violet" };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/boards/board" && route.request().method() === "PATCH") {
        board = { ...board, ...route.request().postDataJSON() };
        await route.fulfill({ json: board });
      } else if (path === "/api/boards/board/settings" && route.request().method() === "PATCH") {
        board = { ...board, ...route.request().postDataJSON() };
        await route.fulfill({ json: board });
      } else if (path === "/api/boards") await route.fulfill({ json: [board] });
      else if (path === "/api/repository-root") await route.fulfill({ json: { root: new URL(route.request().url()).searchParams.get("path") } });
      else if (path === "/api/path-suggestions") await route.fulfill({ json: [] });
      else if (path === "/api/settings") await route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
      else if (path.endsWith("/cards") || path.endsWith("/conflicts")) await route.fulfill({ json: [] });
      else if (path.endsWith("/local-merges")) await route.fulfill({ json: { cards: [], main: null } });
      else if (path === "/api/status") await route.fulfill({ json: { draining: false, activeRuns: 0 } });
      else throw new Error(`Unexpected API request: ${path}`);
    });
    const badges = page.locator("header h1 .repo-badge img");
    await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
    await badges.first().waitFor();
    assert.equal(await badges.count(), 1);
    const initial = await badges.first().evaluate(el => el.getAttribute("src"));
    await page.getByRole("button", { name: "Edit /tmp/example" }).click();
    await page.getByRole("button", { name: "Icon: cedar" }).click();
    await page.getByRole("button", { name: "Color: coral" }).click();
    assert.equal(await page.getByRole("button", { name: "Save appearance" }).isEnabled(), true);
    await page.getByRole("button", { name: "Save appearance" }).click();
    await page.getByRole("button", { name: "Save appearance" }).waitFor({ state: "visible" });
    await page.waitForFunction(() => document.querySelector("header h1 .repo-badge img")?.parentElement && getComputedStyle(document.querySelector("header h1 .repo-badge img")!.parentElement!).getPropertyValue("--repo-color").trim() === "#fb7185");
    assert.deepEqual([board.icon, board.color], ["cedar", "coral"]);
    assert.notEqual(await badges.first().evaluate(el => el.getAttribute("src")), initial);
    assert.equal(await badges.first().evaluate(el => getComputedStyle(el.parentElement!).getPropertyValue("--repo-color").trim()), "#fb7185");
    await page.reload();
    await badges.first().waitFor();
    assert.equal(await badges.count(), 1);
    assert.equal(await badges.last().evaluate(el => getComputedStyle(el.parentElement!).getPropertyValue("--repo-color").trim()), "#fb7185");
    assert.notEqual(await badges.last().evaluate(el => el.getAttribute("src")), initial);
    await page.getByRole("button", { name: "Edit /tmp/example" }).click();
    await page.getByRole("button", { name: "Icon: stinging nettle" }).click();
    await page.getByRole("button", { name: "Color: amber" }).click();
    await page.getByRole("combobox", { name: "Repository root" }).fill("/tmp/renamed");
    await page.getByRole("button", { name: "Save repository" }).click();
    await page.waitForFunction(() => document.querySelector("header h1")?.textContent?.includes("renamed"));
    assert.deepEqual([board.repo, board.icon, board.color], ["/tmp/renamed", "stinging_nettle", "amber"]);
    await page.evaluate(() => { document.documentElement.classList.remove("dark"); document.documentElement.dataset.theme = "light"; });
    assert.notEqual(await badges.last().evaluate(el => getComputedStyle(el.parentElement!).getPropertyValue("--repo-color").trim()), "#fbbf24");
    await page.reload();
    await page.getByRole("button", { name: "Edit /tmp/renamed" }).waitFor();
    assert.notEqual(await page.locator("header h1 .repo-badge img").evaluate(el => el.getAttribute("src")), initial);
    await page.close();
  } finally { await browser?.close(); await server.close(); }
});
