import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "./vite.js";

const boards = [
  { id: "gh", repo: "/tmp/gh", remoteUrl: "https://github.com/acme/gh", mergeMethod: "mergify", mergeMethodChosen: false },
  { id: "gl", repo: "/tmp/gl", remoteUrl: "https://gitlab.com/acme/gl" },
  { id: "none", repo: "/tmp/none" },
];
const merged: unknown[] = [];
const pulls = [
  { number: 7, title: "Add widgets", url: "https://github.com/acme/gh/pull/7", headRefName: "topiary/c1", headRefOid: "7".repeat(40), isDraft: false, updatedAt: "2025-01-01T00:00:00Z", author: { login: "me" },
    card: { id: "c1", title: "Widgets", status: "review", prChecks: "passing" }, checks: "passing" },
  { number: 8, title: "Outside change", url: "https://github.com/acme/gh/pull/8", headRefName: "feature", headRefOid: "8".repeat(40), isDraft: true, updatedAt: "2025-01-02T00:00:00Z", author: { login: "you" }, card: null },
];

test("Pull requests appears only for GitHub remotes and links PRs to their cards", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/boards") return route.fulfill({ json: boards });
      if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" } });
      if (path === "/api/boards/gh/pull-requests/7/merge") { merged.push([route.request().method(), route.request().postDataJSON()]); return route.fulfill({ json: { outcome: "posted" } }); }
      if (path === "/api/boards/gh/pull-requests") return route.fulfill({ json: pulls });
      await route.fulfill({ json: [] });
    });
    await page.goto(server.resolvedUrls!.local[0]);
    // Opening a repository closes the others, so check each one's links in turn.
    const prLink = page.getByRole("link", { name: "Pull requests" });
    for (const [name, count] of [["gl", 0], ["none", 0], ["gh", 1]] as const) {
      const row = page.getByRole("button", { name, exact: true });
      if ((await row.getAttribute("aria-expanded")) !== "true") await row.click();
      if (count) await prLink.waitFor();
      else await prLink.waitFor({ state: "hidden" });
      assert.equal(await prLink.count(), count, name);
    }
    await prLink.click();
    await page.getByRole("list", { name: "Pull requests" }).waitFor();
    assert.equal(await page.locator("[data-pr]").count(), 2);
    assert.equal(await page.locator("[data-pr='7']").getByText("CI passing").count(), 1);
    assert.equal(await page.locator("[data-pr='8']").getByRole("button", { name: "Queue merge" }).isDisabled(), true);
    // The button posts the board's queue command; the server decides it from the board's merge method.
    assert.equal(await page.locator("[data-pr='7']").getByRole("button", { name: "Queue merge" }).getAttribute("title"), "Comments @mergifyio queue on the pull request");
    await page.locator("[data-pr='7']").getByRole("button", { name: "Queue merge" }).click();
    await page.locator("[data-pr='7']").getByText("Queue command posted").waitFor();
    assert.deepEqual(merged, [["POST", { url: pulls[0].url, method: "mergify", head: "7".repeat(40) }]], "the button sends the method and head it showed");
    await page.locator("[data-pr='7']").getByRole("button", { name: /Card · review/ }).click();
    await page.locator("h1").filter({ hasText: "gh" }).waitFor();
    assert.equal(await page.getByRole("list", { name: "Pull requests" }).count(), 0);
  } finally {
    await browser.close();
    await server.close();
  }
});
