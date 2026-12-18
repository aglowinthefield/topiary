import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "./vite.js";

let server: ViteDevServer;
let browser: Browser;
let url: string;

before(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  url = server.resolvedUrls!.local[0];
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await server?.close(); });

const sha = "0123456789abcdef0123456789abcdef01234567";
const paused = "Automatic merging is paused because main's commit 0123456789ab failed its checks. It resumes when that commit passes on a rerun, or a newer commit on main passes.";

/** A github-pr board with the given automatic-merge fields; returns the page and the settings PATCH bodies it sent. */
async function open(fields: { autoMergeEnabled: boolean; autoMergePausedSha: string }): Promise<{ page: Page; patches: unknown[] }> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const patches: unknown[] = [];
  let board = { id: "board", repo: "/tmp/widgets", icon: "juniper", color: "violet", remoteUrl: "https://github.com/acme/widgets", integration: "github-pr", autoReviewEnabled: true, autoReviewEnabledAt: "2026-01-01", autoPickupEnabled: false, pickupConcurrency: 2, pickupDailyLimit: 6, ...fields };
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/boards/board/settings" && route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      patches.push(body);
      board = { ...board, ...body };
      await route.fulfill({ json: board });
      return;
    }
    const data: Record<string, unknown> = {
      "/api/boards": [board],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": [],
      "/api/boards/board/conflicts": [],
    };
    await route.fulfill({ json: path in data ? data[path] : [] });
  });
  await page.goto(new URL("/board/board", url).href);
  await page.getByRole("button", { name: "Edit /tmp/widgets" }).waitFor();
  return { page, patches };
}

test("auto-merge UI: a paused board's banner names the failing main commit, and only while Merge automatically is on", async () => {
  const on = await open({ autoMergeEnabled: true, autoMergePausedSha: sha });
  try {
    const banner = on.page.getByRole("status").filter({ hasText: "Automatic merging is paused" });
    assert.equal(await banner.textContent(), paused);
  } finally { await on.page.close(); }
  const off = await open({ autoMergeEnabled: false, autoMergePausedSha: sha });
  try {
    assert.equal(await off.page.getByText("Automatic merging is paused").count(), 0);
  } finally { await off.page.close(); }
});

test("auto-merge UI: the repository settings toggle Merge automatically on its own", async () => {
  const { page, patches } = await open({ autoMergeEnabled: true, autoMergePausedSha: "" });
  try {
    await page.getByRole("button", { name: "Edit /tmp/widgets" }).click();
    const toggle = page.getByRole("checkbox", { name: "Merge automatically" });
    assert.equal(await toggle.isChecked(), true);
    await toggle.click();
    await page.waitForFunction(() => !(document.querySelector('input[aria-label="Merge automatically"]') as HTMLInputElement)?.checked);
    assert.deepEqual(patches, [{ autoMergeEnabled: false }]);
  } finally { await page.close(); }
});
