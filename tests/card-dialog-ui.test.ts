import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "./vite.js";

let server: ViteDevServer;
let browser: Browser;
before(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await server?.close(); });

const fingerprint = "a".repeat(64);
const lineDraft = { id: "line", cardId: "card", runId: "run", fingerprint, path: "a.ts", line: 1, fileLine: 1, kind: "add", code: "a", body: "Rename this", state: "draft", createdAt: "2026-01-02" };
type Options = { card?: object; run?: object; board?: object; review?: object; comments?: object[]; messages?: object[]; layout?: string; width?: number; refuse?: string; reviewFails?: boolean; hold?: Promise<void> };

/** Opens the card over a server that keeps comments, questions and files. `posts` is every change the page asked for. */
async function open(options: Options = {}) {
  const page = await browser.newPage({ viewport: { width: options.width ?? 1280, height: 844 } });
  page.setDefaultTimeout(8000);
  const posts: [string, unknown][] = [], comments: object[] = [...options.comments ?? []];
  const discussion = { messages: [...options.messages ?? []] as object[], pending: false };
  const card = { id: "card", title: "Reviewed card", body: "", repo: "/tmp/repo", source: "manual", status: "review", priority: 0, createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 1, turnsIncomplete: 0, attempts: 1, reviewRounds: 0, dependsOn: [], blocked: false, startQueued: false, ...options.card };
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname, name = path.replace("/api/boards/board/cards/card/", "");
    if (request.method() !== "GET") {
      const input = name.startsWith("attachments") ? null : request.postDataJSON();
      if (path !== "/api/boards/board/seen" && !path.endsWith("/seen")) posts.push([name, input]);
      if (options.refuse === name) return route.fulfill({ status: 409, json: { error: "The server refused this" } });
      if (name === "comments") { comments.push({ ...lineDraft, id: `c${comments.length}`, ...input, code: "" }); return route.fulfill({ json: comments.at(-1) }); }
      if (name === "request-changes") return route.fulfill({ json: comments.map(item => ({ ...item, state: "requested" })) });
      if (name.startsWith("attachments")) await options.hold;
      if (name.startsWith("attachments")) return route.fulfill({ json: { id: "file", cardId: "card", messageId: null, name: "shot.txt", type: "text/plain", size: 4, createdAt: "2026-01-02", runId: null } });
      if (name === "discussion") { discussion.messages.push({ id: "q", cardId: "card", role: "user", body: input.message, createdAt: "2026-01-03", attachments: [] }); discussion.pending = true; return route.fulfill({ json: discussion.messages.at(-1) }); }
      if (name === "status") Object.assign(card, input);
      return route.fulfill({ json: card });
    }
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo", integration: "github-pr", mergeMethod: "direct", autoMergeEnabled: false, autoPickupEnabled: true, remoteUrl: "https://github.com/acme/widgets", ...options.board }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: options.layout ?? "dialog", theme: "default" },
      "/api/boards/board/cards": [card],
    };
    const own: Record<string, unknown> = {
      runs: [{ id: "run", attempt: 1, status: card.status === "running" || card.status === "failed" ? card.status : "review", output: "", report: "The report.", error: null, worktree: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", startedBy: "manual", ...options.run }],
      approval: { pending: false }, comments, discussion, "push-progress": null,
      review: { fingerprint, pullRequestHead: null, files: [{ path: "a.ts", patch: "@@ -0,0 +1 @@\n+a\n" }], ...options.review },
    };
    if (options.reviewFails && name === "review") return route.fulfill({ status: 500, json: { error: "Git failed" } });
    await route.fulfill({ json: data[path] ?? (name in own ? own[name] : []) });
  });
  await page.goto(new URL("/board/board/card/card", server.resolvedUrls!.local[0]).href);
  await page.getByRole("dialog").getByRole("heading", { name: "Reviewed card" }).waitFor();
  return { page, posts, button: (name: string | RegExp) => page.getByRole("button", { name, exact: true }), box: page.getByRole("textbox", { name: "Message" }) };
}
const idle = (page: Page) => page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
async function sent(posts: [string, unknown][], count: number) {
  for (let i = 0; posts.length < count && i < 250; i++) await new Promise(resolve => setTimeout(resolve, 20));
  return posts;
}
const draftPr = { prNumber: 7, prState: "OPEN", prDraft: true, prUrl: "https://github.com/acme/widgets/pull/7" };

test("an empty box offers one main button named after its result; text swaps it for Request changes and Ask", async () => {
  const { page, posts, button, box } = await open({ card: draftPr, review: { pullRequestHead: "same" } });
  try {
    await button("Mark PR #7 ready").waitFor();
    assert.equal(await page.getByTestId("approve-says").textContent(), "Takes the pull request out of draft. It already has this work. This doesn't merge it.");
    for (const name of ["Request changes", "Ask", "Run again"]) assert.equal(await button(name).count(), 0, name);
    assert.equal(await page.getByRole("tab", { name: "Discuss" }).count(), 0);
    await box.fill("Keep the retry");
    await page.getByText("Request changes starts a new run with your message. Ask only gets an answer.").waitFor();
    assert.equal(await button("Mark PR #7 ready").count(), 0);
    await box.fill("");
    await button("Mark PR #7 ready").click();
    assert.deepEqual(await sent(posts, 1), [["approve", { fingerprint }]]);
  } finally { await page.close(); }
});

test("Ask posts a question and shows it under the report, and starts nothing", async () => {
  const { page, posts, button, box } = await open({ messages: [{ id: "old", cardId: "card", role: "agent", body: "An earlier answer", createdAt: "2026-01-01", attachments: [] }] });
  try {
    const conversation = page.getByRole("region", { name: "Conversation" });
    await conversation.getByText("An earlier answer").waitFor();
    await box.fill("Why a retry?");
    await button("Ask").click();
    await conversation.getByText("Why a retry?").waitFor();
    await conversation.getByText("The agent is answering…").waitFor();
    assert.equal(await box.inputValue(), "");
    await box.fill("And why three?");
    assert.equal(await button("Ask").isDisabled(), true, "one question at a time");
    assert.equal(await button("Request changes").isEnabled(), true);
    assert.deepEqual(posts, [["discussion", { message: "Why a retry?", attachmentIds: [] }]]);
  } finally { await page.close(); }
});

test("Ctrl+Enter requests changes with the message, its files and the draft line comments", async () => {
  const { page, posts, box } = await open({ comments: [lineDraft] });
  try {
    await page.locator('input[type="file"]').last().setInputFiles({ name: "shot.txt", mimeType: "text/plain", buffer: Buffer.from("shot") });
    await page.getByRole("dialog").getByText("shot.txt").first().waitFor();
    await box.fill("Match the screenshot");
    await page.getByText(/with your message and your 1 draft comment\./).waitFor();
    await box.press("Control+Enter");
    assert.deepEqual((await sent(posts, 3)).slice(1), [["comments", { fingerprint, path: "", line: 0, body: "Match the screenshot\n\nAttached files: shot.txt" }], ["request-changes", { fingerprint }]]);
  } finally { await page.close(); }
});

test("draft line comments alone offer Request changes instead of approving", async () => {
  const { page, posts, button } = await open({ comments: [lineDraft] });
  try {
    await button("Request changes").waitFor();
    assert.deepEqual([await button("Ask").count(), await button("Open PR…").count()], [0, 0]);
    await button("Request changes").click();
    assert.deepEqual(await sent(posts, 1), [["request-changes", { fingerprint }]]);
  } finally { await page.close(); }
});

test("a refused request keeps the message as one draft, and a retry does not send it twice", async () => {
  const { page, posts, button, box } = await open({ refuse: "request-changes" });
  try {
    await box.fill("Keep the retry");
    await button("Request changes").click();
    await page.getByRole("dialog").getByText("The server refused this").waitFor();
    await button("Request changes").click();
    assert.deepEqual((await sent(posts, 3)).map(([name]) => name), ["comments", "request-changes", "request-changes"]);
  } finally { await page.close(); }
});

for (const layout of ["dialog", "side"]) test(`the status menu works by keyboard, Escape closes only the menu, and Move to Ready takes the message along (${layout})`, async () => {
  const { page, posts, button, box } = await open({ layout });
  try {
    await button("Open PR…").waitFor();
    await box.fill("Keep the retry");
    const trigger = page.getByRole("button", { name: /^Status: review/ }), menu = page.getByRole("menu");
    await trigger.focus();
    await page.keyboard.press("Enter");
    await menu.waitFor();
    assert.deepEqual(await menu.getByRole("menuitem").evaluateAll(items => items.map(item => item.firstElementChild!.textContent)), ["Move to Ready", "Close without merging"]);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    await idle(page);
    assert.equal(await page.getByRole("dialog").count(), 1, "the card stays open");
    assert.equal(await trigger.evaluate(item => item === document.activeElement), true, "focus returns to the status");
    await page.keyboard.press("ArrowDown");
    await menu.getByText("Your unsent message and draft comments go to Pi.").waitFor();
    await page.keyboard.press("Enter");
    assert.deepEqual(await sent(posts, 2), [["comments", { fingerprint, path: "", line: 0, body: "Keep the retry" }], ["status", { status: "ready" }]]);
  } finally { await page.close(); }
});

test("a failed card's main button is Move to Ready, a running card's menu stops the run, and both keep the conversation readable", async () => {
  const messages = [{ id: "old", cardId: "card", role: "user", body: "An earlier question", createdAt: "2026-01-01", attachments: [] }];
  const failed = await open({ card: { status: "failed" }, messages });
  try {
    await failed.page.getByText("An earlier question").waitFor();
    assert.equal(await failed.box.count(), 0);
    await failed.button("Move to Ready").click();
    assert.deepEqual(await sent(failed.posts, 1), [["status", { status: "ready" }]]);
  } finally { await failed.page.close(); }
  const running = await open({ card: { status: "running" }, messages });
  try {
    await running.page.getByText("An earlier question").waitFor();
    await running.page.getByRole("button", { name: /^Status: running/ }).click();
    await running.page.getByRole("menuitem", { name: /^Stop run/ }).click();
    assert.deepEqual((await sent(running.posts, 1)).map(([name]) => name), ["stop"]);
  } finally { await running.page.close(); }
  // Ready is a dead end here: the server starts nothing in a rejected session, and recovers only a Failed card.
  const rejected = await open({ card: { status: "failed" }, run: { failureKind: "invalid-history", error: "The provider rejected the session" } });
  try {
    await rejected.button("Recover in a fresh session").waitFor();
    assert.equal(await rejected.button("Move to Ready").count(), 0);
    await rejected.page.getByRole("button", { name: /^Status: failed/ }).click();
    assert.equal(await rejected.page.getByRole("menuitem", { name: /^Move to Ready/ }).getAttribute("aria-disabled"), "true");
  } finally { await rejected.page.close(); }
});

const readyItem = async (page: Page) => {
  await page.getByRole("button", { name: /^Status: review/ }).click();
  return page.getByRole("menuitem", { name: /^Move to Ready/ });
};
const requested = { ...lineDraft, state: "requested" };
for (const [name, options, reason] of [
  ["the review can't load", { reviewFails: true }, "Topiary could not load the review, so it can't send your message. Clear the message box first."],
  ["changes are already requested", { comments: [requested] }, "Changes are already requested, so your message can't go with them. Clear the message box first."],
] as [string, Options, string][]) test(`Move to Ready keeps a message it can't send: ${name}`, async () => {
  const { page, posts, box } = await open(options);
  try {
    await box.fill("Keep the retry");
    const item = await readyItem(page);
    await item.getByText(reason).waitFor();
    assert.equal(await item.getAttribute("aria-disabled"), "true");
    await item.click({ force: true });
    await idle(page);
    assert.deepEqual(posts, []);
    await page.keyboard.press("Escape");
    assert.equal(await box.inputValue(), "Keep the retry");
    await box.fill("");
    await (await readyItem(page)).click();
    assert.deepEqual(await sent(posts, 1), [["status", { status: "ready" }]]);
  } finally { await page.close(); }
});

test("Move to Ready and Approve wait for a file still uploading, then send it", async () => {
  let release = () => {};
  const { page, posts, button } = await open({ hold: new Promise(resolve => { release = resolve; }) });
  try {
    await button("Open PR…").waitFor();
    await page.locator('input[type="file"]').last().setInputFiles({ name: "shot.txt", mimeType: "text/plain", buffer: Buffer.from("shot") });
    const item = await readyItem(page);
    await item.getByText("Wait for the file to finish uploading.").waitFor();
    assert.equal(await item.getAttribute("aria-disabled"), "true");
    assert.equal(await page.getByText("Open PR…").count(), 0);
    release();
    await item.getByText("Your unsent message and draft comments go to Pi.").waitFor();
    await item.click();
    assert.deepEqual((await sent(posts, 3)).slice(1), [["comments", { fingerprint, path: "", line: 0, body: "Attached files: shot.txt" }], ["status", { status: "ready" }]]);
  } finally { release(); await page.close(); }
});

test("Move to Ready is off while a draft comment is on an older diff", async () => {
  const { page, posts } = await open({ comments: [{ ...lineDraft, fingerprint: "b".repeat(64) }] });
  try {
    const item = await readyItem(page);
    await item.getByText("Remove draft comments on older diffs in the Review tab first.").waitFor();
    assert.equal(await item.getAttribute("aria-disabled"), "true");
    assert.deepEqual(posts, []);
  } finally { await page.close(); }
});

test("at 390px the box and menu fit the screen and every button can be reached", async () => {
  const { page, button, box } = await open({ width: 390, card: draftPr, review: { pullRequestHead: "same" } });
  const fits = async (name: string, item: ReturnType<Page["locator"]>) => {
    const at = (await item.boundingBox())!;
    assert.ok(at.x >= 0 && at.x + at.width <= 390 && at.y >= 0 && at.y + at.height <= 844, `${name} ${JSON.stringify(at)}`);
  };
  try {
    await fits("approve", button("Mark PR #7 ready"));
    await box.fill("Keep the retry");
    for (const name of ["Ask", "Request changes"]) await fits(name, button(name));
    await page.getByRole("button", { name: /^Status: review/ }).click();
    await fits("menu", page.getByRole("menu"));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally { await page.close(); }
});
