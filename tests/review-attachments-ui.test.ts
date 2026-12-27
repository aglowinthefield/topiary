import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "./vite.js";

let server: ViteDevServer;
let browser: Browser;
let url: string;
let big: Buffer;
const png = readFileSync(new URL("../public/icons/croissant.png", import.meta.url));

before(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  url = server.resolvedUrls!.local[0];
  browser = await chromium.launch();
  // A screenshot wider and taller than the test viewport, so natural size and fit-to-window render differently.
  const canvas = await browser.newPage({ viewport: { width: 2400, height: 1600 } });
  await canvas.setContent("<body style='margin:0;background:linear-gradient(135deg,#c96,#369)'></body>");
  big = await canvas.screenshot();
  await canvas.close();
});
after(async () => { await browser?.close(); await server?.close(); });

/** A card in review whose run "run" went from 12:00 to 13:00 and wrote `report`. Returns the API paths the page asked for. */
async function mockReviewCard(page: Page, attachments: object[], report: string | null = null) {
  const requests: string[] = [];
  const patch = "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-const b = 2;\n+const b = 3;\n";
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    requests.push(path);
    if (/^\/api\/boards\/board\/cards\/[\w-]+\/attachments\/[\w-]+$/.test(path)) { await route.fulfill({ body: path.endsWith("/dark") ? big : png, contentType: "image/png" }); return; }
    const data: Record<string, unknown> = {
      "/api/boards": [{ id: "board", repo: "/tmp/repo", autoCollapseEmptySwimlanes: false }],
      "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "dark" },
      "/api/boards/board/cards": [{ id: "card", title: "Review card", body: "", repo: "/tmp/repo", source: "manual", status: "review", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", turns: 1, turnsIncomplete: 0, attachmentCount: attachments.length }],
      "/api/boards/board/conflicts": [],
      "/api/boards/board/cards/card/runs": [{ id: "run", attempt: 2, status: "review", output: "", error: null, worktree: null, report, startedAt: "2026-01-02T12:00:00.000Z", finishedAt: "2026-01-02T13:00:00.000Z", startedBy: "manual" }],
      "/api/boards/board/cards/card/approval": { pending: false },
      "/api/boards/board/cards/card/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
      "/api/boards/board/cards/card/push-progress": null,
      "/api/boards/board/cards/card/history": [],
      "/api/boards/board/cards/card/discussion": { messages: [], pending: false },
      "/api/boards/board/cards/card/comments": [],
      "/api/boards/board/cards/card/auto-review": [],
      "/api/boards/board/cards/card/follow-ups": [],
      "/api/boards/board/cards/card/attachments": attachments,
      "/api/boards/board/cards/card/review": { fingerprint: "d".repeat(64), files: [{ path: "src/app.ts", patch }] },
    };
    if (path === "/api/status") { await route.fulfill({ json: { draining: false, activeRuns: 0 } }); return; }
    assert.ok(path in data, `Unexpected API request: ${path}`);
    await route.fulfill({ json: data[path] });
  });
  await page.goto(new URL("/board/board", url).href);
  await page.getByRole("button", { name: /Review card/ }).click();
  await page.getByRole("tab", { name: /^Reviews?\b/ }).click();
  await page.getByText("Changed files (1)").waitFor();
  return requests;
}

/** `runId` is the run whose agent attached the file; null is a person's upload or a file saved before run IDs were recorded. */
const attachment = (id: string, name: string, type: string, createdAt: string, runId: string | null, messageId: string | null = null) =>
  ({ id, cardId: "card", messageId, runId, name, type, size: 2048, createdAt });
const link = (card: string, id: string) => `![${id}](/api/boards/board/cards/${card}/attachments/${id})`;

/** The laid-out and natural width of the image in the open lightbox, once it has loaded (offsetWidth ignores the opening zoom). */
async function lightboxWidths(page: Page) {
  const handle = await page.waitForFunction(() => {
    const image = document.querySelector<HTMLImageElement>("[data-lightbox-stage] img");
    return image?.complete && image.naturalWidth > 0 && { shown: image.offsetWidth, natural: image.naturalWidth };
  });
  return await handle.jsonValue() as { shown: number; natural: number };
}

test("the run's own and report-linked files sit above the diff, and a thumbnail opens at natural size", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await mockReviewCard(page, [
      attachment("mockup", "mockup.png", "image/png", "2026-01-01T09:00:00.000Z", null),
      attachment("earlier", "earlier-run.png", "image/png", "2026-01-01T10:00:00.000Z", "run-one"),
      attachment("dark", "dark.png", "image/png", "2026-01-02T12:30:00.000Z", "run"),
      attachment("during", "during-run.png", "image/png", "2026-01-02T12:35:00.000Z", null),
      attachment("legacy", "legacy.png", "image/png", "2026-01-02T12:38:00.000Z", null),
      attachment("log", "checks.log", "text/plain", "2026-01-02T12:40:00.000Z", "run"),
      attachment("chat", "chat.png", "image/png", "2026-01-02T12:50:00.000Z", null, "message"),
      attachment("after", "after-run.png", "image/png", "2026-01-02T13:30:00.000Z", null),
    ], [
      "Screenshots:",
      link("card", "legacy"),
      // An earlier run's file and a discussion upload stay out even when linked; "during" is linked only on another
      // card, and "gone" is no attachment of this card.
      link("card", "earlier"), link("card", "chat"), link("other-card", "during"), link("card", "gone"),
    ].join("\n"));
    const strip = page.getByRole("region", { name: "Run attachments" });
    const own = strip.getByRole("group", { name: "Attached by this run" });
    const linked = strip.getByRole("group", { name: "Linked in this run's report" });
    await own.getByRole("img", { name: "dark.png" }).waitFor();
    assert.equal(await own.getByText("Attached by this run (2)").count(), 1);
    assert.equal(await own.getByRole("img").count(), 1);
    assert.equal(await own.getByRole("link", { name: /checks\.log/ }).getAttribute("href"), "/api/boards/board/cards/card/attachments/log");
    assert.equal(await linked.getByText("Linked in this run's report (1)").count(), 1);
    assert.deepEqual(await linked.getByRole("img").evaluateAll(images => images.map(image => image.getAttribute("alt"))), ["legacy.png"]);
    // A person's uploads before, during or after the run, discussion files and an earlier run's files stay out.
    for (const name of ["mockup.png", "earlier-run.png", "during-run.png", "chat.png", "after-run.png"])
      assert.equal(await strip.getByText(name).count() + await strip.getByRole("img", { name }).count(), 0, `${name} should not be in the strip`);
    const stripTop = (await strip.boundingBox())!.y;
    const diffTop = (await page.getByRole("region", { name: "Review diff" }).boundingBox())!.y;
    assert.ok(stripTop < diffTop, `strip at ${stripTop} should be above the diff at ${diffTop}`);

    // From the Review strip, a screenshot opens at its natural size, wider than the window.
    await own.getByRole("img", { name: "dark.png" }).click();
    const lightbox = page.getByRole("dialog", { name: "dark.png" });
    assert.equal(await lightbox.getByRole("img", { name: "dark.png" }).getAttribute("src"), "/api/boards/board/cards/card/attachments/dark");
    assert.deepEqual(await lightboxWidths(page), { shown: 2400, natural: 2400 });
    assert.equal(await lightbox.getByRole("button", { name: "Fit to window" }).getAttribute("aria-pressed"), "true");
    const shots = process.env.REVIEW_ATTACHMENTS_SHOTS;
    if (shots) await page.screenshot({ path: `${shots}/review-attachment-lightbox.png`, animations: "disabled" });
    await page.keyboard.press("Escape");
    await lightbox.waitFor({ state: "detached" });
    if (shots) await page.screenshot({ path: `${shots}/review-attachments.png`, animations: "disabled" });

    // Elsewhere the same image still opens fitted to the window.
    await page.getByRole("tab", { name: "Overview" }).click();
    await page.getByRole("img", { name: "dark.png" }).click();
    const fitted = await lightboxWidths(page);
    assert.equal(fitted.natural, 2400);
    assert.ok(fitted.shown < 1280, `the Overview lightbox should fit the image, but it is ${fitted.shown}px wide`);
    assert.equal(await page.getByRole("dialog", { name: "dark.png" }).getByRole("button", { name: "Full size" }).getAttribute("aria-pressed"), "false");
    if (shots) await page.screenshot({ path: `${shots}/overview-attachment-lightbox.png`, animations: "disabled" });
  } finally { await page.close(); }
});

test("Escape closes a screenshot even in the moment before Radix makes it the top layer", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await mockReviewCard(page, [attachment("dark", "dark.png", "image/png", "2026-01-02T12:30:00.000Z", "run")]);
    // Radix moves Escape from the card to the screenshot one render after the screenshot takes focus. Press it as focus arrives.
    await page.evaluate(() => {
      document.addEventListener("focusin", event => {
        const target = event.target as Element;
        if ("escapePressed" in document.body.dataset || !target.closest('[role="dialog"]:not([data-card-details])')) return;
        document.body.dataset.escapePressed = "";
        target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
    });
    await page.getByRole("region", { name: "Run attachments" }).getByRole("img", { name: "dark.png" }).click();
    await page.locator("body[data-escape-pressed]").waitFor();
    await page.getByRole("dialog", { name: "dark.png" }).waitFor({ state: "detached" });
    assert.equal(await page.locator("[data-card-details]").count(), 1, "the card should stay open");
  } finally { await page.close(); }
});

test("a card without attachments gets no strip and no attachments request", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    const requests = await mockReviewCard(page, []);
    assert.equal(await page.getByRole("region", { name: "Run attachments" }).count(), 0);
    assert.ok(!requests.some(path => path.includes("/attachments")), `unexpected attachments request in ${requests.join(", ")}`);
    if (process.env.REVIEW_ATTACHMENTS_SHOTS) await page.screenshot({ path: `${process.env.REVIEW_ATTACHMENTS_SHOTS}/review-no-attachments.png`, animations: "disabled" });
  } finally { await page.close(); }
});
