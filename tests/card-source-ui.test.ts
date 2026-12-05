import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "./vite.js";

test("a fresh report's Follow-ups section is report text only: nothing offers or creates a follow-up card, and Details shows a card's source", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const card = { id: "card", title: "Ship the importer", body: "", repo: "/tmp/repo", source: "manual", status: "done", priority: 0, createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0, attempts: 1, reviewRounds: 0, runAgent: "", reviewAgent: "", dependsOn: [], blocked: false, idempotencyKey: "topiary-local-1234" };
    const run = { id: "run", cardId: "card", attempt: 1, status: "review", report: "Done.\n\n## Follow-ups\n- Add an index on `cards.repo`", output: "", error: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", turns: 1, turnsIncomplete: 0, startedBy: "manual", agent: "", lastActivityAt: null, ciFix: 0, failureKind: null, recoveryOf: null, retryScheduled: 0, changedFiles: null };
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": [card],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/card/runs": [run],
      "/api/boards/board/cards/card/approval": { pending: false },
      "/api/boards/board/cards/card/push-progress": null,
      "/api/boards/board/cards/card/comments": [],
      "/api/boards/board/cards/card/auto-review": [],
      "/api/boards/board/cards/card/history": [],
      "/api/boards/board/cards/card/review": { fingerprint: "a".repeat(64), files: [] },
      "/api/boards/board/cards/card/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/status": { draining: false, activeRuns: 0 },
    };
    const posts: Record<string, unknown>[] = [];
    await page.route("**/api/**", async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (request.method() === "POST" && path === "/api/boards/board/cards") {
        posts.push(request.postDataJSON());
        await route.fulfill({ status: 201, json: { ...card, id: "made", source: "follow-up" } });
        return;
      }
      // A Done card's details may poll extra read-only endpoints; answer them empty.
      await route.fulfill({ json: path in data ? data[path] : [] });
    });
    await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
    await page.getByRole("button", { name: "Expand Done lane" }).click();
    await page.getByRole("button", { name: /Ship the importer/ }).first().click();
    const report = page.getByRole("region", { name: "Agent report" });
    await report.getByText("cards.repo").waitFor();
    assert.equal(await page.getByTestId("follow-up").count(), 0, "no follow-up row");
    for (const name of ["Add to Triage", "Add to scope", "Start", "Drop"]) assert.equal(await report.getByRole("button", { name, exact: true }).count(), 0, name);
    assert.equal(posts.length, 0, "no card is created");
    await page.getByRole("tab", { name: "Details" }).click();
    const source = page.getByTestId("card-source");
    await source.waitFor();
    assert.equal((await source.textContent())?.trim(), "Sourcemanual(made before Topiary recorded sources)");
  } finally { await browser.close(); await server.close(); }
});
