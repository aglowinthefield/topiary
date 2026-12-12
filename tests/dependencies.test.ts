import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { Worker } from "../server/worker.js";
import { AutoPickup } from "../server/auto-pickup.js";
import { startServer } from "./server.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-deps-")), repo = join(dir, "repo"), other = join(dir, "other"), data = join(dir, "data"), fakePi = join(dir, "fake-pi");
  mkdirSync(repo); execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  writeFileSync(fakePi, `#!/bin/sh\nwhile [ ! -f '${join(dir, "release")}' ]; do sleep 0.05; done\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`); chmodSync(fakePi, 0o755);
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(repo);
  const worker = new Worker(board, data, fakePi), pickup = new AutoPickup(board, worker);
  const card = (title: string, dependsOn?: string[]) => board.setStatus(board.createCard({ title, body: "Small change", repo, dependsOn }).id, "ready");
  return { dir, repo, other, board, repoBoard, worker, pickup, card, release: () => writeFileSync(join(dir, "release"), "ok"), close: async () => { await worker.shutdown(); board.close(); rmSync(dir, { recursive: true, force: true }); } };
}
async function waitFor(predicate: () => boolean) {
  const end = Date.now() + 5000;
  while (!predicate()) { if (Date.now() > end) throw new Error("Timed out waiting for fake Pi"); await new Promise(resolve => setTimeout(resolve, 25)); }
}

test("auto-pickup skips a blocked card without spending a slot, and picks it up once its parent is Done", async () => {
  const item = fixture();
  try {
    const parent = item.board.createCard({ title: "Parent", body: "", repo: item.repo });
    const child = item.card("Child", [parent.id]), free = item.card("Free");
    // The blocked child is older and would otherwise go first; with one slot, the free card must still start.
    item.board.updateCard(child.id, { title: child.title, body: child.body, repo: item.repo, priority: 2 });
    assert.deepEqual(item.board.getCard(child.id)!.dependsOn, [parent.id]);
    assert.equal(item.board.getCard(child.id)!.blocked, true);
    assert.equal(item.board.getCard(free.id)!.blocked, false);
    item.board.setAutoPickup(item.repoBoard.id, true, 1, 2);
    assert.deepEqual(item.board.listAutoPickupCandidates().map(candidate => candidate.card.id), [free.id]);
    item.pickup.tick();
    assert.equal(item.board.listRuns(child.id).length, 0, "a blocked card starts no run");
    assert.equal(item.board.listRuns(free.id)[0]?.status, "running");
    assert.equal(item.board.getBoard(item.repoBoard.id)!.autoPickupEnabled, true, "a blocked card does not pause pickup");
    item.release();
    await waitFor(() => item.board.getCard(free.id)?.status === "review");
    item.pickup.tick();
    assert.equal(item.board.listRuns(child.id).length, 0, "still blocked with a free slot");
    assert.equal(item.board.getBoard(item.repoBoard.id)!.autoPickupStarts, 1, "the blocked card used no daily start");
    item.board.setStatus(parent.id, "done");
    assert.equal(item.board.getCard(child.id)!.blocked, false);
    item.pickup.tick();
    assert.equal(item.board.listRuns(child.id)[0]?.startedBy, "auto");
    await waitFor(() => item.board.getCard(child.id)?.status === "review");
  } finally { await item.close(); }
});

test("no lane or earlier attempt lets a card with an unfinished dependency start a run", async () => {
  const item = fixture();
  try {
    const child = item.card("Child");
    item.board.finish(item.board.claim(child.id).id, "failed", "manual stop");
    const parent = item.card("Parent");
    item.board.addDependency(child.id, parent.id);
    // Failed: Run again, and Recover, which starts through the same claim.
    assert.throws(() => item.worker.start(item.board.getCard(child.id)!, { kind: "person" }), /Waiting on 1 unfinished card: Parent/);
    // Ready again after a stopped attempt: the case pickup used to start.
    item.board.setStatus(child.id, "ready");
    item.board.setAutoPickup(item.repoBoard.id, true, 2, 10);
    assert.ok(!item.board.listAutoPickupCandidates().some(candidate => candidate.card.id === child.id), "pickup does not offer it");
    item.pickup.tick();
    assert.throws(() => item.board.claim(child.id, { kind: "pickup" }), /Waiting on 1 unfinished card/);
    // Review: a reviewer send-back, a CI fix or a conflict repair claims as a manual start with a reason.
    item.board.removeDependency(child.id, parent.id);
    item.board.finish(item.board.claim(child.id).id, "review");
    item.board.addDependency(child.id, parent.id);
    assert.throws(() => item.board.claim(child.id, { kind: "send-back", why: "to apply the agent reviewer's requested changes" }), /Waiting on 1 unfinished card/);
    assert.equal(item.board.listRuns(child.id).length, 2, "every refusal consumed no attempt");
    assert.equal(item.board.listRuns(parent.id)[0]?.startedBy, "auto", "the free parent took the pickup slot instead");
    item.release();
    await waitFor(() => item.board.getCard(parent.id)?.status === "review");
  } finally { await item.close(); }
});

test("a run cut off by a restart stays queued while a dependency is unfinished, then retries exactly once (runs/I4)", async () => {
  const item = fixture();
  try {
    const child = item.card("Child"), parent = item.board.createCard({ title: "Parent", body: "", repo: item.repo, triage: true });
    item.board.claim(child.id);
    item.board.addDependency(child.id, parent.id);
    item.board.recoverInterruptedRuns(); // no PID was recorded, so its Pi is gone and the retry is queued
    const queued = () => ({ status: item.board.getCard(child.id)!.status, queued: item.board.isStartQueued(child.id), attempts: item.board.listRuns(child.id).length });
    assert.deepEqual(queued(), { status: "failed", queued: true, attempts: 1 });
    item.pickup.tick();
    item.pickup.tick();
    assert.deepEqual(queued(), { status: "failed", queued: true, attempts: 1 }, "the hold keeps the entry and adds no attempt");
    assert.equal(item.board.runningCount(item.repo), 0, "and holds no run slot");
    item.board.setStatus(parent.id, "done");
    item.pickup.tick();
    assert.deepEqual(queued(), { status: "running", queued: false, attempts: 2 }, "the retry starts once the dependency is Done");
    assert.ok(item.board.listCardEvents(child.id).some(event => event.reason === "Attempt 2 started after a server restart cut off attempt 1"));
    item.release();
    await waitFor(() => item.board.getCard(child.id)?.status === "review");
    item.pickup.tick();
    assert.equal(item.board.listRuns(child.id).length, 2, "exactly one retry");
  } finally { await item.close(); }
});

test("a refused push waits with its hook output while a dependency is unfinished, then goes to the agent", async () => {
  const item = fixture();
  try {
    const child = item.card("Child"), parent = item.board.createCard({ title: "Parent", body: "", repo: item.repo, triage: true });
    item.board.finish(item.board.claim(child.id).id, "review");
    item.board.addDependency(child.id, parent.id);
    const op = item.board.lifecycle.begin(child.id, "push");
    assert.equal(item.worker.finishHookFailure(op, { source: "push", sha: "abc123", output: "lint failed", pushedBy: "operator" }), false, "no run starts while blocked");
    item.pickup.tick();
    assert.equal(item.board.getCiFeedback(child.id)?.failures, "lint failed", "the hook output stays recorded");
    assert.equal(item.board.listRuns(child.id).length, 1);
    item.board.setStatus(parent.id, "done");
    item.pickup.tick();
    assert.equal(item.board.listRuns(child.id).length, 2, "the hook fix starts once the dependency is Done");
    const started = item.board.listRuns(child.id)[0];
    const finished = new Promise<void>(resolve => item.board.onRun((event, run) => {
      if (event === "finished" && run.id === started.id) resolve();
    }));
    item.release();
    await finished;
    assert.equal(item.board.getCard(child.id)?.status, "review");
  } finally { await item.close(); }
});

test("plan tasks start in Ready, run in dependency order, and auto pickup keeps to its concurrency limit", async () => {
  const item = fixture();
  try {
    const planning = item.card("Plan it");
    const run = item.board.claim(planning.id);
    const plan = [{ id: "a", title: "First", body: "Do a" }, { id: "b", title: "Second", body: "Do b", dependsOn: ["a"] }, { id: "c", title: "Third", body: "Do c" }];
    item.board.recordReport(run.id, `Plan\n\n\`\`\`topiary-plan\n${JSON.stringify(plan)}\n\`\`\``);
    item.board.finish(run.id, "review");
    const made = item.board.createPlanCards(planning.id).createdCardIds!.map(id => item.board.getCard(id)!);
    const [first, second, third] = ["First", "Second", "Third"].map(title => made.find(card => card.title === title)!);
    assert.deepEqual([first, second, third].map(card => card.status), ["ready", "ready", "ready"]);
    item.board.setAutoPickup(item.repoBoard.id, true, 1, 10);
    const running = () => item.board.listCards(item.repo).filter(card => card.status === "running").map(card => card.title);
    item.pickup.tick();
    item.pickup.tick();
    assert.deepEqual(running(), ["First"], "one slot, so one run; the blocked task takes none");
    item.release();
    await waitFor(() => item.board.getCard(first.id)?.status === "review");
    item.pickup.tick();
    assert.deepEqual(running(), ["Third"], "Second still waits until First is Done");
    await waitFor(() => item.board.getCard(third.id)?.status === "review");
    item.board.closeReview(first.id);
    item.pickup.tick();
    assert.deepEqual(running(), ["Second"]);
    await waitFor(() => item.board.getCard(second.id)?.status === "review");
  } finally { await item.close(); }
});

test("manual start of a blocked card is refused naming the unfinished cards; archived parents count as finished", async () => {
  const item = fixture();
  try {
    const done = item.board.setStatus(item.board.createCard({ title: "Finished parent", body: "", repo: item.repo }).id, "done");
    const open = item.card("Open parent");
    const child = item.card("Child", [done.id, open.id]);
    assert.throws(() => item.worker.start(item.board.getCard(child.id)!), (error: Error) =>
      /Waiting on 1 unfinished card: Open parent \(/.test(error.message) && error.message.includes(open.id) && !error.message.includes(done.id));
    assert.throws(() => item.board.claim(child.id), /Waiting on 1 unfinished card/);
    assert.equal(item.board.listRuns(child.id).length, 0, "a refused start consumes no attempt");
    item.board.setStatus(open.id, "done");
    item.board.setArchived(item.repo, [open.id], true);
    assert.equal(item.board.getCard(child.id)!.blocked, false, "archived counts as finished");
    item.worker.start(item.board.getCard(child.id)!);
    assert.equal(item.board.listRuns(child.id)[0]?.status, "running");
    item.release();
    await waitFor(() => item.board.getCard(child.id)?.status === "review");
    // A card that already ran waits too, once a dependency is unfinished again (runs/I1).
    item.board.setArchived(item.repo, [open.id], false);
    item.board.setStatus(open.id, "ready");
    assert.equal(item.board.getCard(child.id)!.blocked, true);
    assert.throws(() => item.board.claim(child.id), /Waiting on 1 unfinished card/);
    assert.equal(item.board.listRuns(child.id).length, 1);
  } finally { await item.close(); }
});

test("self-edges, cycles, cross-board and missing dependencies are rejected; removal unblocks", async () => {
  const item = fixture();
  try {
    const a = item.card("A"), b = item.card("B", [a.id]), c = item.card("C", [b.id]);
    assert.throws(() => item.board.addDependency(a.id, a.id), /cannot depend on itself/);
    assert.throws(() => item.board.addDependency(a.id, b.id), /would create a cycle/);
    assert.throws(() => item.board.addDependency(a.id, c.id), /would create a cycle: C already depends on A/);
    assert.throws(() => item.board.addDependency(a.id, "missing"), /Dependency not found/);
    const elsewhere = item.board.createCard({ title: "Elsewhere", body: "", repo: item.other });
    assert.throws(() => item.board.addDependency(a.id, elsewhere.id), /same board/);
    assert.throws(() => item.board.createCard({ title: "Bad", body: "", repo: item.repo, dependsOn: [elsewhere.id] }), /same board/);
    assert.equal(item.board.listCards(item.repo).some(card => card.title === "Bad"), false, "a rejected create leaves no card");
    assert.deepEqual(item.board.getCard(a.id)!.dependsOn, []);
    item.board.addDependency(c.id, a.id);
    assert.deepEqual(item.board.getCard(c.id)!.dependsOn, [a.id, b.id]);
    const deps = item.board.listDependencies(b.id);
    assert.deepEqual(deps.dependsOn.map(ref => ref.id), [a.id]);
    assert.deepEqual(deps.dependents, [{ id: c.id, title: "C", status: "ready" }]);
    item.board.removeDependency(b.id, a.id);
    assert.equal(item.board.getCard(b.id)!.blocked, false);
    assert.throws(() => item.board.removeDependency(b.id, a.id), /does not depend/);
  } finally { await item.close(); }
});

test("an edge to a card that no longer exists is dropped", async () => {
  const item = fixture();
  try {
    const parent = item.card("Parent"), child = item.card("Child", [parent.id]);
    item.board.close();
    // Topiary has no card delete path, and foreign keys block one; simulate a card removed outside the app.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(item.dir, "board.sqlite"));
    db.exec("PRAGMA foreign_keys=OFF");
    db.prepare("DELETE FROM cards WHERE id=?").run(parent.id);
    db.close();
    const reopened = new Board(join(item.dir, "board.sqlite"));
    try {
      assert.deepEqual(reopened.getCard(child.id)!.dependsOn, []);
      assert.equal(reopened.getCard(child.id)!.blocked, false);
    } finally { reopened.close(); }
  } finally { rmSync(item.dir, { recursive: true, force: true }); }
});

test("the HTTP API creates cards with dependencies, adds and removes them, and refuses a blocked start", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-deps-api-")), repo = join(home, "repo");
  mkdirSync(repo); execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  const { child, url } = await startServer({ HOME: home, TOPIARY_DATA_DIR: join(home, "data"), TOPIARY_PI_BIN: "/bin/false", TOPIARY_WT_BIN: "" });
  try {
    async function request(path: string, method = "GET", input?: unknown) {
      const response = await fetch(`${url}/api${path}`, { method, headers: input ? { "Content-Type": "application/json" } : undefined, body: input ? JSON.stringify(input) : undefined });
      return { status: response.status, data: await response.json() };
    }
    const boardId = (await request("/boards", "POST", { repo })).data.id as string;
    const cards = `/boards/${boardId}/cards`;
    const parent = (await request(cards, "POST", { title: "Parent", body: "" })).data;
    const created = await request(cards, "POST", { title: "Child", body: "", dependsOn: [parent.id] });
    assert.equal(created.status, 201);
    assert.deepEqual(created.data.dependsOn, [parent.id]);
    assert.equal(created.data.blocked, true);
    assert.equal((await request(cards, "POST", { title: "Bad", body: "", dependsOn: "nope" })).status, 400);
    await request(`${cards}/${created.data.id}/status`, "POST", { status: "ready" });
    const refused = await request(`${cards}/${created.data.id}/start`, "POST");
    assert.equal(refused.status, 400);
    assert.match(refused.data.error, /Waiting on 1 unfinished card: Parent/);
    const other = (await request(cards, "POST", { title: "Other", body: "" })).data;
    const added = await request(`${cards}/${created.data.id}/dependencies`, "POST", { dependsOn: other.id });
    assert.deepEqual(added.data.dependsOn, [parent.id, other.id]);
    assert.match((await request(`${cards}/${other.id}/dependencies`, "POST", { dependsOn: created.data.id })).data.error, /cycle/);
    const listed = await request(`${cards}/${parent.id}/dependencies`);
    assert.deepEqual(listed.data, { dependsOn: [], dependents: [{ id: created.data.id, title: "Child", status: "ready" }] });
    const removed = await request(`${cards}/${created.data.id}/dependencies/${parent.id}`, "DELETE");
    assert.deepEqual(removed.data.dependsOn, [other.id]);
  } finally {
    child.kill("SIGTERM");
    await new Promise(resolve => child.once("close", resolve));
    rmSync(home, { recursive: true, force: true });
  }
});

/** A data directory with git repositories, and the real server on it, restartable, with offline Pi. */
function realServer(names: string[]) {
  const home = mkdtempSync(join(tmpdir(), "topiary-deps-server-")), data = join(home, "data");
  mkdirSync(data);
  const repos = names.map(name => {
    const repo = join(home, name);
    mkdirSync(repo); execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    return repo;
  });
  let server: ReturnType<typeof spawn> | undefined, url = "";
  const stop = async () => {
    if (!server || server.exitCode !== null) return;
    const closed = new Promise(resolve => server!.once("close", resolve));
    server.kill("SIGTERM");
    await closed;
  };
  return {
    repos,
    /** The database to seed before the first boot; close it before booting. */
    seed: () => new Board(join(data, "topiary.sqlite")),
    // Pickup's first tick runs in the listen callback, before the server answers anything, so once this returns,
    // pickup has looked at every queued start and Ready card once. Restarting is how a test waits for a tick.
    async boot() {
      await stop();
      ({ child: server, url } = await startServer({ TOPIARY_HOST: "", TOPIARY_ALLOWED_HOSTS: "", HOME: home, TOPIARY_DATA_DIR: data, TOPIARY_PI_BIN: "/bin/false", TOPIARY_WT_BIN: "" }));
    },
    async card(boardId: string, cardId: string) {
      const cards = await (await fetch(`${url}/api/boards/${boardId}/cards`)).json() as { id: string; status: string; attempts: number; startQueued?: boolean; startQueuedForSlot?: boolean }[];
      return cards.find(item => item.id === cardId)!;
    },
    async post(path: string, input: unknown) {
      const response = await fetch(`${url}/api${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
      assert.equal(response.status, 200, await response.clone().text());
    },
    async cli(...args: string[]) {
      const child = spawn(process.execPath, ["scripts/topiary.mjs", ...args], { cwd: process.cwd(), env: { ...process.env, HOME: home, TOPIARY_URL: url, NO_COLOR: "1" } });
      let stdout = "", stderr = "";
      child.stdout!.on("data", chunk => { stdout += chunk; });
      child.stderr!.on("data", chunk => { stderr += chunk; });
      const code = await new Promise(resolve => child.once("close", resolve));
      assert.equal(code, 0, stderr);
      return stdout;
    },
    async close() { await stop(); rmSync(home, { recursive: true, force: true }); },
  };
}

// The command a person runs, against the real server, so a start added anywhere on the way (the CLI, the status route,
// Board.setStatus or pickup) shows. The failed attempt is seeded before the server starts, so no Pi runs for it.
test("`topiary ready --yes` moves a card to Ready and starts nothing, with pickup off or with an unfinished dependency after a failed attempt", async () => {
  const server = realServer(["quiet", "busy"]), [quiet, busy] = server.repos;
  const seed = server.seed();
  const quietBoard = seed.addRepo(quiet), busyBoard = seed.addRepo(busy);
  const card = (repo: string, title: string) => seed.createCard({ title, body: "Change the README. Done when the test passes.", repo, triage: true });
  const idle = card(quiet, "Pickup off");
  const child = seed.setStatus(card(busy, "Child").id, "ready");
  seed.finish(seed.claim(child.id).id, "failed", "manual stop");
  const parent = card(busy, "Parent"), free = card(busy, "Free");
  seed.addDependency(child.id, parent.id);
  seed.setAutoPickup(busyBoard.id, true, 2, 10);
  seed.close();
  const state = async (boardId: string, cardId: string) => { const { status, attempts } = await server.card(boardId, cardId); return { status, attempts }; };
  try {
    await server.boot();
    assert.equal(await server.cli("ready", idle.id, "--yes", "--board", quietBoard.id), `${idle.id}\tready\tPickup off\n`);
    assert.equal(await server.cli("ready", child.id, "--yes", "--board", busyBoard.id), `${child.id}\tready\tChild\tblocked\n`, "the CLI says the card will wait");
    await server.cli("ready", free.id, "--yes", "--board", busyBoard.id);
    assert.deepEqual(await state(quietBoard.id, idle.id), { status: "ready", attempts: 0 }, "ready with pickup off started nothing");
    assert.deepEqual(await state(busyBoard.id, child.id), { status: "ready", attempts: 1 }, "ready with an unfinished dependency started nothing");
    // A restart guarantees a pickup tick has seen both cards in Ready, without waiting on pickup's timer.
    await server.boot();
    assert.ok((await state(busyBoard.id, free.id)).attempts >= 1, "pickup ran on the busy board: it started the free card");
    assert.deepEqual(await state(busyBoard.id, child.id), { status: "ready", attempts: 1 }, "pickup left the blocked card waiting");
    assert.deepEqual(await state(quietBoard.id, idle.id), { status: "ready", attempts: 0 }, "pickup off left the card alone");
  } finally { await server.close(); }
});

test("a start queued during a restart drain survives the replay while a dependency is unfinished, then runs once it is Done", async () => {
  const server = realServer(["repo"]), [repo] = server.repos;
  const seed = server.seed();
  const repoBoard = seed.addRepo(repo);
  const child = seed.setStatus(seed.createCard({ title: "Child", body: "", repo, triage: true }).id, "ready");
  seed.finish(seed.claim(child.id).id, "failed", "manual stop");
  const parent = seed.createCard({ title: "Parent", body: "", repo, triage: true });
  seed.queueStart(child.id, "person");
  seed.addDependency(child.id, parent.id);
  // Simulate a boot interrupted after reading the queue but before processing this card.
  assert.deepEqual(seed.listDrainQueuedStarts(), [child.id]);
  seed.close();
  try {
    await server.boot();
    const held = await server.card(repoBoard.id, child.id);
    assert.deepEqual([held.status, held.attempts, held.startQueued, held.startQueuedForSlot], ["failed", 1, true, true], "the replay kept the start, now waiting like a slot-queued one");
    await server.post(`/boards/${repoBoard.id}/cards/${parent.id}/status`, { status: "done" });
    await server.boot();
    const started = await server.card(repoBoard.id, child.id);
    assert.deepEqual([started.attempts, started.startQueued], [2, false], "pickup started it once the dependency was Done");
  } finally { await server.close(); }
});

test("moving a Triage card to Ready brings its Triage dependencies, transitively, and leaves finished and unrelated cards", async () => {
  const item = fixture();
  try {
    const make = (title: string, dependsOn?: string[]) => item.board.createCard({ title, body: "", repo: item.repo, dependsOn });
    const leaf = make("Leaf"), mid = make("Mid", [leaf.id]), done = item.board.setStatus(make("Done dep").id, "done"), other = make("Other");
    const top = make("Top", [mid.id, done.id]);
    assert.deepEqual(item.board.moveToReadyWithDependencies(top.id).map(moved => moved.title), ["Top", "Leaf", "Mid"]);
    for (const id of [top.id, mid.id, leaf.id]) assert.equal(item.board.getCard(id)!.status, "ready");
    assert.equal(item.board.getCard(done.id)!.status, "done");
    assert.equal(item.board.getCard(other.id)!.status, "triage");
    assert.match(item.board.listCardEvents(leaf.id).at(-1)!.reason, /Top.*waits on it/);
  } finally { await item.close(); }
});
