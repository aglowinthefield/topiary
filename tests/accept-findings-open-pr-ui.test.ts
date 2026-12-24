import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "./vite.js";

test("a card with an open pull request offers no Accept report, and Close says the pull request stays open", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const base = { body: "", repo: "/tmp/repo", source: "manual", status: "review", priority: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", turns: 1, turnsIncomplete: 0, attempts: 1, reviewRounds: 0, runAgent: "", reviewAgent: "", dependsOn: [], blocked: false };
    const pr = (number: number) => ({ prNumber: number, prUrl: `https://github.com/acme/widgets/pull/${number}`, prState: "OPEN", prChecks: "pending", prPushedRunId: "run", reviewWait: "github" });
    const cards = [{ ...base, ...pr(7), id: "changed", title: "Add feature" }, { ...base, ...pr(8), id: "unchanged", title: "Look into it" }, { ...base, id: "no-pr", title: "Draft idea" }];
    const file = { path: "a.ts", patch: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;\n" };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      const data: Record<string, unknown> = {
        "/api/boards": [{ id: "board", repo: "/tmp/repo", integration: "github-pr" }],
        "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
        "/api/boards/board/cards": cards,
        "/api/cards": cards,
      };
      if (path.endsWith("/runs")) return route.fulfill({ json: [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree: null, report: "Done.", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T01:00:00.000Z", startedBy: "manual" }] });
      if (path.endsWith("/approval")) return route.fulfill({ json: { pending: false } });
      if (path.endsWith("/push-progress")) return route.fulfill({ json: null });
      if (path.endsWith("/review")) return route.fulfill({ json: { fingerprint: "a".repeat(64), files: path.includes("/unchanged/") ? [] : [file] } });
      await route.fulfill({ json: path in data ? data[path] : [] });
    });
    const accept = page.getByRole("button", { name: "Accept report" }), dialog = page.getByTestId("close-card-dialog");
    /** Opens a card once its review has loaded, which is what the footer's buttons depend on. */
    const open = async (id: string) => {
      const loaded = page.waitForResponse(response => response.url().endsWith(`/cards/${id}/review`));
      await page.goto(new URL(`/board/board/card/${id}`, server.resolvedUrls!.local[0]).href);
      await loaded;
      await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
      await page.getByRole("region", { name: "Review diff" }).waitFor();
    };
    for (const [id, number] of [["changed", 7], ["unchanged", 8]] as const) {
      await open(id);
      assert.equal(await accept.count(), 0, id);
      await page.getByRole("button", { name: /^Status: / }).click();
      await page.getByRole("menuitem", { name: /^Close without merging/ }).click();
      assert.match(await dialog.innerText(), new RegExp(`Pull request #${number} stays open and can still merge`));
    }
    await open("no-pr");
    assert.equal(await accept.count(), 0, "changed files");
    await page.getByRole("button", { name: /^Status: / }).click();
    await page.getByRole("menuitem", { name: /^Close without merging/ }).click();
    assert.doesNotMatch(await dialog.innerText(), /pull request/i);

    // Today closes a stale review from its row, with a confirmation of its own.
    Object.assign(cards[0], { reviewWait: null, reviewSince: "2026-01-01T00:00:00.000Z" });
    await page.goto(new URL("/today", server.resolvedUrls!.local[0]).href);
    await page.getByRole("region", { name: "Stale in review" }).getByRole("listitem").filter({ hasText: "Add feature" }).getByRole("button", { name: "Close" }).click();
    await page.getByText(/without merging\? Pull request #7 stays open and can still merge/).waitFor();
  } finally { await browser.close(); await server.close(); }
});
