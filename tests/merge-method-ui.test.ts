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

const head = "7".repeat(40);
type Fields = { mergeMethod: string | null; mergeMethodChosen: boolean };

/**
 * A github-pr board with one green PR. `onMerge` answers the merge button; the settings PATCH follows the request.
 * Returns the page, the settings PATCH bodies and the merge request bodies it sent, and a setter for the board.
 */
async function open(path: string, fields: Fields, onMerge: (body: unknown) => { status: number; json: unknown } = () => ({ status: 200, json: { outcome: "queued" } })) {
  const page: Page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const patches: unknown[] = [], mergeBodies: unknown[] = [];
  let board = { id: "board", repo: "/tmp/widgets", icon: "juniper", color: "violet", remoteUrl: "https://github.com/acme/widgets", integration: "github-pr", autoReviewEnabled: false, autoPickupEnabled: false, pickupConcurrency: 2, pickupDailyLimit: 6, autoMergeEnabled: true, autoMergePausedSha: "", ...fields };
  let pulls = [{ number: 7, title: "Add widgets", url: "https://github.com/acme/widgets/pull/7", headRefName: "topiary/c1", headRefOid: head, isDraft: false, updatedAt: "2025-01-01T00:00:00Z", checks: "passing", card: null }];
  await page.route("**/api/**", async route => {
    const at = new URL(route.request().url()).pathname;
    if (at === "/api/boards/board/settings" && route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      patches.push(body);
      // The server reads main's config again when the operator goes back to it.
      board = body.mergeMethod === null ? { ...board, mergeMethod: "mergify", mergeMethodChosen: false } : { ...board, mergeMethod: body.mergeMethod, mergeMethodChosen: true };
      await route.fulfill({ json: board });
      return;
    }
    if (at === "/api/boards/board/pull-requests/7/merge") {
      const body = route.request().postDataJSON();
      mergeBodies.push(body);
      const answer = onMerge(body);
      await route.fulfill({ status: answer.status, json: answer.json });
      return;
    }
    const data: Record<string, unknown> = {
      "/api/boards": [board],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
      "/api/boards/board/pull-requests": pulls,
    };
    await route.fulfill({ json: at in data ? data[at] : [] });
  });
  await page.goto(new URL(path, url).href);
  return { page, patches, mergeBodies, setBoard: (next: Fields) => { board = { ...board, ...next }; }, setHead: (next: string) => { pulls = pulls.map(pr => ({ ...pr, headRefOid: next })); } };
}

test("merge method UI: settings show what main's config says, and the operator overrides it or goes back to it", async () => {
  const { page, patches } = await open("/board/board", { mergeMethod: "mergify", mergeMethodChosen: false });
  try {
    await page.getByRole("button", { name: "Edit /tmp/widgets" }).click();
    const select = page.getByRole("combobox", { name: "How pull requests merge" });
    assert.equal(await select.inputValue(), "detect");
    assert.equal(await select.locator("option:checked").textContent(), "From main's config (Comment @mergifyio queue)");
    await select.selectOption("direct");
    await page.waitForFunction(() => (document.querySelector('select[aria-label="How pull requests merge"]') as HTMLSelectElement)?.value === "direct");
    await select.selectOption("detect");
    await page.waitForFunction(() => (document.querySelector('select[aria-label="How pull requests merge"]') as HTMLSelectElement)?.value === "detect");
    assert.deepEqual(patches, [{ mergeMethod: "direct" }, { mergeMethod: null }]);
  } finally { await page.close(); }
});

test("merge method UI: an unread method says so and the merge button waits for it", async () => {
  const { page } = await open("/board/board/pulls", { mergeMethod: null, mergeMethodChosen: false });
  try {
    const button = page.locator("[data-pr='7']").getByRole("button", { name: "Queue merge" });
    await button.waitFor();
    assert.equal(await button.isDisabled(), true);
    assert.equal(await button.getAttribute("title"), "Topiary has not read how this repository merges pull requests yet");
  } finally { await page.close(); }
});

test("merge method UI: a click after main's config changed is refused, and the row then offers what a press does now", async () => {
  const refusal = "This repository's pull requests now merge with a direct squash merge, not @mergifyio queue, so nothing was merged. Check pull request #7 and press again";
  let ctx!: Awaited<ReturnType<typeof open>>;
  ctx = await open("/board/board/pulls", { mergeMethod: "mergify", mergeMethodChosen: false }, () => {
    // The server found main's config changed: it refuses, and the board now merges directly.
    ctx.setBoard({ mergeMethod: "direct", mergeMethodChosen: false });
    return { status: 409, json: { error: refusal } };
  });
  const { page, mergeBodies } = ctx;
  try {
    const row = page.locator("[data-pr='7']");
    await row.getByRole("button", { name: "Queue merge" }).click();
    await page.getByRole("alert").filter({ hasText: refusal }).waitFor();
    await row.getByRole("button", { name: "Merge", exact: true }).waitFor();
    assert.equal(await row.getByText("Queued").count(), 0, "a refused click is not shown as queued");
    assert.equal(await row.getByRole("button", { name: "Merge", exact: true }).getAttribute("title"), `Squash-merges the pull request at ${head.slice(0, 12)}`);
    assert.deepEqual(mergeBodies, [{ url: "https://github.com/acme/widgets/pull/7", method: "mergify", head }]);
  } finally { await page.close(); }
});

test("merge method UI: a posted queue command says only that, not that the PR is queued", async () => {
  const { page } = await open("/board/board/pulls", { mergeMethod: "mergify", mergeMethodChosen: false }, () => ({ status: 200, json: { outcome: "posted" } }));
  try {
    const row = page.locator("[data-pr='7']");
    await row.getByRole("button", { name: "Queue merge" }).click();
    await row.getByRole("status").filter({ hasText: "Queue command posted" }).waitFor();
    assert.equal(await row.getByText("Queued", { exact: true }).count(), 0, "the queue's acceptance is not claimed");
    assert.equal(await row.getByRole("button", { name: "Queue merge" }).count(), 0, "the same head is not queued twice");
  } finally { await page.close(); }
});

test("merge method UI: a press that left the PR open says so and keeps the button", async () => {
  const { page, mergeBodies } = await open("/board/board/pulls", { mergeMethod: "direct", mergeMethodChosen: false }, () => ({ status: 200, json: { outcome: "open" } }));
  try {
    const row = page.locator("[data-pr='7']");
    await row.getByRole("button", { name: "Merge", exact: true }).click();
    await row.getByRole("status").filter({ hasText: "Still open" }).waitFor();
    const button = row.getByRole("button", { name: "Merge", exact: true });
    assert.equal(await button.isEnabled(), true);
    await button.click();
    await page.waitForFunction(() => document.querySelectorAll("[data-pr='7'] [role=status]").length === 1);
    assert.equal(mergeBodies.length, 2, "the button can be pressed again");
  } finally { await page.close(); }
});

test("merge method UI: a result at one head does not hide the button once the list shows a new head", async () => {
  const ctx = await open("/board/board/pulls", { mergeMethod: "mergify", mergeMethodChosen: false }, () => {
    // Someone pushed while the comment was posted; the list Topiary reloads after the press shows the new head.
    ctx.setHead("9".repeat(40));
    return { status: 200, json: { outcome: "posted" } };
  });
  const { page } = ctx;
  try {
    const row = page.locator("[data-pr='7']");
    // The list the page reloads after the press: by then the result is shown, so the wait below sees it go.
    let pressed = false;
    const reloaded = page.waitForResponse(response => {
      const at = new URL(response.url()).pathname;
      if (at === "/api/boards/board/pull-requests/7/merge") pressed = true;
      return pressed && at === "/api/boards/board/pull-requests";
    });
    await row.getByRole("button", { name: "Queue merge" }).click();
    await reloaded;
    await page.waitForFunction(() => document.querySelector("[data-pr='7'] button[title*='Comments']") !== null && !document.querySelector("[data-pr='7'] [role=status]"));
    assert.equal(await row.getByText("Queue command posted").count(), 0);
    assert.equal(await row.getByRole("button", { name: "Queue merge" }).isEnabled(), true);
  } finally { await page.close(); }
});
