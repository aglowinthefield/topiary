import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "./vite.js";

test("a card whose merge only unresolved review threads block is your turn, and links to the pull request to resolve them", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const prUrl = "https://github.com/acme/widgets/pull/39";
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      const data: Record<string, unknown> = {
        "/api/boards": [{ id: "board", repo: "/tmp/repo", integration: "github-pr", remoteUrl: "https://github.com/acme/widgets" }],
        "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "dark" },
        "/api/boards/board/cards": [{ id: "card", title: "Threads card", body: "", repo: "/tmp/repo", source: "manual", status: "review", priority: 0, createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0,
          attempts: 1, reviewRounds: 0, runAgent: "", reviewAgent: "", dependsOn: [], blocked: false, reviewWait: null, reviewAction: "resolve_threads", prNumber: 39, prState: "OPEN", prChecks: "passing", prUrl, prError: null, prUnresolvedThreads: 2 }],
        "/api/boards/board/conflicts": [],
        "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
        "/api/boards/board/cards/card/approval": { pending: false },
        "/api/boards/board/cards/card/push-progress": null,
        "/api/boards/board/cards/card/review": { fingerprint: "a".repeat(64), files: [{ path: "a.ts", patch: "@@ -0,0 +1 @@\n+a\n" }] },
      };
      await route.fulfill({ json: path in data ? data[path] : [] });
    });
    await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
    const badge = page.getByTestId("activity-badge");
    assert.equal(await badge.textContent(), "Resolve threads");
    assert.match((await badge.getAttribute("title"))!, /only unresolved review threads stop the pull request merging/);

    await page.getByRole("button", { name: /Threads card/ }).click();
    await page.getByRole("tab", { name: "Details" }).click();
    const note = page.getByTestId("pr-threads");
    assert.equal(await note.textContent(), "Merging waits on you: 2 unresolved review threads. Resolve them on GitHub");
    assert.equal(await note.getByRole("link", { name: "Resolve them on GitHub" }).getAttribute("href"), prUrl);
  } finally { await browser.close(); await server.close(); }
});
