import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, type Card } from "../server/board.js";
import { loopGuards } from "../server/repo-limits.js";
import { Worker } from "../server/worker.js";
import { AutoPullRequest } from "../server/auto-pull-request.js";
import { runningWork } from "../server/running.js";

function git(repo: string, ...args: string[]) { return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim(); }
function fixture(mode: "github-pr" | "local" = "github-pr") {
  const dir = mkdtempSync(join(tmpdir(), "topiary-auto-pr-")), repo = join(dir, "repo"), data = join(dir, "data");
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n"); git(repo, "add", "README.md");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(repo);
  board.setAutoReview(repoBoard.id, false);
  if (mode === "github-pr") { board.setRemoteUrl(repoBoard.id, "https://github.com/example/repo"); board.setIntegration(repoBoard.id, "github-pr"); }
  const opened: string[] = [];
  const open = async (card: Card) => {
    opened.push(card.id);
    board.recordPullRequest(card.id, { number: 7, url: "https://github.com/example/repo/pull/7", state: "OPEN" });
    board.recordPullRequestPush(card.id, board.listRuns(card.id)[0].id, null);
    return board.getCard(card.id)!;
  };
  function reviewedCard() {
    const card = board.createCard({ repo, title: "Add a line", body: "b" });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    board.attach(run.id, process.pid, join(data, "worktrees", card.id));
    board.finish(run.id, "review");
    return board.getCard(card.id)!;
  }
  const draft = async () => ({ title: "t", body: "b" });
  const auto = new AutoPullRequest(board, () => "f".repeat(64), draft, open);
  return { board, repoBoard, auto, draft, opened, reviewedCard, open, close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const later = () => new Promise(resolve => setTimeout(resolve, 5));

test("automatic pull requests are off by default and open only runs that finish after they are turned on", async () => {
  const item = fixture();
  try {
    assert.equal(item.repoBoard.autoPullRequestEnabled, false);
    const waiting = item.reviewedCard();
    await item.auto.tick();
    assert.deepEqual(item.opened, [], "off: nothing is opened");
    await later();
    item.board.setAutoPullRequest(item.repoBoard.id, true);
    await item.auto.tick();
    assert.deepEqual(item.opened, [], "the backlog from before the opt-in stays for Approve");
    await later();
    const fresh = item.reviewedCard();
    await item.auto.tick();
    assert.deepEqual(item.opened, [fresh.id]);
    assert.notEqual(waiting.id, fresh.id);
    await item.auto.tick();
    assert.deepEqual(item.opened, [fresh.id], "the same run is not pushed twice");
  } finally { item.close(); }
});

test("a run that changed no files drafts and pushes nothing unless its card's pull request is open", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const item = fixture();
  try {
    item.board.setAutoPullRequest(item.repoBoard.id, true);
    t.mock.timers.tick(1000);
    const drafted: string[] = [];
    // Pushing work without commits fails, as Integration.openPullRequest does.
    const auto = new AutoPullRequest(item.board, () => "f".repeat(64), async card => { drafted.push(card.id); return item.draft(); }, async card => {
      if (!card.prNumber && item.board.listRuns(card.id)[0].changedFiles === 0) { item.opened.push(card.id); throw new Error("This card has no commits that are not already on origin/main"); }
      return item.open(card);
    });
    const report = item.reviewedCard(), code = item.reviewedCard();
    item.board.recordChangedFiles(item.board.listRuns(report.id)[0].id, 0);
    item.board.recordChangedFiles(item.board.listRuns(code.id)[0].id, 1);
    await auto.tick();
    assert.deepEqual({ drafted, pushed: item.opened }, { drafted: [code.id], pushed: [code.id] }, "only the run with changes opens a pull request");
    const waiting = item.board.getCard(report.id)!;
    assert.equal(waiting.prError, null);
    assert.equal(waiting.reviewAction, "accept_findings");
    assert.equal(item.board.getCard(code.id)!.prState, "OPEN");

    t.mock.timers.tick(1000);
    const rerun = item.board.claim(code.id);
    item.board.attach(rerun.id, process.pid, "/tmp/none");
    item.board.finish(rerun.id, "review");
    item.board.recordChangedFiles(rerun.id, 0);
    await auto.tick();
    assert.deepEqual(item.opened, [code.id, code.id], "an open pull request still takes the later attempt");
    assert.deepEqual(drafted, [code.id], "and keeps its title and body");
    assert.equal(item.board.getCard(code.id)!.prPushedRunId, rerun.id);
  } finally { item.close(); }
});

test("running a card again after its pull request closed waits for Approve, whoever opened the closed one", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const item = fixture();
  try {
    // The external card's run finished before the opt-in, so only its rerun could be opened automatically.
    const external = item.reviewedCard();
    item.board.setAutoPullRequest(item.repoBoard.id, true);
    item.board.recordPullRequest(external.id, { number: 9, url: "https://github.com/example/repo/pull/9", state: "OPEN" });
    t.mock.timers.tick(1000);
    const card = item.reviewedCard();
    await item.auto.tick();
    assert.deepEqual(item.opened, [card.id], "the first PR opens automatically");
    for (const [id, number] of [[card.id, 7], [external.id, 9]] as const) {
      item.board.recordPullRequest(id, { number, url: `https://github.com/example/repo/pull/${number}`, state: "CLOSED" });
    }
    t.mock.timers.tick(1000);
    for (const id of [card.id, external.id]) {
      const run = item.board.claim(id);
      item.board.attach(run.id, process.pid, "/tmp/none");
      item.board.finish(run.id, "review");
    }
    assert.equal(item.board.getCard(card.id)!.prClosedNumber, 7);
    assert.equal(item.board.getCard(external.id)!.prPushedRunId, null, "Topiary never pushed the external PR");
    await item.auto.tick();
    assert.deepEqual(item.opened, [card.id], "neither replacement opens before Approve");
    for (const id of [card.id, external.id]) assert.equal(item.board.getCard(id)!.status, "review");
  } finally { item.close(); }
});

test("a failed automatic push is recorded for a person and not retried for the same run", async () => {
  const item = fixture();
  try {
    item.board.setAutoPullRequest(item.repoBoard.id, true);
    await later();
    const card = item.reviewedCard();
    const failing = new AutoPullRequest(item.board, () => "f".repeat(64), item.draft, async () => { throw new Error("GitHub CLI unavailable"); });
    await failing.tick();
    assert.match(item.board.getCard(card.id)!.prError!, /could not open the pull request automatically: GitHub CLI unavailable/);
    assert.ok(item.board.listCardEvents(card.id).some(event => /GitHub CLI unavailable/.test(event.reason)));
    await item.auto.tick();
    assert.deepEqual(item.opened, []);
  } finally { item.close(); }
});

test("an automatic pull request shows once in its phase: queued for a draft slot, drafting, then opening; a failed open asks for you", async () => {
  const { runningView } = await import("../shared/card-state.ts");
  const item = fixture();
  try {
    item.board.setAutoPullRequest(item.repoBoard.id, true);
    await later();
    const card = item.reviewedCard();
    // Stand-ins for the server's drafter and push, keeping `drafts` and `pushing` as Readiness and pushDrafted do.
    const drafts: { cardId: string; since: number | null; step: string }[] = [], pushing = new Map<string, number>();
    const gate = () => { let open!: () => void; const shut = new Promise<void>(resolve => { open = resolve; }); return { open: () => open(), shut }; };
    const slot = gate(), drafted = gate(), pushed = gate();
    const step = { waiting: gate(), drafting: gate(), pushing: gate() };
    const auto = new AutoPullRequest(item.board, () => "f".repeat(64), async current => {
      const state = { cardId: current.id, since: null as number | null, step: "" };
      drafts.push(state);
      step.waiting.open();
      await slot.shut;
      Object.assign(state, { since: Date.parse("2026-01-01T10:00:00Z"), step: "Model is thinking" });
      step.drafting.open();
      await drafted.shut;
      drafts.splice(drafts.indexOf(state), 1);
      return { title: "t", body: "b" };
    }, async current => {
      pushing.set(current.id, Date.parse("2026-01-01T10:05:00Z"));
      try { step.pushing.open(); await pushed.shut; throw new Error("GitHub CLI unavailable"); } finally { pushing.delete(current.id); }
    });
    const work = () => runningWork(item.board, { runs: [], reviews: [], drafts, opening: auto.inProgress, pushing });
    const rows = () => work().map(entry => [entry.kind, entry.queued, entry.startedAt, entry.tool]);
    const view = () => runningView(work(), item.board.listCards(), item.board.listBoards());
    const counts = () => { const { waiting, active, queued } = view(); return { waiting: waiting.length, active: active.length, drafts: queued.drafts, prs: queued.prs }; };

    assert.deepEqual(rows(), [["pr", true, null, ""]], "waiting for the scheduler");
    assert.deepEqual(counts(), { waiting: 0, active: 0, drafts: 0, prs: 1 });
    const ticking = auto.tick();
    await step.waiting.shut;
    assert.deepEqual(rows(), [["pr", true, null, ""]], "claimed but waiting for a draft slot: still one queued row");
    assert.deepEqual(counts(), { waiting: 0, active: 0, drafts: 0, prs: 1 });
    slot.open();
    await step.drafting.shut;
    assert.deepEqual(rows(), [["draft", false, "2026-01-01T10:00:00.000Z", "Model is thinking"]], "a PR draft, timed from its slot");
    assert.deepEqual(counts(), { waiting: 0, active: 1, drafts: 0, prs: 0 }, "and still not waiting for you");
    drafted.open();
    await step.pushing.shut;
    assert.deepEqual(rows(), [["pr", false, "2026-01-01T10:05:00.000Z", "pushing"]], "opening the PR once the push starts");
    assert.deepEqual(counts(), { waiting: 0, active: 1, drafts: 0, prs: 0 });
    pushed.open();
    await ticking;
    assert.deepEqual(work(), [], "a failed open is not retried for this run");
    assert.deepEqual(view().waiting.map((entry: { id: string }) => entry.id), [card.id], "so the card asks for you again");
  } finally { item.close(); }
});

test("a card that keeps coming back from a refused push is only tried a few times", async () => {
  const item = fixture();
  try {
    item.board.setAutoPullRequest(item.repoBoard.id, true);
    await later();
    const card = item.reviewedCard();
    let pushes = 0;
    // A pre-push hook refusal returns the card without a pull request and starts a fix run that reaches Review again.
    const refused = new AutoPullRequest(item.board, () => "f".repeat(64), item.draft, async current => {
      pushes++;
      item.board.setStatus(current.id, "ready");
      const run = item.board.claim(current.id);
      item.board.attach(run.id, process.pid, "/tmp/none");
      item.board.finish(run.id, "review");
      return item.board.getCard(current.id)!;
    });
    for (let round = 0; round < loopGuards.autoPullRequestPushes + 2; round++) await refused.tick();
    assert.equal(pushes, loopGuards.autoPullRequestPushes);
    assert.equal(item.board.getCard(card.id)!.status, "review", "then the card waits for Approve");
  } finally { item.close(); }
});

test("with auto-review on, automatic opening waits until the agent reviewer hands the card to a person", async () => {
  const item = fixture();
  try {
    item.board.setAutoPullRequest(item.repoBoard.id, true);
    item.board.setAutoReview(item.repoBoard.id, true);
    await later();
    const card = item.reviewedCard(), run = item.board.listRuns(card.id)[0];
    assert.equal(item.board.listAutoPullRequestCandidates().length, 0, "the reviewer has not looked yet");
    item.board.beginAutoReview(card.id, run.id);
    assert.equal(item.board.listAutoPullRequestCandidates().length, 0, "still reviewing");
    item.board.finishAutoReview(run.id, "needs_human", "Agent requested human review: risky", "f".repeat(64), undefined, "The agent reviewer left this for a person:\n\nrisky");
    assert.deepEqual(item.board.listAutoPullRequestCandidates().map(entry => entry.card.id), [card.id]);
    let handoff: string | undefined;
    const auto = new AutoPullRequest(item.board, () => "f".repeat(64), item.draft, async (current, _fingerprint, _draft, findings) => { handoff = findings; return item.open(current); });
    await auto.tick();
    assert.match(handoff ?? "", /risky/);
    assert.deepEqual(item.opened, [card.id]);
  } finally { item.close(); }
});

test("with auto-review on, a card the reviewer sent back or approved is not opened by automatic pull requests", async () => {
  const item = fixture();
  try {
    item.board.setAutoPullRequest(item.repoBoard.id, true);
    item.board.setAutoReview(item.repoBoard.id, true);
    await later();
    const sent = item.reviewedCard(), sentRun = item.board.listRuns(sent.id)[0];
    item.board.beginAutoReview(sent.id, sentRun.id);
    item.board.finishAutoReview(sentRun.id, "needs_human", "Sent back", "f".repeat(64), [{ severity: "blocker", category: "bug", title: "Broken", why: "It breaks.", fix: "fix", path: "a" }]);
    const approved = item.reviewedCard(), approvedRun = item.board.listRuns(approved.id)[0];
    item.board.beginAutoReview(approved.id, approvedRun.id);
    item.board.finishAutoReview(approvedRun.id, "pull_request", "ok", "f".repeat(64));
    assert.equal(item.board.listAutoPullRequestCandidates().length, 0);
  } finally { item.close(); }
  const local = fixture("local");
  try {
    local.board.setAutoPullRequest(local.repoBoard.id, true);
    await later();
    local.reviewedCard();
    assert.equal(local.board.listAutoPullRequestCandidates().length, 0, "a local board never opens pull requests");
  } finally { local.close(); }
});

test("nothing is pushed when, while the draft is written, auto-review is turned off or an external pull request is linked", async () => {
  for (const change of ["override", "opt-out"] as const) {
    const item = fixture();
    try {
      item.board.setAutoPullRequest(item.repoBoard.id, true);
      await later();
      const card = item.reviewedCard();
      let pushed = 0;
      const auto = new AutoPullRequest(item.board, () => "f".repeat(64), async () => {
        if (change === "override") item.board.setPullRequestOverride(card.id, "https://github.com/example/repo/pull/99");
        else item.board.setAutoPullRequest(item.repoBoard.id, false);
        return { title: "t", body: "b" };
      }, async current => { pushed++; return current; });
      await auto.tick();
      assert.equal(pushed, 0, change);
      assert.match(item.board.getCard(card.id)!.prError ?? "", /could not open the pull request automatically/, change);
    } finally { item.close(); }
  }
});

test("shutdown waits for a pending push, and a hook refusal after stopStarts cannot start a fix run", async () => {
  const item = fixture();
  try {
    item.board.setAutoPullRequest(item.repoBoard.id, true);
    await later();
    const card = item.reviewedCard();
    const worker = new Worker(item.board, join(tmpdir(), "topiary-unused-data"), "pi", "");
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), inPush = new Promise<void>(resolve => { reached = resolve; });
    let startedFixRun: boolean | undefined;
    const auto = new AutoPullRequest(item.board, () => "f".repeat(64), item.draft, async current => {
      reached(); await gate;
      // What a pre-push hook refusal does in sendBackRefusedPush.
      item.board.recordPushFailure(current.id, "abc", "hook output");
      startedFixRun = worker.startHookFix(current);
      return current;
    });
    const ticking = auto.tick();
    await inPush;
    worker.stopStarts();
    let drained = false;
    const draining = auto.drain().then(() => { drained = true; });
    await later();
    assert.equal(drained, false, "drain waits for the push in progress");
    release(); await ticking; await draining;
    assert.equal(startedFixRun, false, "no run starts once shutdown began");
    assert.equal(item.board.getCiFeedback(card.id)?.source, "push", "the refusal stays for the next start");
    assert.equal(item.board.listRuns(card.id).length, 1);
  } finally { item.close(); }
});
