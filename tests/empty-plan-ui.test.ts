import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright";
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

const card = { id: "hotspot", title: "Plan fixes for files that keep conflicting", body: "", repo: "/tmp/repo", source: "conflict-hotspot", status: "review", priority: 0, createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0, attempts: 1, reviewRounds: 0, runAgent: "", reviewAgent: "", planOnly: true };

test("a plan report with an empty topiary-plan list shows a no-op, with no Create cards button", async () => {
  const page = await browser.newPage();
  const report = "`docs/a.md`: ordinary churn, no fix.\n\n```topiary-plan\n[]\n```";
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo", icon: "sprinkle_donut", color: "violet", remoteUrl: "", integration: "local" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": [card],
      "/api/boards/board/cards/hotspot/runs": [{ id: "run", attempt: 1, status: "review", output: "", report, error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
      "/api/boards/board/cards/hotspot/approval": { pending: false },
      "/api/boards/board/cards/hotspot/review": { fingerprint: "a".repeat(64), files: [] },
    };
    await route.fulfill({ json: path in data ? data[path] : [] });
  });
  try {
    await page.goto(new URL("/board/board", url).href);
    await page.getByRole("button", { name: /Plan fixes for files/ }).click();
    const panel = page.getByRole("region", { name: "Plan report" });
    await panel.getByText("No subtasks: the plan needs no new cards.").waitFor();
    assert.equal(await panel.getByRole("button", { name: /Create .* cards/ }).count(), 0);
    assert.equal(await panel.locator(".text-destructive").count(), 0, "an empty plan is not an error");
  } finally { await page.close(); }
});
