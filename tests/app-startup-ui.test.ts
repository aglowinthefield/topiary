import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "./vite.js";

// tests/setup.ts ends a UI test's navigation once the app has started, trying a load again when the app's modules
// did not arrive (another process changing the network aborts them), and failing with the files that did not load.

test("a load whose app did not start is tried again, and one that never starts fails naming the file", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    let entryLoads = 0, failEntry = 1;
    await page.route("**/src/entry.tsx", async route => {
      entryLoads++;
      if (entryLoads <= failEntry) await route.abort("failed");
      else await route.continue();
    });
    // Settings never answer, so the app renders nothing: starting does not wait for what it renders.
    await page.route("**/api/**", async route => {
      if (new URL(route.request().url()).pathname !== "/api/settings") await route.fulfill({ json: [] });
    });
    const url = new URL("/board/board", server.resolvedUrls!.local[0]).href;
    await page.goto(url);
    assert.equal(entryLoads, 2, "the first load lost its entry module, so it was loaded again");
    assert.equal(await page.evaluate(() => document.getElementById("root")!.childElementCount), 0);

    entryLoads = 0;
    failEntry = Infinity;
    // Each browser words the failure its own way: Chromium says net::ERR_FAILED, WebKit "Blocked by Web Inspector".
    await assert.rejects(page.reload(), /The app did not start after 3 loads: .*\/src\/entry\.tsx \([^)]+\)/);
    assert.equal(entryLoads, 3);
  } finally {
    await browser.close();
    await server.close();
  }
});
