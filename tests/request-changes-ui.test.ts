import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "./vite.js";

test("after Request changes, the review says whether the next attempt is queued or needs Run again", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const card = { id: "card", title: "Rework", body: "", repo: "/tmp/repo", source: "manual", status: "review", priority: 0, createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0,
      reviewWait: null as string | null, startQueued: false, startQueuedForSlot: false, blocked: false };
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo", integration: "github-pr", remoteUrl: "https://github.com/acme/widgets" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": [card],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
      "/api/boards/board/cards/card/approval": { pending: false },
      "/api/boards/board/cards/card/comments": [{ id: "comment", cardId: "card", runId: "run", fingerprint: "a".repeat(64), path: "a.ts", line: 1, fileLine: 1, kind: "add", code: "a", body: "please rename the helper", state: "requested", createdAt: "2026-01-01" }],
      "/api/boards/board/cards/card/auto-review": [],
      "/api/boards/board/cards/card/review": { fingerprint: "a".repeat(64), files: [{ path: "a.ts", patch: "@@ -0,0 +1 @@\n+a\n" }] },
    };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      await route.fulfill({ json: path in data ? data[path] : [] });
    });
    const note = async (state: Partial<typeof card>) => {
      Object.assign(card, state);
      await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
      await page.getByRole("button", { name: /Rework/ }).click();
      await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
      const text = page.getByTestId("changes-requested-note");
      await text.waitFor();
      return (await text.textContent())?.trim();
    };
    const manualRetry = /did not start\. Run again/;

    const queued = await note({ reviewWait: "rerun_queued", startQueued: true, startQueuedForSlot: true });
    assert.equal(queued, "Changes requested; the next attempt starts when a run slot frees.");
    assert.equal(await page.getByText(manualRetry).count(), 0, "no manual-retry warning while the attempt is queued");
    assert.equal(await page.getByTestId("start-queued-badge").textContent(), "Queued, starts when a run finishes");

    const heldByGitHub = await note({ reviewWait: "github", startQueued: true, startQueuedForSlot: true });
    assert.equal(heldByGitHub, "Changes requested; the next attempt starts once the pull request stops waiting on GitHub and a run slot frees.");
    assert.equal(await page.getByText(manualRetry).count(), 0);

    assert.match(await note({ reviewWait: null, startQueued: false, startQueuedForSlot: false }) ?? "", manualRetry, "nothing queued still asks for Run again");

    // No run starts while a dependency is unfinished (runs/I1): the note says the feedback is saved, not sent.
    assert.equal(await note({ blocked: true }), "Topiary saved your requested changes without starting a run, because this card waits on unfinished cards. Run again once they are Done to send Pi your feedback.");
    assert.equal(await note({ blocked: true, reviewWait: "rerun_queued", startQueued: true, startQueuedForSlot: true }), "Changes requested; the next attempt starts once the cards this one waits on are Done.");
    assert.equal(await page.getByTestId("start-queued-badge").textContent(), "Queued, starts once the cards it waits on are Done");
  } finally { await browser.close(); await server.close(); }
});

test("a reply on a card waiting on dependencies is saved without promising a run", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const fingerprint = "a".repeat(64);
    const card = { id: "card", title: "Rework", body: "", repo: "/tmp/repo", source: "manual", status: "review", priority: 0, createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0,
      attempts: 1, reviewWait: null, startQueued: false, startQueuedForSlot: false, dependsOn: ["parent"], blocked: true };
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": [card],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", report: "Which name should the helper have?", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
      "/api/boards/board/cards/card/approval": { pending: false },
      "/api/boards/board/cards/card/review": { fingerprint, files: [{ path: "a.ts", patch: "@@ -0,0 +1 @@\n+a\n" }] },
    };
    const posts: [string, unknown][] = [];
    await page.route("**/api/**", async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (request.method() === "POST") {
        posts.push([path, request.postDataJSON()]);
        await route.fulfill({ json: path.endsWith("/comments") ? { id: "c", cardId: "card", runId: "run", fingerprint, path: "", line: 0, body: "Call it parse", state: "draft", createdAt: "2026-01-01" } : [] });
        return;
      }
      await route.fulfill({ json: path in data ? data[path] : [] });
    });
    await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
    await page.getByRole("button", { name: /Rework/ }).click();
    const reply = page.getByLabel("Reply to the agent");
    await reply.waitFor();
    assert.equal(await page.getByRole("button", { name: "Send reply and run again" }).count(), 0, "no button promises a run");
    assert.equal((await page.getByTestId("blocked-reply-note").textContent())?.replace(/\s+/g, " ").trim(),
      "This card waits on unfinished cards, so Topiary saves your reply without starting a run. Run again once they are Done to send it to Pi.");
    await reply.fill("Call it parse");
    await page.getByRole("button", { name: "Save reply" }).click();
    while (posts.length < 2) await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(posts.map(([path]) => path), ["/api/boards/board/cards/card/comments", "/api/boards/board/cards/card/request-changes"], "the reply is saved as requested changes");
  } finally { await browser.close(); await server.close(); }
});
