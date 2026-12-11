import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Board } from "../server/board.js";
import { runningView } from "../shared/card-state.ts";
import { startServer } from "./server.js";

// GET /api/running/view: the running view `topiary running` shows, computed on the server so a pane polling it fetches
// one small answer instead of every card. It must be the view the CLI used to build from /api/running, /api/cards and
// /api/boards.

const cli = fileURLToPath(new URL("../scripts/topiary.mjs", import.meta.url));
const waitingFields = ["id", "title", "repo", "status", "reviewWait", "reviewAction", "reviewSince", "updatedAt", "failureSummary", "prState", "prChecks"];

function gitRepo(path: string) {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", path]);
  writeFileSync(join(path, "README.md"), "running view\n");
  execFileSync("git", ["-C", path, "add", "."]);
  execFileSync("git", ["-C", path, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "init"]);
}

/** Runs the CLI against `url` and returns what it printed. */
async function topiary(url: string, ...args: string[]) {
  const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, TOPIARY_URL: url, FORCE_COLOR: "", NO_COLOR: "" } });
  let stdout = "", stderr = "";
  for await (const chunk of child.stdout) stdout += chunk;
  for await (const chunk of child.stderr) stderr += chunk;
  const code = await new Promise<number | null>(resolve => child.once("close", resolve));
  return { code, stdout, stderr };
}

test("the server's running view is the one the CLI built from the three lists", async t => {
  const home = mkdtempSync(join(tmpdir(), "topiary-running-view-"));
  const data = join(home, "data"), picked = join(home, "picked"), quiet = join(home, "quiet");
  let stop = async () => {};
  try {
    gitRepo(picked);
    gitRepo(quiet);
    mkdirSync(data);
    // Seeded before the server starts. On `picked`, pickup is on but its daily limit of one is spent, so its Ready card
    // counts as queued without starting while the test reads. The clock starts at the real time, so that start falls in
    // the server's daily window, and moves a second per step, so the waiting cards' order never rests on a tie.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const step = () => t.mock.timers.tick(1000);
    const seed = new Board(join(data, "topiary.sqlite"));
    try {
      const P = seed.addRepo(picked, false).id;
      seed.addRepo(quiet, false);
      const card = (repo: string, title: string) => seed.createCard({ title, body: "A long description the pane never shows. ".repeat(50), repo, source: "test" }).id;
      seed.setLimitsEnabled(P, true);
      seed.setAutoPickup(P, true, 1, 1, null);
      seed.finish(seed.claim(card(picked, "Spent the daily start"), { kind: "pickup" }).id, "failed", "Tests failed");
      step();
      seed.finish(seed.claim(card(quiet, "Your turn to review")).id, "review");
      step();
      seed.finish(seed.claim(card(picked, "Also failed")).id, "failed", "Pi exited with code 1");
      step();
      seed.setStatus(card(picked, "Next for pickup"), "ready");
      seed.setStatus(card(quiet, "Ready, pickup off"), "ready");
      const someday = card(quiet, "Someday");
      seed.setStatus(someday, "triage");
      const after = card(quiet, "Wait for Someday");
      seed.setStatus(after, "ready");
      seed.addDependency(after, someday);
    } finally { seed.close(); t.mock.timers.reset(); }

    // A Pi that cannot start, so a run started by mistake fails and changes the view instead of passing unnoticed.
    const server = await startServer({ HOME: home, TOPIARY_DATA_DIR: data, TOPIARY_PI_BIN: join(home, "no-pi") });
    stop = () => new Promise<void>(resolve => { if (server.child.exitCode !== null) return resolve(); server.child.once("close", () => resolve()); server.child.kill("SIGTERM"); });
    const get = async (path: string) => {
      const response = await fetch(`${server.url}${path}`);
      assert.equal(response.status, 200, path);
      return response.json();
    };

    const view = await get("/api/running/view");
    const [work, cards, boards] = await Promise.all(["/api/running", "/api/cards", "/api/boards"].map(get));
    assert.deepEqual(await get("/api/running/view"), view, "the board did not move while the test read it");
    assert.deepEqual(view, runningView(work, cards, boards));
    assert.deepEqual(view.waiting.map((item: { title: string }) => item.title), ["Your turn to review", "Spent the daily start", "Also failed"]);
    assert.ok(view.waiting[1].updatedAt < view.waiting[2].updatedAt, "the Failed cards are ordered by distinct times, not a tie");
    assert.deepEqual(view.queued, { total: 1, runs: 1, reviews: 0, drafts: 0, prs: 0 });
    const lane = (titles: string[]) => titles.map(title => {
      const { id, repo, blocked } = cards.find((other: { title: string }) => other.title === title);
      return { id, title, repo, blocked };
    });
    assert.deepEqual(view.ready, lane(["Wait for Someday", "Ready, pickup off", "Next for pickup"]));
    assert.deepEqual(view.triage, lane(["Someday"]));
    // Each waiting card keeps the eleven fields a pane shows, with the values the full card has.
    for (const item of view.waiting) {
      const full = cards.find((other: { id: string }) => other.id === item.id);
      assert.deepEqual(item, Object.fromEntries(waitingFields.map(field => [field, full[field]])));
    }

    // The CLI's --json prints the server's view as it is.
    const printed = await topiary(server.url, "running", "--json");
    assert.equal(printed.code, 0, printed.stderr);
    assert.deepEqual(JSON.parse(printed.stdout), view);
  } finally {
    await stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test("topiary running asks a server that has the view once, and does not fall back on other errors", async () => {
  const paths: string[] = [];
  let failing = false;
  const view = { active: [], waiting: [{ id: "c1", title: "Fix it", repo: "/code/app", status: "failed", reviewWait: null, reviewAction: null, reviewSince: null, updatedAt: "2026-01-01T00:00:00Z", failureSummary: "Timed out", prState: null, prChecks: null }], queued: { total: 0, runs: 0, reviews: 0, drafts: 0, prs: 0 } };
  const server = createServer((req, res) => {
    paths.push(req.url ?? "");
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/running/view" && !failing) { res.end(JSON.stringify(view)); return; }
    res.writeHead(req.url === "/api/running/view" ? 500 : 404);
    res.end(JSON.stringify({ error: req.url === "/api/running/view" ? "Database locked" : "Not found" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const json = await topiary(url, "running", "--json");
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), view);
    const piped = await topiary(url, "running");
    assert.equal(piped.code, 0, piped.stderr);
    assert.deepEqual(piped.stdout.trimEnd().split("\n"), ["waiting\tc1\t/code/app\tfailed\tFix it", "queued\t0\truns:0\treviews:0\tdrafts:0\tprs:0"]);
    assert.deepEqual(paths, ["/api/running/view", "/api/running/view"], "one request each, nothing else fetched");

    failing = true;
    paths.length = 0;
    const failed = await topiary(url, "running");
    assert.equal(failed.code, 1);
    assert.equal(failed.stderr, "topiary: Topiary 500: Database locked\n");
    assert.deepEqual(paths, ["/api/running/view"], "only a 404 means an older server");
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
