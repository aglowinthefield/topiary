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

const patch = (path: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,1 @@\n-const a  =  1\n+const a = 1;\n`;
const worktree = "/home/me/.local/share/topiary/worktrees/card";

test("a diff past the display budget lists every file, points to the worktree for those without a patch, and can be closed without merging", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const shown = ["src/a.ts", "src/b.ts", "src/c.ts"], omitted = ["src/d.ts", "src/e.ts"];
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/close")) return route.fulfill({ json: { id: "card", title: "Reformat the repo", body: "", repo: "/tmp/repo", source: "manual", status: "done", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", turns: 1, turnsIncomplete: 0 } });
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo", autoCollapseEmptySwimlanes: false }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": [{ id: "card", title: "Reformat the repo", body: "", repo: "/tmp/repo", source: "manual", status: "review", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", turns: 1, turnsIncomplete: 0 }],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree, report: null, startedAt: "2026-01-02T12:00:00.000Z", finishedAt: "2026-01-02T13:00:00.000Z", startedBy: "manual" }],
      "/api/boards/board/cards/card/approval": { pending: false },
      "/api/boards/board/cards/card/review": { fingerprint: "e".repeat(64), files: [...shown.map(path => ({ path, patch: patch(path) })), ...omitted.map(path => ({ path, patch: null }))] },
    };
    await route.fulfill({ json: path in data ? data[path] : [] });
  });
  try {
    await page.goto(new URL("/board/board", url).href);
    await page.getByRole("button", { name: /Reformat the repo/ }).click();
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    const diff = page.getByRole("region", { name: "Review diff" });
    await diff.getByText("Changed files (5)").waitFor();
    const notice = diff.getByRole("status");
    assert.match(await notice.innerText(), /^2 of 5 files have no patch here/);
    assert.equal(await notice.locator("code").innerText(), worktree);
    for (const path of shown) assert.ok(await diff.getByRole("button", { name: path }).count() >= 1, `${path} jumps to its patch`);
    for (const path of omitted) {
      assert.equal(await diff.getByRole("button", { name: path }).count(), 0, `${path} has no patch to jump to`);
      assert.equal(await diff.getByRole("listitem").filter({ hasText: path }).innerText(), `${path} · no patch`);
    }
    assert.equal(await page.getByRole("button", { name: "Merge into local main" }).count(), 1, "the diff can still be approved");
    const closed = page.waitForRequest(request => request.url().endsWith("/cards/card/close"));
    await page.getByRole("button", { name: /^Status: / }).click();
    await page.getByRole("menuitem", { name: /^Close without merging/ }).click();
    await page.getByTestId("close-card-dialog").getByRole("button", { name: "Not needed" }).click();
    assert.deepEqual((await closed).postDataJSON(), { reason: "not-needed" });
  } finally { await page.close(); }
});
