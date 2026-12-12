import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { preMigrationDatabase } from "./pre-migration.js";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { Integration } from "../server/integration.js";
import { Worker } from "../server/worker.js";
import { AutoPickup } from "../server/auto-pickup.js";
import { AutoReview, sendBackReason } from "../server/auto-review.js";
import { runningWork } from "../server/running.js";
import { AutoPullRequest } from "../server/auto-pull-request.js";
import { Readiness } from "../server/readiness.js";
import type { PullRequestDraft } from "../server/pr-draft.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-pickup-")), repo = join(dir, "repo"), data = join(dir, "data"), fakePi = join(dir, "fake-pi");
  mkdirSync(repo); execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  // Each run appends its prompt (the last argument) to `prompts`, then waits for `release`.
  writeFileSync(fakePi, `#!/bin/sh\nfor prompt; do :; done\nprintf '%s\\n' "$prompt" >> '${join(dir, "prompts")}'\nwhile [ ! -f '${join(dir, "release")}' ]; do sleep 0.05; done\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`); chmodSync(fakePi, 0o755);
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(repo);
  // No reviewer runs unless a test starts one, and a finished card waiting for review holds an agent slot against pickup.
  board.setAutoReview(repoBoard.id, false);
  const worker = new Worker(board, data, fakePi), pickup = new AutoPickup(board, worker);
  const card = (title: string) => board.setStatus(board.createCard({ title, body: "Small change", repo }).id, "ready");
  return { dir, repo, data, board, repoBoard, worker, pickup, card, release: () => writeFileSync(join(dir, "release"), "ok"), close: async () => { await worker.shutdown(); board.close(); rmSync(dir, { recursive: true, force: true }); } };
}
/**
 * Turns the fixture's board into a pull-request board, and puts Ready cards with pickup on on a second, local board.
 * The agent limit covers every board, and a run on the pull-request board would need a real GitHub remote.
 */
function pullRequestBoardBesidePickup(item: ReturnType<typeof fixture>, titles: string[]) {
  item.board.setRemoteUrl(item.repoBoard.id, "https://github.com/example/repo");
  item.board.setIntegration(item.repoBoard.id, "github-pr");
  const other = join(item.dir, "other");
  mkdirSync(other); execFileSync("git", ["init", "-q", "-b", "main", other]); writeFileSync(join(other, "README.md"), "other\n");
  execFileSync("git", ["-C", other, "add", "."]);
  execFileSync("git", ["-C", other, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  const otherBoard = item.board.addRepo(other);
  item.board.setAutoReview(otherBoard.id, false);
  const ready = titles.map(title => item.board.setStatus(item.board.createCard({ title, body: "Small change", repo: other }).id, "ready"));
  return { ready, startPickup: () => item.board.setAutoPickup(otherBoard.id, true, 2) };
}
/** A card on the fixture's board whose run reached Review without a worker, as on a server that just restarted. */
function finishedCard(item: ReturnType<typeof fixture>, title: string) {
  const card = item.card(title), run = item.board.claim(card.id);
  item.board.attach(run.id, process.pid, item.repo);
  item.board.finish(run.id, "review");
  return { card: item.board.getCard(card.id)!, run: item.board.getRun(run.id)! };
}
async function waitFor(predicate: () => boolean) {
  const end = Date.now() + 5000;
  while (!predicate()) { if (Date.now() > end) throw new Error("Timed out waiting for fake Pi"); await new Promise(resolve => setTimeout(resolve, 25)); }
}
test("auto-pickup is opt-in, starts oldest Ready cards, and counts manual runs toward concurrency", async () => {
  const item = fixture();
  try {
    const manual = item.card("Manual"), first = item.card("First"), second = item.card("Second"), third = item.card("Third");
    item.worker.start(manual);
    item.pickup.tick();
    assert.equal(item.board.listRuns(first.id).length, 0, "disabled boards do not start Pi");
    item.board.setAutoPickup(item.repoBoard.id, true, 2);
    item.pickup.tick();
    assert.equal(item.board.listRuns(first.id)[0]?.status, "running");
    assert.equal(item.board.listRuns(first.id)[0]?.startedBy, "auto");
    assert.equal(item.board.listRuns(manual.id)[0]?.startedBy, "manual");
    assert.equal(item.board.listRuns(second.id).length, 0, "manual run occupies one of two slots");
    assert.throws(() => item.worker.start(second), /2-run concurrency limit/, "manual start cannot bypass the shared cap");
    assert.equal(item.board.listRuns(second.id).length, 0);
    item.release();
    await waitFor(() => item.board.getCard(manual.id)?.status === "review" && item.board.getCard(first.id)?.status === "review");
    item.pickup.tick();
    assert.equal(item.board.listRuns(second.id)[0]?.status, "running");
    assert.equal(item.board.listRuns(third.id)[0]?.status, "running");
    await waitFor(() => item.board.getCard(second.id)?.status === "review" && item.board.getCard(third.id)?.status === "review");
    item.pickup.tick();
    assert.equal(item.board.autoStartsToday(item.repo), 3);
    assert.equal(item.board.listRuns(first.id).length, 1, "reviewed cards never restart automatically");
  } finally { await item.close(); }
});

test("pickup starts the highest priority Ready card first, then the oldest", async () => {
  const item = fixture();
  try {
    const ready = (title: string, priority: number) => item.board.setStatus(item.board.createCard({ title, body: "Small change", repo: item.repo, priority }).id, "ready");
    const oldLow = ready("Old low", -1), oldNormal = ready("Old normal", 0), high = ready("High", 1), newerUrgent = ready("Newer urgent", 2), newestUrgent = ready("Newest urgent", 2);
    assert.deepEqual(item.board.listCards(item.repo).map(card => card.title), ["Newest urgent", "Newer urgent", "High", "Old normal", "Old low"],
      "listing keeps newest-first within a priority");
    item.board.setAutoPickup(item.repoBoard.id, true, 2);
    assert.deepEqual(item.board.listAutoPickupCandidates().map(({ card }) => card.title), ["Newer urgent", "Newest urgent", "High", "Old normal", "Old low"]);
    item.pickup.tick();
    assert.deepEqual([newerUrgent, newestUrgent, high, oldNormal, oldLow].map(card => item.board.listRuns(card.id).length), [1, 1, 0, 0, 0]);
    item.release();
    await waitFor(() => item.board.getCard(newerUrgent.id)?.status === "review" && item.board.getCard(newestUrgent.id)?.status === "review");
    item.board.updateCard(oldLow.id, { title: "Old low", body: "Small change", repo: item.repo, priority: 50 });
    item.pickup.tick();
    assert.deepEqual([high, oldLow, oldNormal].map(card => item.board.listRuns(card.id).length), [1, 1, 0], "a raised priority overtakes older Normal cards; ties go to the oldest");
    await waitFor(() => item.board.getCard(high.id)?.status === "review" && item.board.getCard(oldLow.id)?.status === "review");
  } finally { await item.close(); }
});

test("turning off pickup blocks new runs but leaves already running Pi alone", async () => {
  const item = fixture();
  try {
    const first = item.card("First"), second = item.card("Second");
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    item.pickup.tick();
    item.board.setAutoPickup(item.repoBoard.id, false, 1);
    item.pickup.tick();
    assert.equal(item.board.getCard(first.id)?.status, "running");
    assert.equal(item.board.listRuns(second.id).length, 0);
    item.release();
    await waitFor(() => item.board.getCard(first.id)?.status === "review");
    item.pickup.tick();
    assert.equal(item.board.listRuns(second.id).length, 0);
  } finally { await item.close(); }
});

test("a failed automatic run waits in Failed while pickup starts the next card", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.dir, "fake-pi"), "#!/bin/sh\nexit 2\n");
    const first = item.card("Will fail"), second = item.card("Starts anyway");
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    item.pickup.tick();
    await waitFor(() => item.board.getCard(first.id)?.status === "failed");
    item.pickup.tick();
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupEnabled, true);
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupError, "");
    assert.equal(item.board.listRuns(second.id)[0]?.startedBy, "auto", "the next Ready card starts");
    await waitFor(() => item.board.getCard(second.id)?.status === "failed");
    item.pickup.tick();
    assert.equal(item.board.listRuns(first.id).length, 1, "pickup never restarts a failed card");
  } finally { await item.close(); }
});
test("an explicit disable or a pause never resumes by itself", async () => {
  const item = fixture();
  try {
    const waiting = item.card("Waiting");
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    item.board.setAutoPickup(item.repoBoard.id, false, 1);
    item.pickup.tick();
    assert.equal(item.board.listRuns(waiting.id).length, 0);
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    item.board.pauseAutoPickup(item.repoBoard.id, "Could not start a card");
    item.pickup.tick();
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupEnabled, false);
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupError, "Could not start a card");
    assert.equal(item.board.listRuns(waiting.id).length, 0);
  } finally { await item.close(); }
});
test("boards an older version paused for a failed run resume on startup", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-auto-pickup-"));
  let reopened: Board | undefined;
  try {
    const path = join(dir, "board.sqlite"), db = preMigrationDatabase(path);
    try {
      db.exec("ALTER TABLE boards ADD COLUMN autoPickupResumeOnResolution INTEGER NOT NULL DEFAULT 0");
      db.prepare("INSERT INTO boards(id, repo, autoPickupEnabled, pickupConcurrency, autoPickupError, autoPickupResumeOnResolution) VALUES ('b1', ?, 0, 1, ?, 1)")
        .run(join(dir, "repo"), "An automatic run failed; inspect and integrate its card before pickup resumes");
    } finally { db.close(); }
    reopened = new Board(path);
    assert.equal(reopened.getBoard("b1")?.autoPickupEnabled, true);
    assert.equal(reopened.getBoard("b1")?.autoPickupError, "");
    const check = new DatabaseSync(path);
    try { assert.equal((check.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('boards') WHERE name='autoPickupResumeOnResolution'").get() as { n: number }).n, 0); }
    finally { check.close(); }
  } finally { reopened?.close(); rmSync(dir, { recursive: true, force: true }); }
});
test("with limits off, a used-up start limit and budget do not stop pickup, and concurrency still does", async () => {
  const item = fixture();
  try {
    item.board.setAutoPickup(item.repoBoard.id, true, 1, 1, 0.01);
    assert.equal(item.board.getBoard(item.repoBoard.id)?.limitsEnabled, false, "limits are off by default");
    const first = item.card("First"), second = item.card("Second");
    item.pickup.tick();
    assert.equal(item.board.getCard(first.id)?.status, "running");
    item.pickup.tick();
    assert.equal(item.board.listRuns(second.id).length, 0, "one run at a time still holds");
    item.release();
    await waitFor(() => item.board.getCard(first.id)?.status === "review");
    item.pickup.tick();
    assert.equal(item.board.listRuns(second.id)[0]?.startedBy, "auto", "the 1-start limit does not apply while limits are off");
    item.board.setLimitsEnabled(item.repoBoard.id, true);
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupNextAt !== null, true, "turning limits on applies the stored limit");
  } finally { await item.close(); }
});

test("a pickup tick looks up candidates once, and Ready cards are built without loading boards", async () => {
  const item = fixture();
  try {
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    const ready = item.card("Ready one");
    const listBoards = item.board.listBoards.bind(item.board);
    item.board.listBoards = () => { throw new Error("a Ready card must not load every board"); };
    assert.equal(item.board.getCard(ready.id)?.status, "ready");
    item.board.listBoards = listBoards;
    let lookups = 0;
    const candidates = item.board.listAutoPickupCandidates.bind(item.board);
    item.board.listAutoPickupCandidates = () => { lookups++; return candidates(); };
    item.pickup.tick();
    assert.equal(lookups, 1);
    assert.equal(item.board.getCard(ready.id)?.status, "running");
    item.release();
    await waitFor(() => item.board.getCard(ready.id)?.status === "review");
  } finally { await item.close(); }
});

test("the machine-wide agent limit holds pickup and automatic starts on every board, but a person's run still starts", async () => {
  const item = fixture();
  try {
    item.board.updateSettings({ maxActiveAgents: 1 });
    assert.throws(() => item.board.updateSettings({ maxActiveAgents: 33 }), /0 \(automatic\) or from 1 to 32/);
    assert.throws(() => item.board.updateSettings({ maxActiveAgents: -1 }), /0 \(automatic\)/);
    item.board.setAutoPickup(item.repoBoard.id, true, 3);
    const first = item.card("First"), second = item.card("Second"), mine = item.card("Mine");
    item.pickup.tick();
    item.pickup.tick();
    assert.equal(item.board.getCard(first.id)?.status, "running");
    assert.equal(item.board.listRuns(second.id).length, 0, "the board has room but the machine does not");
    assert.deepEqual(item.board.machineCapacity(), { setting: 1, limit: 1, active: 1 });
    assert.throws(() => item.worker.start(item.board.getCard(second.id)!, { kind: "rework", why: "to fix failing CI" }), /limit of 1 agents at once across all boards/,
      "automatic fixes started as manual runs wait too");
    item.worker.start(item.board.getCard(mine.id)!, { kind: "person" });
    assert.equal(item.board.getCard(mine.id)?.status, "running", "a run the operator starts is never refused");
    item.release();
    await waitFor(() => item.board.getCard(first.id)?.status === "review" && item.board.getCard(mine.id)?.status === "review");
    item.pickup.tick();
    assert.equal(item.board.getCard(second.id)?.status, "running", "a freed slot goes to the next card");
  } finally { await item.close(); }
});

test("a freed agent slot goes to a waiting review before pickup starts another card", async () => {
  const item = fixture();
  try {
    // The reviewer holds its slot until `review-release`, then hands the card to a person.
    const reviewerPi = join(item.dir, "fake-reviewer"), reviewRelease = join(item.dir, "review-release");
    const verdict = '{"verdict":"needs_human","reason":"A person should look"}';
    writeFileSync(reviewerPi, `#!/bin/sh\nwhile [ ! -f '${reviewRelease}' ]; do sleep 0.05; done\ncat <<'EVENTS'\n${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: verdict }] } })}\n{"type":"agent_settled","aborted":false}\nEVENTS\n`); chmodSync(reviewerPi, 0o755);
    const review = new AutoReview(item.board, new Integration(item.board, item.data), reviewerPi);
    item.board.updateSettings({ maxActiveAgents: 2 });
    item.board.setAutoReview(item.repoBoard.id, true);
    item.board.setAutoReviewConcurrency(item.repoBoard.id, 2);
    const enabledAt = item.board.getBoard(item.repoBoard.id)!.autoReviewEnabledAt!;
    await waitFor(() => new Date().toISOString() > enabledAt);
    // Runs within the limit of 2 (started by Topiary, not a person), each leaving work to review.
    const runTwo = (cards: ReturnType<typeof item.card>[]) => {
      for (const card of cards) writeFileSync(join(item.worker.start(card).worktree!, "README.md"), `${card.title}\n`);
      assert.equal(item.board.machineCapacity().active, 2);
    };
    const inReview = (cards: { id: string }[]) => waitFor(() => cards.every(card => item.board.getCard(card.id)?.status === "review"));
    const seeded = Array.from({ length: 6 }, (_, i) => item.card(`Reviewed later ${i}`));
    for (let i = 0; i < 6; i += 2) { runTwo(seeded.slice(i, i + 2)); item.release(); await inReview(seeded.slice(i, i + 2)); rmSync(join(item.dir, "release")); }
    assert.equal(item.board.listAutoReviewCandidates().length, 6, "six completed runs wait for review");
    // Two runs hold both slots with pickup on and Ready cards behind them.
    item.board.setAutoPickup(item.repoBoard.id, true, 2);
    const holding = [item.card("Holding 1"), item.card("Holding 2")];
    runTwo(holding);
    const ready = [item.card("Next 1"), item.card("Next 2")];
    const reads = mock.method(item.board as unknown as { awaitsAutoReview: () => boolean }, "awaitsAutoReview");
    item.pickup.tick();
    assert.equal(reads.mock.callCount(), 0, "a full machine reads no Review cards");
    assert.deepEqual(item.board.machineCapacity(), { setting: 2, limit: 2, active: 2 }, "both machine slots are taken");
    item.release();
    await inReview(holding);
    assert.equal(item.board.listAutoReviewCandidates().length, 8);
    assert.equal(item.board.machineCapacity().active, 0);
    // The pickup tick comes round first, as it does every 2 seconds against the review tick's 5.
    reads.mock.resetCalls();
    item.pickup.tick();
    assert.deepEqual(ready.map(card => item.board.listRuns(card.id).length), [0, 0], "pickup leaves the free slots to the waiting reviews");
    assert.ok(reads.mock.callCount() <= 2, `counting stops at the 2 free slots (read ${reads.mock.callCount()})`);
    reads.mock.restore();
    assert.match(item.board.autoStartRefusal(item.board.getBoard(item.repoBoard.id)!)?.reason ?? "", /2 finished cards wait for an agent slot/);
    const reviewing = review.tick();
    assert.equal(item.board.machineCapacity().active, 2, "both slots went to reviews");
    item.pickup.tick();
    assert.deepEqual(ready.map(card => item.board.listRuns(card.id).length), [0, 0]);
    writeFileSync(reviewRelease, "ok");
    await reviewing;
    // Two reviews finished and six still wait, so their slots go to the next two reviews rather than a new card.
    item.pickup.tick();
    assert.deepEqual(ready.map(card => item.board.listRuns(card.id).length), [0, 0], "the slots two reviews freed are not taken by pickup");
    const next = review.tick();
    assert.equal(item.board.machineCapacity().active, 2, "the next two reviews took the slots");
    assert.equal(item.board.listAutoReviewCandidates().length, 4);
    await next;
    while (item.board.listAutoReviewCandidates().length) await review.tick();
    item.pickup.tick();
    assert.deepEqual(ready.map(card => item.board.getCard(card.id)?.status), ["running", "running"], "pickup carries on once no review waits");
  } finally { await item.close(); }
});

test("an automatic pull request draft waits for an agent slot, holds one while it drafts, and goes before pickup", async () => {
  const item = fixture();
  let finishDraft = () => {};
  try {
    item.board.updateSettings({ maxActiveAgents: 2 });
    const { ready, startPickup } = pullRequestBoardBesidePickup(item, ["Next 1", "Next 2"]);
    item.board.setAutoPullRequest(item.repoBoard.id, true);
    const enabledAt = item.board.getBoard(item.repoBoard.id)!.autoPullRequestEnabledAt!;
    await waitFor(() => new Date().toISOString() > enabledAt);
    const finished = item.card("Finished"), run = item.board.claim(finished.id);
    item.board.finish(run.id, "review");
    let drafts = 0;
    const drafted = new Promise<void>(resolve => { finishDraft = resolve; });
    const auto = new AutoPullRequest(item.board, () => "f".repeat(64), async () => { drafts++; await drafted; return { title: "t", body: "b" }; }, async card => {
      item.board.recordPullRequest(card.id, { number: 7, url: "https://github.com/example/repo/pull/7", state: "OPEN" });
      item.board.recordPullRequestPush(card.id, run.id, null);
      return item.board.getCard(card.id)!;
    });
    // Two runs Topiary started hold both slots, so the draft waits for one.
    const held = [item.board.claim(item.card("Held 1").id), item.board.claim(item.card("Held 2").id)];
    const idle = auto.tick();
    assert.equal(drafts, 0, "a draft waits while the machine is full");
    await idle;
    for (const heldRun of held) item.board.finish(heldRun.id, "failed");
    startPickup();
    item.pickup.tick();
    assert.deepEqual(ready.map(card => item.board.getCard(card.id)?.status), ["running", "ready"], "one slot is left for the waiting draft");
    const opening = auto.tick();
    assert.equal(drafts, 1);
    assert.equal(item.board.machineCapacity().active, 2, "the draft holds an agent slot");
    item.pickup.tick();
    assert.equal(item.board.getCard(ready[1].id)?.status, "ready");
    finishDraft();
    await opening;
    assert.equal(item.board.getCard(finished.id)?.prState, "OPEN");
    assert.equal(item.board.machineCapacity().active, 1, "the slot frees once the pull request opens");
    item.pickup.tick();
    assert.equal(item.board.getCard(ready[1].id)?.status, "running", "pickup takes the freed slot once nothing waits");
  } finally { finishDraft(); await item.close(); }
});

test("a pull request draft written at Review waits for an agent slot, holds one while it drafts, and goes before pickup", async () => {
  const item = fixture();
  let finishDraft = () => {};
  try {
    item.board.updateSettings({ maxActiveAgents: 2 });
    // Neither auto-review nor automatic pull requests: the draft is written in the background for Approve.
    const { ready: [next], startPickup } = pullRequestBoardBesidePickup(item, ["Next"]);
    const { card } = finishedCard(item, "At Review");
    let drafts = 0;
    const drafted = new Promise<void>(resolve => { finishDraft = resolve; });
    const checks = { checkHooks: async () => ({ state: "unchecked" as const, candidate: null, detail: "" }) } as unknown as Integration;
    const readiness = new Readiness(item.board, checks, {
      draft: async () => { drafts++; await drafted; return { title: "t", body: "b", source: "agent", problem: "", templatePath: null, semantic: null } satisfies PullRequestDraft; },
      sendBack: () => true,
    });
    // Two runs Topiary started hold both slots, so the draft queues.
    const held = [item.board.claim(item.card("Held 1").id), item.board.claim(item.card("Held 2").id)];
    readiness.prepare(card);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(drafts, 0, "the draft waits while the machine is full");
    item.board.finish(held[0].id, "failed");
    startPickup();
    item.pickup.tick();
    assert.equal(item.board.getCard(next.id)?.status, "ready", "the freed slot is left to the waiting draft");
    await waitFor(() => drafts === 1);
    assert.equal(item.board.machineCapacity().active, 2, "the draft holds the slot while it drafts");
    item.pickup.tick();
    assert.equal(item.board.getCard(next.id)?.status, "ready");
    finishDraft();
    await waitFor(() => item.board.machineCapacity().active === 1);
    assert.equal(JSON.parse(item.board.getReadiness(item.board.listRuns(card.id)[0].id) ?? "{}").draft?.title, "t");
    item.pickup.tick();
    assert.equal(item.board.getCard(next.id)?.status, "running", "pickup takes the slot once the draft settles");
    item.board.finish(held[1].id, "failed");
  } finally { finishDraft(); await item.close(); }
});

test("a waiting Review draft starts at once when someone asks for it, and a new attempt drops it from the queue", async () => {
  const item = fixture();
  try {
    item.board.updateSettings({ maxActiveAgents: 1 });
    pullRequestBoardBesidePickup(item, []);
    const asked = finishedCard(item, "Asked for"), dropped = finishedCard(item, "Rerun");
    const drafts: string[] = [];
    const checks = { checkHooks: async () => ({ state: "unchecked" as const, candidate: null, detail: "" }) } as unknown as Integration;
    const readiness = new Readiness(item.board, checks, {
      draft: async card => { drafts.push(card.title); return { title: "t", body: "b", source: "agent", problem: "", templatePath: null, semantic: null } satisfies PullRequestDraft; },
      sendBack: () => true,
    });
    const held = item.board.claim(item.card("Held").id);
    readiness.prepare(asked.card); readiness.prepare(dropped.card);
    assert.equal(item.board.waitingForAgentSlot(), 0, "a full machine has no slot to hold");
    readiness.cancel(dropped.card.id);
    assert.equal((await readiness.draft(asked.card)).title, "t", "Approve's dialog gets its draft without waiting for a slot");
    assert.deepEqual(drafts, ["Asked for"]);
    item.board.finish(held.id, "failed");
    assert.equal(item.board.waitingForAgentSlot(), 0, "nothing is left waiting");
    assert.equal(item.board.machineCapacity().active, 0, "every slot came back");
  } finally { await item.close(); }
});

test("with auto-review and automatic pull requests on, eight queued reviews hold only the board's one review slot, counted without loading cards", async () => {
  const item = fixture();
  try {
    item.board.updateSettings({ maxActiveAgents: 2 });
    const { ready, startPickup } = pullRequestBoardBesidePickup(item, ["Next 1", "Next 2"]);
    item.board.setAutoReview(item.repoBoard.id, true);
    item.board.setAutoPullRequest(item.repoBoard.id, true);
    assert.equal(item.board.getBoard(item.repoBoard.id)!.autoReviewConcurrency, 1);
    const enabledAt = [item.board.getBoard(item.repoBoard.id)!.autoReviewEnabledAt!, item.board.getBoard(item.repoBoard.id)!.autoPullRequestEnabledAt!].sort().at(-1)!;
    await waitFor(() => new Date().toISOString() > enabledAt);
    for (let i = 0; i < 8; i++) finishedCard(item, `Finished ${i}`);
    assert.equal(item.board.listAutoReviewCandidates().length, 8);
    assert.equal(item.board.listAutoPullRequestCandidates().length, 0, "the reviewer goes first, so no pull request waits as well");
    const loads = mock.method(item.board, "getCard");
    assert.equal(item.board.waitingForAgentSlot(), 1, "one review can start on this board, so one slot is held for it");
    assert.equal(loads.mock.callCount(), 0, "counting reads no full cards");
    loads.mock.restore();
    startPickup();
    item.pickup.tick();
    assert.deepEqual(ready.map(card => item.board.getCard(card.id)?.status), ["running", "ready"], "the second slot goes to pickup");
  } finally { await item.close(); }
});

test("a rolling six-start limit prevents unbounded model spend and persists after reopening", async () => {
  const item = fixture();
  try {
    item.board.setLimitsEnabled(item.repoBoard.id, true);
    item.release();
    item.board.setAutoPickup(item.repoBoard.id, true, 2);
    for (let i = 0; i < 7; i++) item.card(`Task ${i}`);
    for (let i = 0; i < 6; i += 2) { item.pickup.tick(); await waitFor(() => item.board.autoStartsToday(item.repo) === i + 2 && item.board.runningCount(item.repo) === 0); }
    item.pickup.tick();
    assert.equal(item.board.autoStartsToday(item.repo), 6);
    assert.equal(item.board.listCards(item.repo).filter(card => card.status === "ready").length, 1);
    const capped = item.board.getBoard(item.repoBoard.id)!;
    assert.equal(capped.pickupDailyLimit, 6);
    assert.equal(capped.autoPickupStarts, 6);
    const oldest = item.board.listRuns(item.board.listCards(item.repo).find(card => card.title === "Task 0")!.id)[0].startedAt;
    assert.equal(capped.autoPickupNextAt, new Date(Date.parse(oldest) + 86_400_000).toISOString());
    const second = new Board(join(item.dir, "board.sqlite"));
    assert.equal(second.autoStartsToday(item.repo), 6);
    assert.equal(second.listAutoPickupCandidates().length, 0);
    assert.equal(second.getBoard(item.repoBoard.id)?.autoPickupNextAt, capped.autoPickupNextAt);
    assert.throws(() => second.setAutoPickup(item.repoBoard.id, true, 2, -1), /daily.*limit/i);
    second.setAutoPickup(item.repoBoard.id, true, 2, 0);
    assert.equal(second.getBoard(item.repoBoard.id)?.autoPickupNextAt, null);
    assert.equal(second.listAutoPickupCandidates().length > 0, true);
    second.setAutoPickup(item.repoBoard.id, true, 2, 99);
    assert.equal(second.getBoard(item.repoBoard.id)?.pickupDailyLimit, 99);
    assert.equal(second.listAutoPickupCandidates().length, 1);
    assert.throws(() => second.resetAutoPickupLimit(item.repoBoard.id), /limit|enabled/i);
    assert.throws(() => second.setAutoPickup(item.repoBoard.id, true, 2, 100), /daily.*limit/i);
    second.setAutoPickup(item.repoBoard.id, true, 2, 6);
    second.close();
  } finally { await item.close(); }
});

test("a start in the same millisecond as a reset counts against the new limit", async () => {
  const item = fixture();
  mock.timers.enable({ apis: ["Date"], now: new Date() });
  try {
    item.board.setLimitsEnabled(item.repoBoard.id, true);
    const first = item.card("Before reset"), second = item.card("After reset"), third = item.card("Blocked");
    item.board.setAutoPickup(item.repoBoard.id, true, 2, 1);
    const before = item.board.claim(first.id, { kind: "pickup" });
    item.board.finish(before.id, "review");
    item.board.resetAutoPickupLimit(item.repoBoard.id);
    const after = item.board.claim(second.id, { kind: "pickup" });
    assert.equal(after.startedAt, before.startedAt);
    item.board.finish(after.id, "review");
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupStarts, 1);
    assert.throws(() => item.board.claim(third.id, { kind: "pickup" }), /not eligible/);
  } finally { mock.timers.reset(); await item.close(); }
});

test("an explicit reset clears the rolling count but retains run history and permits another start", async () => {
  const item = fixture();
  try {
    item.board.setLimitsEnabled(item.repoBoard.id, true);
    item.release();
    item.board.setAutoPickup(item.repoBoard.id, true, 2, 1);
    const first = item.card("First"), second = item.card("After reset");
    item.pickup.tick();
    await waitFor(() => item.board.getCard(first.id)?.status === "review");
    item.pickup.tick();
    assert.equal(item.board.getCard(second.id)?.status, "ready");
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupStarts, 1);
    assert.throws(() => item.board.resetAutoPickupLimit("missing"), /Board not found/);
    item.board.resetAutoPickupLimit(item.repoBoard.id);
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupStarts, 0);
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupNextAt, null);
    assert.equal(item.board.listRuns(first.id).length, 1, "reset does not erase attempts");
    item.pickup.tick();
    await waitFor(() => item.board.getCard(second.id)?.status === "review");
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupStarts, 1);
  } finally { await item.close(); }
});

test("a second Board connection does not interrupt live runs; explicit server recovery does", async () => {
  const item = fixture();
  try {
    const card = item.card("Active");
    item.worker.start(card);
    const second = new Board(join(item.dir, "board.sqlite"));
    assert.equal(second.getCard(card.id)?.status, "running");
    item.release();
    await waitFor(() => item.board.getCard(card.id)?.status === "review");
    second.close();
    const afterRestart = new Board(join(item.dir, "board.sqlite"));
    rmSync(join(item.dir, "release")); // so the next fake Pi keeps running: recovery interrupts only a run whose Pi is alive
    const another = item.card("Interrupted");
    item.worker.start(another);
    await waitFor(() => !!item.board.listRuns(another.id)[0]?.pid);
    afterRestart.recoverInterruptedRuns(); // Only the exclusive-lock server calls this after startup.
    assert.equal(afterRestart.getCard(another.id)?.status, "interrupted");
    afterRestart.setAutoPickup(item.repoBoard.id, true, 1);
    assert.equal(afterRestart.autoPickupBlocker(afterRestart.getBoard(item.repoBoard.id)!), undefined, "an interrupted card waits without pausing pickup");
    item.release();
    afterRestart.close();
  } finally { await item.close(); }
});

test("a reached daily cost budget makes pickup wait with a reason while manual starts still run", async () => {
  const item = fixture();
  try {
    item.board.setLimitsEnabled(item.repoBoard.id, true);
    const usage = { input: 1000, output: 200, cacheRead: 50, cacheWrite: 10, totalTokens: 1260, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.6 } };
    writeFileSync(join(item.dir, "fake-pi"), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage } })}' '{"type":"agent_settled","aborted":false}'\n`);
    assert.equal(item.board.getBoard(item.repoBoard.id)?.pickupCostBudget, null, "budget is off by default");
    assert.throws(() => item.board.setAutoPickup(item.repoBoard.id, true, 1, 6, 0), /cost budget/);
    const first = item.card("First"), second = item.card("Second"), manual = item.card("Manual");
    item.board.setAutoPickup(item.repoBoard.id, true, 1, 6, 1);
    item.pickup.tick();
    await waitFor(() => item.board.getCard(first.id)?.status === "review");
    assert.equal(item.board.getBoard(item.repoBoard.id)?.cost24h, 0.6);
    item.pickup.tick();
    await waitFor(() => item.board.getCard(second.id)?.status === "review");
    const capped = item.board.getBoard(item.repoBoard.id)!;
    assert.ok(Math.abs(capped.cost24h - 1.2) < 1e-9);
    assert.equal(capped.autoPickupBudgetReached, true);
    assert.equal(capped.autoPickupEnabled, true, "budget waits like the start limit instead of disabling pickup");
    item.pickup.tick();
    assert.equal(item.board.listRuns(manual.id).length, 0, "pickup waits at the budget");
    assert.throws(() => item.board.claim(manual.id, { kind: "pickup" }), /not eligible/);
    item.worker.start(item.board.getCard(manual.id)!);
    await waitFor(() => item.board.getCard(manual.id)?.status === "review");
    item.board.setAutoPickup(item.repoBoard.id, true, 1, 6, null);
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupBudgetReached, false, "turning the budget off clears the wait");
  } finally { await item.close(); }
});

test("a refused push at the run limit keeps the hook output and goes to the agent when a slot frees", async () => {
  const item = fixture();
  try {
    const refused = item.card("Refused push"), busy = item.card("Busy");
    item.worker.start(refused);
    item.release();
    await waitFor(() => item.board.getCard(refused.id)?.status === "review");
    rmSync(join(item.dir, "release"));
    item.worker.start(busy);
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    item.board.recordPushFailure(refused.id, "abc123", "Unused exports (1)\ncountryCode");
    assert.equal(item.worker.startHookFix(item.board.getCard(refused.id)!), false, "at the limit the fix waits");
    assert.equal(item.board.getCiFeedback(refused.id)?.source, "push", "the hook output is kept for the waiting run");
    item.pickup.tick();
    assert.equal(item.board.listRuns(refused.id).length, 1, "still no slot");
    item.release();
    await waitFor(() => item.board.getCard(busy.id)?.status === "review");
    item.pickup.tick();
    assert.equal(item.board.listRuns(refused.id)[0]?.status, "running");
    assert.equal(item.board.listRuns(refused.id)[0]?.startedBy, "manual", "an operator's Approve asked for it, so it does not count as auto-pickup");
    assert.equal(item.board.getCiFeedback(refused.id), undefined, "the run took the hook output");
  } finally { await item.close(); }
});

test("a refused push held by the run limit shows in running as a queued run, not as a card waiting for you", async () => {
  const { runningView } = await import("../shared/card-state.ts");
  const item = fixture();
  try {
    const refused = item.card("Refused push"), busy = item.card("Busy");
    item.worker.start(refused);
    item.release();
    await waitFor(() => item.board.getCard(refused.id)?.status === "review");
    rmSync(join(item.dir, "release"));
    item.worker.start(busy);
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    item.board.recordPushFailure(refused.id, "abc123", "Unused exports (1)");
    assert.equal(item.worker.startHookFix(item.board.getCard(refused.id)!), false, "at the limit the fix waits");
    assert.equal(item.board.getCard(refused.id)!.startQueued, false, "a hook fix is not a queued start");
    const work = () => runningWork(item.board, { runs: item.worker.activeRuns(), reviews: [], drafts: [], opening: new Set(), pushing: new Map() });
    assert.deepEqual(work().map(entry => [entry.kind, entry.title, entry.queued]), [["run", "Busy", false], ["run", "Refused push", true]]);
    const view = runningView(work(), item.board.listCards(), item.board.listBoards());
    assert.deepEqual(view.waiting, [], "the refused card is the agent's next, not yours");
    assert.deepEqual([view.active.map((entry: { title: string }) => entry.title), view.queued.runs], [["Busy"], 1]);
    item.release();
    await waitFor(() => item.board.getCard(busy.id)?.status === "review");
    item.pickup.tick();
    assert.deepEqual(work().map(entry => [entry.kind, entry.title, entry.queued]), [["run", "Refused push", false]], "the fix runs once a slot frees");
  } finally { await item.close(); }
});

test("a reviewer send-back at the run limit is queued and starts with the requested changes when a run finishes", async () => {
  const item = fixture();
  try {
    const reviewerPi = join(item.dir, "fake-reviewer");
    const verdict = '{"verdict":"request_changes","reason":"Missing a test","changes":[{"path":"README.md","severity":"major","category":"testing","title":"Empty case untested","why":"Empty case untested.","fix":"Cover the empty case"}]}';
    writeFileSync(reviewerPi, `#!/bin/sh\ncat <<'EVENTS'\n${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: verdict }] } })}\n{"type":"agent_settled","aborted":false}\nEVENTS\n`); chmodSync(reviewerPi, 0o755);
    const review = new AutoReview(item.board, new Integration(item.board, item.data), reviewerPi, card => item.worker.start(card, { kind: "send-back", why: sendBackReason }));
    item.board.setAutoReview(item.repoBoard.id, true);
    // Auto-review takes only runs that finish after it was enabled.
    const enabledAt = item.board.getBoard(item.repoBoard.id)!.autoReviewEnabledAt!;
    await waitFor(() => new Date().toISOString() > enabledAt);
    const sent = item.card("Sent back"), busy = item.card("Busy");
    const first = item.worker.start(sent);
    writeFileSync(join(first.worktree!, "README.md"), "changed\n");
    item.release();
    await waitFor(() => item.board.getCard(sent.id)?.status === "review");
    rmSync(join(item.dir, "release"));
    item.worker.start(busy);
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    await review.tick();
    const queued = item.board.getCard(sent.id)!;
    assert.equal(queued.status, "review");
    assert.equal(item.board.listRuns(sent.id).length, 1, "the run limit kept the new attempt from starting");
    assert.equal(queued.startQueued, true);
    assert.equal(queued.startQueuedForSlot, true, "it waits for a run to finish, not for a restart");
    assert.match(item.board.listCardEvents(sent.id).at(-1)!.reason, /run limit.*starts when a run finishes/);
    item.pickup.tick();
    assert.equal(item.board.listRuns(sent.id).length, 1, "still no slot");
    item.release();
    await waitFor(() => item.board.getCard(busy.id)?.status === "review");
    item.pickup.tick();
    const second = item.board.listRuns(sent.id)[0];
    assert.equal(second.attempt, 2);
    assert.equal(second.startedBy, "manual", "the reviewer asked for it, so it does not count as auto-pickup");
    assert.equal(item.board.getCard(sent.id)!.startQueued, false, "the queue entry is used up");
    assert.ok(item.board.listCardEvents(sent.id).some(event => event.reason === `Attempt 2 started ${sendBackReason}`));
    await waitFor(() => item.board.getRun(second.id)?.status === "review");
    const prompts = readFileSync(join(item.dir, "prompts"), "utf8");
    assert.match(prompts.slice(prompts.lastIndexOf(`Task from Topiary card ${sent.id}`)), /agent reviewer[^]*Fix: Cover the empty case/);
  } finally { await item.close(); }
});

test("a restart retry waiting for a slot is dropped when its board is removed, and never starts once the slot frees", async () => {
  const item = fixture();
  try {
    item.board.updateSettings({ maxActiveAgents: 1 });
    const cutOff = item.card("Cut off");
    item.board.claim(cutOff.id);
    item.board.recoverInterruptedRuns(); // no PID was recorded, so its Pi is gone and the retry waits for a slot
    assert.equal(item.board.getCard(cutOff.id)?.startQueuedForSlot, true);
    // Another board's run holds the machine's only slot.
    const other = join(item.dir, "other");
    mkdirSync(other); execFileSync("git", ["init", "-q", "-b", "main", other]);
    writeFileSync(join(other, "README.md"), "other\n");
    execFileSync("git", ["-C", other, "add", "."]);
    execFileSync("git", ["-C", other, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
    item.board.addRepo(other, false);
    const busy = item.board.setStatus(item.board.createCard({ title: "Busy", body: "Small change", repo: other }).id, "ready");
    item.worker.start(busy);
    item.pickup.tick();
    assert.equal(item.board.listRuns(cutOff.id).length, 1, "the retry waits while the slot is taken");
    item.board.archiveBoard(item.repoBoard.id);
    item.release();
    await waitFor(() => item.board.getCard(busy.id)?.status === "review");
    item.pickup.tick();
    assert.equal(item.board.listRuns(cutOff.id).length, 1, "no attempt starts on a removed board");
    assert.equal(item.board.isStartQueued(cutOff.id), false);
  } finally { await item.close(); }
});

test("a send-back waiting for a slot outlives a restart replay and is dropped once the card no longer needs it", async () => {
  const item = fixture();
  try {
    const card = item.card("Approved meanwhile");
    item.board.queueStart(card.id, "send-back", { why: sendBackReason });
    assert.deepEqual(item.board.listDrainQueuedStarts(), [], "the restart replay never takes a start that waits for a slot");
    assert.equal(item.board.isStartQueued(card.id), true);
    item.board.setStatus(card.id, "done");
    item.pickup.tick();
    assert.equal(item.board.listRuns(card.id).length, 0);
    assert.equal(item.board.isStartQueued(card.id), false);
  } finally { await item.close(); }
});

test("any run that claims the card uses up its queued send-back, so pickup never starts a second one", async () => {
  const item = fixture();
  try {
    const card = item.card("Started by hand");
    item.board.queueStart(card.id, "send-back", { why: sendBackReason });
    const manual = item.worker.start(item.board.getCard(card.id)!);
    assert.equal(item.board.isStartQueued(card.id), false, "the claim consumed the queued start");
    item.release();
    await waitFor(() => item.board.getRun(manual.id)?.status === "review");
    item.pickup.tick();
    assert.equal(item.board.listRuns(card.id).length, 1, "pickup started nothing further");
    item.board.queueStart(card.id, "send-back", { why: sendBackReason });
    item.board.finish(item.board.claim(card.id).id, "failed", "Rebase conflicted");
    item.pickup.tick();
    assert.equal(item.board.listRuns(card.id).length, 2, "a failed attempt used it up too");
    assert.equal(item.board.isStartQueued(card.id), false);
  } finally { await item.close(); }
});

const providerFailurePi = (
  item: ReturnType<typeof fixture>,
  errorMessage: string,
) =>
  writeFileSync(
    join(item.dir, "fake-pi"),
    `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage } })}'\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`,
  );
const DNS = "cannot resolve tunnel destination api.anthropic.com (ETIMEDOUT)";
/** Pretends the card's backoff has run out. */
const expireBackoff = (item: ReturnType<typeof fixture>, id: string) => {
  const db = new DatabaseSync(join(item.dir, "board.sqlite"));
  try {
    db.prepare("UPDATE cards SET autoRetryAt=? WHERE id=?").run(
      new Date(Date.now() - 1000).toISOString(),
      id,
    );
  } finally {
    db.close();
  }
};

test("a temporary provider failure returns the card to Ready, retries after a backoff, and pickup keeps running", async () => {
  const item = fixture();
  try {
    providerFailurePi(item, DNS);
    const flaky = item.card("Flaky network");
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    item.pickup.tick();
    await waitFor(() => item.board.listRuns(flaky.id)[0]?.status === "failed");
    let card = item.board.getCard(flaky.id)!;
    assert.equal(card.status, "ready");
    assert.equal(card.autoRetries, 1);
    const wait = Date.parse(card.autoRetryAt!) - Date.now();
    assert.ok(
      wait > 50_000 && wait <= 60_000,
      `first retry waits 1 minute, got ${wait}ms`,
    );
    assert.equal(item.board.listRuns(flaky.id)[0].failureKind, "transient");
    item.pickup.tick();
    assert.equal(
      item.board.getBoard(item.repoBoard.id)?.autoPickupEnabled,
      true,
      "pickup is not paused",
    );
    assert.equal(
      item.board.listRuns(flaky.id).length,
      1,
      "the card waits out its backoff",
    );
    assert.throws(() => item.board.claim(flaky.id, { kind: "pickup" }), /not eligible/);
    // The network recovers, and the backoff passes.
    writeFileSync(
      join(item.dir, "fake-pi"),
      `#!/bin/sh\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`,
    );
    expireBackoff(item, flaky.id);
    item.pickup.tick();
    await waitFor(() => item.board.getCard(flaky.id)?.status === "review");
    card = item.board.getCard(flaky.id)!;
    assert.equal(item.board.listRuns(flaky.id).length, 2);
    assert.equal(
      card.autoRetries,
      0,
      "a successful run clears the retry count",
    );
    assert.equal(card.autoRetryAt, null);
    assert.equal(
      item.board.getBoard(item.repoBoard.id)?.autoPickupEnabled,
      true,
    );
  } finally {
    await item.close();
  }
});

test("a temporary provider failure retries after 1, 5 and 15 minutes, then the fourth failure pauses pickup", async () => {
  const item = fixture();
  try {
    providerFailurePi(item, "Rate limited: 429 rate_limit_error");
    const stuck = item.card("Never recovers");
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    const minutes: number[] = [];
    for (let round = 1; round <= 3; round++) {
      item.pickup.tick();
      await waitFor(
        () =>
          item.board.listRuns(stuck.id).length === round &&
          item.board.getCard(stuck.id)?.status === "ready",
      );
      const card = item.board.getCard(stuck.id)!;
      assert.equal(card.autoRetries, round);
      minutes.push(
        Math.round((Date.parse(card.autoRetryAt!) - Date.now()) / 60_000),
      );
      item.pickup.tick();
      assert.equal(
        item.board.getBoard(item.repoBoard.id)?.autoPickupEnabled,
        true,
      );
      expireBackoff(item, stuck.id);
    }
    assert.deepEqual(minutes, [1, 5, 15]);
    item.pickup.tick();
    await waitFor(() => item.board.getCard(stuck.id)?.status === "failed");
    assert.equal(item.board.listRuns(stuck.id).length, 4);
    const waiting = item.card("Waiting");
    item.pickup.tick();
    assert.equal(
      item.board.getBoard(item.repoBoard.id)?.autoPickupEnabled,
      true,
    );
    assert.equal(item.board.listRuns(waiting.id).length, 1, "the next card starts");
    assert.equal(item.board.listRuns(stuck.id).length, 4, "the failed card is not restarted");
    assert.match(
      item.board.listCardEvents(stuck.id).at(-1)!.reason,
      /after 3 automatic retries/,
    );
  } finally {
    await item.close();
  }
});

test("an HTTP 502 from the provider proxy schedules one retry, records it on the run, and explains it on the card", async () => {
  const item = fixture();
  try {
    providerFailurePi(item, '502 {"error":"acp-proxy failure: upstream-timeout ETIMEDOUT api.anthropic.com","detail":"Error: upstream request failed: kind=upstream-timeout code=ETIMEDOUT message=fetch failed"}');
    const flaky = item.card("Proxy hiccup");
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    item.pickup.tick();
    await waitFor(() => item.board.listRuns(flaky.id)[0]?.status === "failed");
    const [run] = item.board.listRuns(flaky.id);
    assert.match(run.error ?? "", /^Provider request failed \(HTTP 502\)/);
    assert.equal(run.failureKind, "transient");
    assert.equal(run.retryScheduled, 1);
    const card = item.board.getCard(flaky.id)!;
    assert.equal(card.status, "ready");
    assert.equal(card.autoRetries, 1);
    assert.ok(card.autoRetryAt);
    assert.match(item.board.listCardEvents(flaky.id).at(-1)!.reason, /automatic retry 1 of 3/);
    item.pickup.tick();
    assert.equal(item.board.listRuns(flaky.id).length, 1, "only one retry is queued, and it waits for its backoff");
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupEnabled, true);
  } finally {
    await item.close();
  }
});

test("a provider failure with no explanation is not retried", async () => {
  const item = fixture();
  try {
    providerFailurePi(item, "");
    const unexplained = item.card("No detail"), waiting = item.card("Waiting");
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    item.pickup.tick();
    await waitFor(() => item.board.getCard(unexplained.id)?.status === "failed");
    const [run] = item.board.listRuns(unexplained.id);
    assert.equal(run.failureKind, "unknown");
    assert.equal(run.retryScheduled, 0);
    const card = item.board.getCard(unexplained.id)!;
    assert.equal(card.autoRetries, 0);
    assert.equal(card.autoRetryAt, null);
    item.pickup.tick();
    assert.equal(item.board.getCard(unexplained.id)?.status, "failed", "the card stays Failed");
    assert.equal(item.board.listRuns(unexplained.id).length, 1, "and is not restarted");
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupEnabled, true);
    assert.equal(item.board.listRuns(waiting.id).length, 1, "the next card starts");
  } finally {
    await item.close();
  }
});

test("an authentication failure pauses pickup at once without a retry, since every card would fail", async () => {
  const item = fixture();
  try {
    providerFailurePi(
      item,
      '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
    );
    const rejected = item.card("Bad key"),
      waiting = item.card("Waiting");
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    item.pickup.tick();
    await waitFor(() => item.board.getCard(rejected.id)?.status === "failed");
    const card = item.board.getCard(rejected.id)!;
    assert.equal(card.autoRetries, 0);
    assert.equal(card.autoRetryAt, null);
    assert.equal(item.board.listRuns(rejected.id)[0].retryScheduled, 0);
    item.pickup.tick();
    assert.equal(
      item.board.getBoard(item.repoBoard.id)?.autoPickupEnabled,
      false,
    );
    assert.equal(item.board.listRuns(waiting.id).length, 0);
    assert.match(item.board.getBoard(item.repoBoard.id)?.autoPickupError ?? "", /authentication or billing/);
    // Turning pickup back on starts the next card; the old refusal does not pause it again.
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    item.pickup.tick();
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupEnabled, true);
    assert.equal(item.board.listRuns(waiting.id).length, 1);
  } finally {
    await item.close();
  }
});

test("an automatic run the operator stops after a temporary provider error is not retried, and pickup carries on", async () => {
  const item = fixture();
  try {
    const event = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "429 rate_limit_error" } });
    writeFileSync(join(item.dir, "fake-pi"), `#!/bin/sh\nprintf '%s\\n' '${event}'\nexec sleep 30\n`);
    const stopped = item.card("Stopped"), waiting = item.card("Waiting");
    item.board.setAutoPickup(item.repoBoard.id, true, 1);
    item.pickup.tick();
    await waitFor(() => item.board.listRuns(stopped.id)[0]?.output.includes("Provider request failed") === true);
    item.worker.stop(item.board.listRuns(stopped.id)[0].id);
    await waitFor(() => item.board.getCard(stopped.id)?.status === "failed");
    const card = item.board.getCard(stopped.id)!;
    assert.equal(card.autoRetries, 0);
    assert.equal(card.autoRetryAt, null);
    assert.equal(item.board.listRuns(stopped.id)[0].retryScheduled, 0);
    item.pickup.tick();
    assert.equal(item.board.getBoard(item.repoBoard.id)?.autoPickupEnabled, true);
    assert.equal(item.board.listRuns(waiting.id).length, 1);
  } finally { await item.close(); }
});
