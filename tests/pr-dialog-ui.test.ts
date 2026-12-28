import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { createServer } from "./vite.js";

test("github-pr Approve shows the drafted PR, flags a title the semantic check rejects, and sends the edited draft", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const fingerprint = "a".repeat(64);
    const sent: { path: string; body: unknown }[] = [];
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname, method = route.request().method();
      if (method === "POST") sent.push({ path, body: route.request().postDataJSON() });
      const data: Record<string, unknown> = {
        "/api/boards": [{ id: "board", repo: "/tmp/repo", integration: "github-pr", remoteUrl: "https://github.com/acme/widgets" }],
        "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "dark" },
        "/api/boards/board/cards": [{ id: "card", title: "Review card", body: "Card body", repo: "/tmp/repo", source: "manual", status: "review", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0 }],
        "/api/boards/board/conflicts": [],
        "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
        "/api/boards/board/cards/card/approval": { pending: false },
        "/api/boards/board/cards/card/comments": [],
        "/api/boards/board/cards/card/auto-review": [],
        "/api/boards/board/cards/card/review": { fingerprint, files: [{ path: "a.ts", patch: "@@ -0,0 +1 @@\n+a\n" }] },
        "/api/boards/board/cards/card/pr-draft": { title: "feat(web): add a", body: "## Staging QA\n\nNo manual step: fixture", source: "agent", problem: "", templatePath: ".github/PULL_REQUEST_TEMPLATE.md",
          semantic: { types: ["feat", "fix"], scopes: ["web", "api"], requireScope: false, source: ".github/workflows/semantic-pr.yml" } },
        "/api/boards/board/cards/card/approve": { id: "card" },
      };
      if (!(path in data)) return route.fulfill({ json: [] });
      await route.fulfill({ json: data[path] });
    });
    await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
    await page.getByRole("button", { name: /Review card/ }).click();
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    await page.getByText("Changed files (1)").waitFor();
    await page.getByRole("button", { name: "Open PR…" }).click();
    const dialog = page.getByRole("dialog", { name: "Open pull request" });
    const title = dialog.getByRole("textbox", { name: "Pull request title" });
    await title.waitFor();
    assert.equal(await title.inputValue(), "feat(web): add a");
    assert.equal(await dialog.getByRole("textbox", { name: "Pull request body" }).inputValue(), "## Staging QA\n\nNo manual step: fixture");
    await dialog.getByText(/Drafted by the agent from \.github\/PULL_REQUEST_TEMPLATE\.md and \.github\/workflows\/semantic-pr\.yml/).waitFor();
    assert.deepEqual(sent.find(item => item.path.endsWith("/pr-draft"))?.body, { fingerprint });

    await title.fill("feat(mobile): add a");
    await dialog.getByText('Unknown scope "mobile"; use one of web, api').waitFor();
    assert.equal(await dialog.getByRole("button", { name: "Open PR" }).isDisabled(), true);
    await title.fill("fix(api): add a");
    await dialog.getByRole("textbox", { name: "Pull request body" }).fill("TODO (operator): choose the rollout date");
    await dialog.getByText('The description needs something from you: "TODO (operator): choose the rollout date"').waitFor();
    await dialog.getByRole("textbox", { name: "Pull request body" }).fill("Edited body");
    await dialog.getByText("The description needs something from you").waitFor({ state: "detached" });
    await dialog.getByRole("button", { name: "Open PR" }).click();
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(sent.find(item => item.path.endsWith("/approve"))?.body, { fingerprint, title: "fix(api): add a", body: "Edited body" });
  } finally { await browser.close(); await server.close(); }
});

test("Push to PR pushes to the open PR without asking first", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const fingerprint = "b".repeat(64);
    const sent: { path: string; body: unknown }[] = [], dialogs: string[] = [];
    // Playwright dismisses a confirm nobody handles, which would cancel the approval.
    page.on("dialog", dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname, method = route.request().method();
      if (method === "POST") sent.push({ path, body: route.request().postDataJSON() });
      const data: Record<string, unknown> = {
        "/api/boards": [{ id: "board", repo: "/tmp/repo", integration: "github-pr", remoteUrl: "https://github.com/acme/widgets" }],
        "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "dark" },
        "/api/boards/board/cards": [{ id: "card", title: "Review card", body: "Card body", repo: "/tmp/repo", source: "manual", status: "review", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0, prNumber: 39, prState: "OPEN", prUrl: "https://github.com/acme/widgets/pull/39" }],
        "/api/boards/board/conflicts": [],
        "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 2, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
        "/api/boards/board/cards/card/approval": { pending: false },
        "/api/boards/board/cards/card/comments": [],
        "/api/boards/board/cards/card/auto-review": [],
        "/api/boards/board/cards/card/review": { fingerprint, pullRequestHead: "lacks", files: [{ path: "a.ts", patch: "@@ -0,0 +1 @@\n+a\n" }] },
        "/api/boards/board/cards/card/approve": { id: "card" },
      };
      if (!(path in data)) return route.fulfill({ json: [] });
      await route.fulfill({ json: data[path] });
    });
    await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
    await page.getByRole("button", { name: /Review card/ }).click();
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    await page.getByText("Changed files (1)").waitFor();
    const approved = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/approve"));
    await page.getByRole("button", { name: "Push to PR #39" }).click();
    await approved;
    assert.deepEqual(dialogs, []);
    assert.deepEqual(sent.find(item => item.path.endsWith("/approve"))?.body, { fingerprint });
  } finally { await browser.close(); await server.close(); }
});

test("the PR dialog shows the push's live hook output, then the refused push's error with its line breaks", async () => {
  const server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const fingerprint = "a".repeat(64);
    let push: unknown = null, releaseApprove = () => {};
    const approveHeld = new Promise<void>(resolve => { releaseApprove = resolve; });
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/push-progress")) return route.fulfill({ json: push });
      if (path.endsWith("/approve")) {
        push = { step: "Pushing topiary/card (the repository's pre-push hooks run first)", log: ["==> knip: Unused files", "Unused exports (1)"], startedAt: new Date().toISOString(), finishedAt: null, error: null };
        await approveHeld;
        return route.fulfill({ status: 400, json: { error: "push failed: the repository's pre-push hook refused it.\n\nUnused exports (1)\ncountryCode  placeEvidence.ts:79:17" } });
      }
      const data: Record<string, unknown> = {
        "/api/boards": [{ id: "board", repo: "/tmp/repo", integration: "github-pr", remoteUrl: "https://github.com/acme/widgets" }],
        "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "dark" },
        "/api/boards/board/cards": [{ id: "card", title: "Review card", body: "Card body", repo: "/tmp/repo", source: "manual", status: "review", createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0 }],
        "/api/boards/board/conflicts": [],
        "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 1, status: "review", output: "", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual" }],
        "/api/boards/board/cards/card/approval": { pending: false },
        "/api/boards/board/cards/card/review": { fingerprint, files: [{ path: "a.ts", patch: "@@ -0,0 +1 @@\n+a\n" }] },
        "/api/boards/board/cards/card/pr-draft": { title: "feat: add a", body: "Body", source: "card", problem: "", templatePath: "", semantic: null },
      };
      await route.fulfill({ json: path in data ? data[path] : [] });
    });
    await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
    await page.getByRole("button", { name: /Review card/ }).click();
    await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
    await page.getByText("Changed files (1)").waitFor();
    await page.getByRole("button", { name: "Open PR…" }).click();
    const dialog = page.getByRole("dialog", { name: "Open pull request" });
    await dialog.getByRole("button", { name: "Open PR" }).click();
    await dialog.getByText("Pushing topiary/card (the repository's pre-push hooks run first)").waitFor();
    await dialog.getByText(/==> knip: Unused files\nUnused exports \(1\)/).waitFor();
    push = { ...(push as object), finishedAt: new Date().toISOString(), error: "push failed" };
    releaseApprove();
    await dialog.getByText("push failed: the repository's pre-push hook refused it.", { exact: true }).waitFor();
    assert.equal(await dialog.locator("pre", { hasText: "countryCode" }).innerText(), "Unused exports (1)\ncountryCode  placeEvidence.ts:79:17");
    await dialog.getByText(/Push output \(.*failed after/).waitFor();
  } finally { await browser.close(); await server.close(); }
});
