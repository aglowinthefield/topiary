import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { Loops } from "../server/loops.js";
import { formatSchedule, parseSchedule, scheduleText } from "../src/loop-schedule.js";

// One loop's page: what it is, and the changes the server's loops command makes to it.

const hash = "a".repeat(64);
const detail = (fields: Record<string, unknown> = {}) => ({
  name: "tidy", about: "Tidies the backlog", schedule: "*-*-* 03:30:00", zone: "EST", paused: false, answers: "Desk", ends: "after 4 empty runs",
  instructions: { path: "/skills/tidy.md", text: "---\nname: tidy\n---\n# Tidy\n\nFile up to 8 cards.\n", hash, published: "" },
  limits: { path: "/skills/gate.mjs", text: "const max = 8;" },
  runs: [{ at: "2026-12-02T08:40:00Z", half: "", summary: "Filed 3 cards" }], ...fields,
});

test("a schedule is a day and a time when that is all it says, and itself otherwise", () => {
  for (const expression of ["*-*-* 03:30:00", "Sun *-*-* 05:00:00"]) {
    const { day, time } = parseSchedule(expression)!;
    assert.equal(formatSchedule(day, time), expression);
  }
  assert.equal(scheduleText("Sun *-*-* 05:00"), "Sundays at 05:00");
  for (const expression of ["Mon..Fri *-*-* 05:00:00", "*-*-01 05:00:00", "hourly"]) assert.equal(scheduleText(expression), expression);
});

test("the server passes a loop's name and action to its command, and the command's refusal back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-loop-")), cwd = process.cwd();
  process.chdir(dir);
  try {
    writeFileSync("detail.json", JSON.stringify(detail({ runs: [{ at: "2026-12-02T08:40:00Z", half: "", summary: "token=inventedABC1234" }] })));
    writeFileSync("loops.cjs", `const fs = require("node:fs"), [name, action, value] = process.argv.slice(2);
      if (!name) console.log('{"loops":[]}');
      else if (!action) console.log(fs.readFileSync("detail.json", "utf8"));
      else if (value === "never") { console.error("can't read the schedule"); process.exit(1); }
      else fs.appendFileSync("calls", JSON.stringify([name, action, value, action === "save" ? fs.readFileSync(0, "utf8") : undefined]) + "\\n");`);
    const loops = new Loops("node loops.cjs");
    const shown = await loops.detail("tidy");
    assert.equal(shown.about, "Tidies the backlog");
    assert.doesNotMatch(shown.runs[0]!.summary, /invented/);
    await loops.act("tidy", { action: "pause" });
    await loops.act("tidy", { action: "schedule", schedule: "" });
    await loops.act("tidy", { action: "save", hash, text: "File 5 — café\n" });
    assert.deepEqual(readFileSync("calls", "utf8").trim().split("\n").map(line => JSON.parse(line)), [
      ["tidy", "pause", null, null], ["tidy", "schedule", "", null], ["tidy", "save", hash, "File 5 — café\n"],
    ]);
    await assert.rejects(loops.act("tidy", { action: "schedule", schedule: "never" }), { status: 400, message: "can't read the schedule" });
    await assert.rejects(loops.detail("--local"), { status: 404 });
    await assert.rejects(new Loops("").detail("tidy"), { status: 404 });
  } finally { process.chdir(cwd); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

let server: ViteDevServer;
let browser: Browser;
before(async () => {
  server = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await server.listen();
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await server?.close(); });

const row = { name: "tidy", kind: "ok", tone: "quiet", state: "Finished 6h ago", also: "next in 16h", detail: [] };
/** Today with one loop whose changes the fake server applies. `refuse` makes the next change fail. */
async function open(first = detail()) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const state = { loop: first as Record<string, unknown>, sent: [] as Record<string, string>[], refuse: "" };
  await page.route("**/api/**", route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === "/api/boards") return route.fulfill({ json: [{ id: "board-a", repo: "/code/alpha", autoPickupEnabled: false, autoReviewEnabled: false, icon: "rocket", color: "violet", cardCounts: {}, cost24h: 0 }] });
    if (path === "/api/settings") return route.fulfill({ json: { confirmRunStart: false, notifyOnReview: false, cardDetailsLayout: "dialog", theme: "default" } });
    if (path === "/api/running/view") return route.fulfill({ json: { active: [], waiting: [], ready: [], triage: [], queued: { total: 0, runs: 0, reviews: 0, drafts: 0, prs: 0 }, loops: { rows: [row], note: "" } } });
    if (path !== "/api/loops/tidy") return route.fulfill({ json: [] });
    if (request.method() === "POST") {
      const body = request.postDataJSON() as Record<string, string>;
      state.sent.push(body);
      if (state.refuse) return route.fulfill({ status: 400, json: { error: state.refuse } });
      if (body.action === "pause" || body.action === "resume") state.loop = { ...state.loop, paused: body.action === "pause" };
      if (body.action === "schedule") state.loop = { ...state.loop, schedule: body.schedule };
      if (body.action === "save") state.loop = { ...state.loop, instructions: { ...first.instructions, text: body.text, hash: "b".repeat(64) } };
    }
    return route.fulfill({ json: { ...state.loop, row } });
  });
  await page.goto(server.resolvedUrls!.local[0]);
  await page.getByRole("region", { name: "Loops" }).getByRole("link", { name: "tidy" }).click();
  await page.getByRole("heading", { name: "tidy", exact: true }).waitFor();
  return { page, state };
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

test("a loop opens from Today, and can be paused, resumed, run and rescheduled", async () => {
  const { page, state } = await open();
  try {
    assert.equal(new URL(page.url()).pathname, "/loop/tidy");
    for (const text of ["Tidies the backlog.", "Every day at 03:30 EST", "Desk", "after 4 empty runs", "Filed 3 cards", "File up to 8 cards."]) await page.getByText(text).waitFor();
    await button(page, "Pause").click();
    await button(page, "Resume").click();
    await button(page, "Pause").waitFor();
    await button(page, "Run now").click();
    await page.getByRole("dialog").getByRole("button", { name: "Run now" }).click();
    await button(page, "Change schedule").click();
    await page.getByLabel("Day").selectOption("Mon");
    await page.getByLabel("Time").fill("06:15");
    await button(page, "Save schedule").click();
    await page.getByText("Mondays at 06:15 EST").waitFor();
    assert.deepEqual(state.sent, [{ action: "pause" }, { action: "resume" }, { action: "run" }, { action: "schedule", schedule: "Mon *-*-* 06:15:00" }]);
    await page.goBack();
    await page.getByRole("heading", { name: "Today" }).waitFor();
  } finally { await page.close(); }
});

test("an edit survives a reload and a refusal, and is saved after its changes were shown", async () => {
  const { page, state } = await open(detail({ instructions: { ...detail().instructions, published: "me/skills" } }));
  try {
    await button(page, "Edit instructions").click();
    assert.ok(await button(page, "Review changes").isDisabled());
    const next = detail().instructions.text.replace("8", "5");
    await page.getByRole("textbox", { name: "Instructions" }).fill(next);
    await page.reload();
    await button(page, "Review changes").click();
    await page.getByText("File up to 5 cards.").waitFor();
    await page.getByText("File up to 8 cards.").waitFor();
    await page.getByText("publishes this text to me/skills").waitFor();
    state.refuse = "the instructions changed since you opened them";
    await button(page, "Save and publish").click();
    await page.getByRole("alert").getByText(state.refuse).waitFor();
    state.refuse = "";
    await button(page, "Save and publish").click();
    await button(page, "Edit instructions").waitFor();
    assert.deepEqual(state.sent.at(-1), { action: "save", hash, text: next });
    await page.getByText("File up to 5 cards.").waitFor();
  } finally { await page.close(); }
});
