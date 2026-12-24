import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "./vite.js";

test("cards show how often the agent reviewer sent them back, and say when the next request for changes goes to you", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const card = (id: string, status: string, reviewerSendBacks: number | null) => ({ id, title: `${id} card`, body: "", repo: "/tmp/repo", source: "manual", status,
      createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 0, turnsIncomplete: 0, attempts: (reviewerSendBacks ?? 0) + 1, reviewRounds: 0, runAgent: "", reviewAgent: "", reviewerSendBacks, reviewerSendBackLimit: 2 });
    const job = (attempt: number, details: string, changes: string) => ({ cardId: "limit", runId: `run-${attempt}`, state: "needs_human", details, fingerprint: "", startedAt: `2026-01-0${attempt}`,
      finishedAt: `2026-01-0${attempt}`, agent: "", interruptions: 0, requeued: 0, changes });
    const run = (attempt: number) => ({ id: `run-${attempt}`, attempt, status: "interrupted", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual", agent: "" });
    const fix = JSON.stringify([{ path: "a.ts", comment: "fix" }]);
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo", autoReviewEnabled: true }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": [card("once", "ready", 1), card("limit", "interrupted", 2), card("never", "ready", 0), card("off", "ready", null), card("finished", "done", 2)],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/limit/runs": [run(3), run(2), run(1)],
      "/api/boards/board/cards/limit/approval": { pending: false },
      "/api/boards/board/cards/limit/push-progress": null,
      "/api/boards/board/cards/limit/history": [],
      "/api/boards/board/cards/limit/discussion": { messages: [], pending: false },
      "/api/boards/board/cards/limit/comments": [],
      // Newest first, as the server lists them; the hand-off without changes is not a send-back.
      "/api/boards/board/cards/limit/auto-review": [job(3, "Needs you", ""), job(2, "Sent back to the implementer: tests still fail", fix), job(1, "Sent back to the implementer: missing a UI test", fix)],
    };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/status") { await route.fulfill({ json: { draining: false, activeRuns: 0 } }); return; }
      assert.ok(path in data, `Unexpected API request: ${path}`);
      await route.fulfill({ json: data[path] });
    });
    await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
    const tile = (id: string) => page.getByRole("button", { name: new RegExp(`${id} card`) });
    const badgeOf = (id: string) => tile(id).getByTestId("card-footer").getByTestId("send-back-count");
    await tile("once").waitFor();
    assert.equal((await badgeOf("once").textContent())?.trim(), "Sent back 1/2");
    assert.match((await badgeOf("once").getAttribute("title"))!, /After 2 send-backs, the reviewer's next request for changes comes to you\./);
    assert.equal((await badgeOf("limit").textContent())?.trim(), "Sent back 2/2", "the tile keeps the count short; the hover says what comes next");
    assert.match((await badgeOf("limit").getAttribute("title"))!, /can approve it, but if it asks for changes again, the card comes to you\./);
    // The badge sits in the footer, below the card's title.
    const titleBox = (await tile("limit").getByText("limit card", { exact: true }).boundingBox())!, badgeBox = (await badgeOf("limit").boundingBox())!;
    assert.ok(badgeBox.y >= titleBox.y + titleBox.height, `badge at y=${badgeBox.y} is not below the title ending at ${titleBox.y + titleBox.height}`);
    for (const id of ["never", "off"]) assert.equal(await tile(id).getByTestId("send-back-count").count(), 0, `${id}: no badge`);
    await page.getByRole("button", { name: "Expand Done lane" }).click();
    await tile("finished").waitFor();
    assert.equal((await badgeOf("finished").textContent())?.trim(), "Sent back 2/2", "a finished card keeps its count without the next-review wording");
    assert.doesNotMatch((await badgeOf("finished").getAttribute("title"))!, /comes to you/);
    await tile("limit").click();
    const badge = page.getByRole("dialog").getByTestId("send-back-count");
    await badge.waitFor();
    assert.equal((await badge.textContent())?.trim(), "Sent back 2/2 · next request for changes goes to you");
    await page.waitForFunction(() => document.querySelector('[role="dialog"] [data-testid="send-back-count"]')?.getAttribute("title")?.includes("2. tests still fail"));
    const title = await badge.getAttribute("title");
    assert.match(title!, /\n1\. missing a UI test\n2\. tests still fail$/, "the reasons are listed oldest first");
  } finally {
    await browser.close();
    await server.close();
  }
});

test("on a 360px screen the details row wraps so the send-back badge, review chip and repository stay inside the dialog", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
    const card = { id: "approved", title: "approved card", body: "", repo: "/tmp/a-repository-with-a-long-name", source: "manual", status: "review", createdAt: "2026-01-01", updatedAt: "2026-01-01",
      turns: 0, turnsIncomplete: 0, attempts: 3, reviewRounds: 0, runAgent: "", reviewAgent: "", reviewerSendBacks: 2, reviewerSendBackLimit: 2, reviewWait: null, reviewAction: "agent_approved" };
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: card.repo, autoReviewEnabled: true }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/cards": [card],
      "/api/boards/board/cards/approved/approval": { pending: false },
      "/api/boards/board/cards/approved/push-progress": null,
      "/api/boards/board/cards/approved/review": { fingerprint: "a".repeat(64), files: [] },
      "/api/boards/board/cards/approved/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/status": { draining: false, activeRuns: 0 },
    };
    // A Review card's details poll more read-only endpoints (runs, history, jobs); answer them empty.
    await page.route("**/api/**", route => route.fulfill({ json: data[new URL(route.request().url()).pathname] ?? [] }));
    await page.goto(new URL("/board/board/card/approved", server.resolvedUrls!.local[0]).href);
    const dialog = page.getByRole("dialog");
    const badge = dialog.getByTestId("send-back-count");
    await badge.waitFor();
    assert.equal((await badge.textContent())?.trim(), "Sent back 2/2 · next request for changes goes to you");
    await dialog.getByTestId("review-action-chip").waitFor();
    const box = (await dialog.boundingBox())!;
    for (const [name, item] of [["badge", badge], ["review chip", dialog.getByTestId("review-action-chip")], ["repository", dialog.getByText("a-repository-with-a-long-name", { exact: true })]] as const) {
      const part = (await item.boundingBox())!;
      assert.ok(part.x >= box.x && part.x + part.width <= box.x + box.width, `${name} spans x=${part.x}..${part.x + part.width}, outside the dialog's ${box.x}..${box.x + box.width}`);
      assert.ok(await item.evaluate(node => node.scrollWidth <= node.clientWidth), `${name} is clipped`);
    }
    // Wrapping moves whole items to the next line instead of squeezing them into narrow columns.
    const height = async (item: typeof badge) => (await item.boundingBox())!.height;
    // Two lines are about 36px and three about 52px.
    assert.ok(await height(badge) < 44, `the badge is ${await height(badge)}px tall, more than two lines`);
    const repository = dialog.getByText("a-repository-with-a-long-name", { exact: true });
    assert.ok(await height(repository) <= 20, `the repository name is ${await height(repository)}px tall, more than one line`);
    assert.ok(box.x + box.width <= 360, `the dialog ends at x=${box.x + box.width}, past the 360px screen`);
  } finally {
    await browser.close();
    await server.close();
  }
});
