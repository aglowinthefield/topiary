import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright";
import { createServer, type ViteDevServer } from "./vite.js";
import { buildStats, type StatsInput } from "../server/stats.js";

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

const board = { autoPickupEnabled: false, autoReviewEnabled: false, icon: "rocket", color: "violet", cardCounts: {} };
const boards = [{ ...board, id: "board-a", repo: "/code/alpha" }, { ...board, id: "board-b", repo: "/code/beta" }];
const at = new Date(Date.now() - 3_600_000).toISOString();
const run = (id: string, cardId: string, over: object = {}): StatsInput["runs"][number] => ({ repo: "/code/alpha", id, cardId, attempt: 1, kind: "first", timedOut: false, status: "review", startedBy: "manual", agent: "pi", ciFix: 0, startedAt: at, finishedAt: at, cost: 1.25, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheTasks: 0, cacheHits: 0, cacheSavedMs: 0, ...over });
const intervention = (kind: string, cardId: string, runId: string, ending: string, startedRunId: string | null = null, repo = "/code/alpha") => ({ repo, cardId, runId, kind, at, startedRunId, ending }) as NonNullable<StatsInput["interventions"]>[number];
const data: StatsInput = {
  runs: [run("a1", "a"), run("b1", "b", { status: "failed", timedOut: true }), run("c1", "c"), run("c2", "c", { attempt: 2, ciFix: 1, cost: 2.5 }), run("d1", "d", { repo: "/code/beta" })],
  reviews: [],
  cards: [],
  closes: [],
  interventions: [
    intervention("stuck_steer", "a", "a1", "merged"),
    intervention("wrap_up", "b", "b1", "closed"),
    intervention("ci_fix", "c", "c2", "open", "c2"),
    intervention("known_gaps", "d", "d1", "open", null, "/code/beta"),
  ],
};

test("Statistics lists every intervention with its spend and endings, and follows the board filter", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route("**/api/**", async route => {
    const request = new URL(route.request().url());
    if (request.pathname === "/api/boards") return route.fulfill({ json: boards });
    if (request.pathname === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, notifyOnReview: false, cardDetailsLayout: "dialog", theme: "default-system" } });
    if (request.pathname === "/api/stats") {
      const days = request.searchParams.get("days");
      return route.fulfill({ json: buildStats(data, { days: days === "all" ? null : Number(days), repo: request.searchParams.get("repo") }) });
    }
    return route.fulfill({ json: [] });
  });
  try {
    await page.goto(new URL("/stats", url).href);
    const table = page.getByTestId("interventions");
    await table.waitFor();
    const rows = () => table.locator("tbody tr").evaluateAll(items => items.map(item => [...item.querySelectorAll("td")].map(cell => cell.textContent?.trim())));
    // Columns: intervention, times, runs started, spend, merged, closed, open, reached Review, timed out.
    assert.deepEqual(await rows(), [
      ["Stuck steer", "1", "0", "—", "1", "0", "0", "1", "0"],
      ["Wrap-up message", "1", "0", "—", "0", "1", "0", "0", "1"],
      ["Reviewer send-back", "0", "0", "—", "0", "0", "0", "—", "—"],
      ["Hook send-back", "0", "0", "—", "0", "0", "0", "—", "—"],
      ["CI fix", "1", "1", "$2.50", "0", "0", "1", "—", "—"],
      ["Conflict repair", "0", "0", "—", "0", "0", "0", "—", "—"],
      ["Automatic retry", "0", "0", "—", "0", "0", "0", "—", "—"],
      ["Kept hand-off", "0", "0", "—", "0", "0", "0", "—", "—"],
      ["Moved to known gaps", "1", "0", "—", "0", "0", "1", "—", "—"],
    ]);
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, scheme === "light" ? "light" : "default");
      if (process.env.TOPIARY_EVIDENCE_DIR) await table.locator("xpath=ancestor::div[@data-slot='card'][1]").screenshot({ path: `${process.env.TOPIARY_EVIDENCE_DIR}/interventions-${scheme}.png` });
    }
    await page.getByRole("combobox", { name: "Repository" }).selectOption({ label: "alpha" });
    await page.waitForFunction(() => document.querySelector("[data-testid=interventions] tbody tr:last-child td:nth-child(2)")?.textContent === "0");
    assert.equal((await rows()).at(-1)?.[1], "0", "beta's known gap is filtered out");
  } finally { await page.close(); }
});
