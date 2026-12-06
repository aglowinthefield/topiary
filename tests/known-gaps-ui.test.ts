import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright";
import { createServer, type ViteDevServer } from "./vite.js";

let server: ViteDevServer;
let browser: Browser;
before(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await server?.close(); });

const base = { body: "", repo: "/tmp/repo", priority: 0, createdAt: "2026-01-01", updatedAt: "2026-01-01", turns: 0, turnsIncomplete: 0, attempts: 1, reviewRounds: 0, runAgent: "", reviewAgent: "", dependsOn: [], blocked: false };
const finding = (severity: string, title: string, path: string) => ({ severity, category: "bug", title, why: `${title}: why it matters.`, fix: `Fix ${title.toLowerCase()}`, path });

/** Opens a Review card with `fixList` and `knownGaps` as the server sends them, with no report and no agent review. */
async function open(fields: { fixList?: string; knownGaps?: string }) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const card = { ...base, id: "card", title: "Cache lookups by key", source: "ui", status: "review", idempotencyKey: null, ...fields };
  const run = { id: "run", cardId: "card", attempt: 1, status: "review", report: null, output: "", error: null, startedAt: "2026-01-01", finishedAt: "2026-01-01", turns: 1, turnsIncomplete: 0, startedBy: "manual", agent: "", lastActivityAt: null, ciFix: 0, failureKind: null, recoveryOf: null, retryScheduled: 0, changedFiles: null };
  const data: Record<string, unknown> = {
    "/api/boards": [{ id: "board", repo: "/tmp/repo" }],
    "/api/settings": { confirmRunStart: false, cardDetailsLayout: "dialog", theme: "default" },
    "/api/boards/board/cards": [card],
    "/api/boards/board/cards/card/runs": [run],
    "/api/boards/board/cards/card/approval": { pending: false },
    "/api/boards/board/cards/card/push-progress": null,
    "/api/boards/board/cards/card/review": { fingerprint: "a".repeat(64), files: [] },
    "/api/boards/board/cards/card/pr-draft": { startedAt: 0, steps: [], fingerprint: null },
    "/api/status": { draining: false, activeRuns: 0 },
  };
  await page.route("**/api/**", route => route.fulfill({ json: data[new URL(route.request().url()).pathname] ?? [] }));
  await page.goto(new URL("/board/board", server.resolvedUrls!.local[0]).href);
  await page.getByRole("button", { name: /Cache lookups by key/ }).first().click();
  await page.getByText("No description.").waitFor();
  return page;
}

test("the card shows its fix list, numbered, and its known gaps, blockers first, legacy follow-ups without a place", async () => {
  const page = await open({
    fixList: JSON.stringify([finding("major", "Loads twice on a miss", "cache.ts")]),
    knownGaps: JSON.stringify([finding("minor", "Non-ASCII field names", "upload.ts"), finding("blocker", "Expiry race", "cache.ts"), { path: "", why: "Audit enums\nCheck every enum" }]),
  });
  try {
    const fixList = page.getByRole("group", { name: "Fix list" });
    await fixList.getByText("Loads twice on a miss", { exact: true }).waitFor();
    assert.match(await fixList.innerText(), /part of this card's scope like the acceptance criteria/);
    const gaps = page.getByTestId("known-gap");
    const heads = (await gaps.allInnerTexts()).map(text => text.split("\n").filter(Boolean).slice(0, 3).join(" "));
    assert.deepEqual(heads, ["BLOCKER · BUG Expiry race cache.ts", "MINOR · BUG Non-ASCII field names upload.ts", "Known gap Audit enums Check every enum"]);
    assert.match(await page.getByRole("group", { name: "Known gaps" }).innerText(), /Its pull request lists them under Known gaps/);
    assert.equal(await page.getByTestId("follow-up").count(), 0, "no follow-up is offered");
    if (process.env.KNOWN_GAPS_SCREENSHOT) {
      await page.waitForFunction(() => [...document.querySelectorAll("[role=dialog], [role=dialog] *")].every(item => getComputedStyle(item).opacity === "1"));
      await page.getByRole("dialog").screenshot({ path: process.env.KNOWN_GAPS_SCREENSHOT });
    }
  } finally { await page.close(); }
});

test("a card with no fix list or known gaps, or from an older server, shows neither section", async () => {
  for (const fields of [{ fixList: "", knownGaps: "" }, { fixList: "[]" }, {}]) {
    const page = await open(fields);
    try {
      assert.equal(await page.getByRole("group", { name: "Fix list" }).count(), 0, JSON.stringify(fields));
      assert.equal(await page.getByRole("group", { name: "Known gaps" }).count(), 0, JSON.stringify(fields));
    } finally { await page.close(); }
  }
});
