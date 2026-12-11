import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AutoPickup } from "../server/auto-pickup.js";
import { Worker } from "../server/worker.js";
import { Integration } from "../server/integration.js";
import { GitHubSync } from "../server/github.js";
import { fixture, type Fixture, git, waitFor, waitForRun, conflictingPr, mainEdits, setCardColumns } from "./github-pr-fixture.js";

// Conflict repair on a card's pull request counts only repairs that fail toward its limit of 3, and stops after 10 in
// all. Each repair belongs to the run that claims it and is judged against the main tip that run was told to merge.

/**
 * A sync that repairs conflicts with a Pi running `script` and pushes each repair without Approve, as the server does.
 * `beforeStart` runs before each repair run starts; throwing there plays a board at its run limit.
 */
function repairingSync(f: Fixture, script: string, beforeStart: () => void = () => {}) {
  const pi = join(f.dir, "pi-repair");
  writeFileSync(pi, `#!/bin/sh\n${script}\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(pi, 0o755);
  const worker = new Worker(f.board, f.data, pi);
  const integration = new Integration(f.board, f.data);
  return new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { beforeStart(); return worker.start(card); },
    card => integration.openPullRequest(card, integration.review(card).fingerprint, f.github, undefined, "ci-fix"));
}
const providerBlock = JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "This request was blocked as it seems to violate Anthropic's Terms of Service restrictions on reverse engineering or duplicating model outputs." } });

/** A repair that merges main and keeps both sides of feature.txt, as one that resolves its conflict does. */
const mergeRepair = `git merge origin/main >/dev/null 2>&1\n{ git show origin/main:feature.txt; echo card; } > feature.txt\ngit add feature.txt\ngit -c user.name=t -c user.email=t@t commit -qm resolve`;
/** A repair that takes main's side of feature.txt in a plain commit, without merging main. */
const fitMainRepair = `git show origin/main:feature.txt > feature.txt\ngit add feature.txt\ngit -c user.name=t -c user.email=t@t commit -qm "fit main"`;

/** Syncs once so the conflict goes back to the agent, waits for that repair run, and syncs again to push it. */
async function repairRound(f: Fixture, sync: GitHubSync, cardId: string, attempt: number) {
  await sync.syncBoard(f.repoBoard.id);
  const run = f.board.listRuns(cardId)[0];
  assert.equal(run.attempt, attempt);
  await waitForRun(f.board, run.id);
  assert.equal(f.board.getRun(run.id)?.status, "review");
  assert.equal(f.board.getRun(run.id)?.ciFix, 2, "a conflict repair run");
  await sync.syncBoard(f.repoBoard.id);
  await sync.finishCiPushes();
  return git(f.origin, "rev-parse", `refs/heads/topiary/${cardId}`);
}

test("github-pr: a card whose worktree was removed is repaired from its kept branch, which the repair checks out again", async () => {
  const f = fixture();
  const sync = repairingSync(f, mergeRepair);
  try {
    const { card } = await conflictingPr(f, "feature.txt", "main 1\n");
    git(f.repo, "worktree", "remove", join(f.data, "worktrees", card.id));
    const fixed = await repairRound(f, sync, card.id, 2);
    git(f.repo, "fetch", "-q", "origin");
    assert.equal(git(f.repo, "merge-base", "--is-ancestor", "origin/main", fixed), "", "the repair merged main and was pushed");
  } finally { f.cleanup(); }
});

test("github-pr: a conflict repair that merged main is repaired again when main moves, without counting against the limit", async () => {
  const f = fixture();
  const sync = repairingSync(f, mergeRepair);
  try {
    const { card, pr } = await conflictingPr(f, "feature.txt", "main 1\n");
    // Four rounds: past the three repairs that used to stop it, because each one resolved its conflict.
    for (let round = 1; round <= 4; round++) {
      const fixed = await repairRound(f, sync, card.id, round + 1);
      git(f.repo, "fetch", "-q", "origin");
      assert.equal(git(f.repo, "merge-base", "--is-ancestor", "origin/main", fixed), "", `repair ${round} merged main`);
      mainEdits(f, "feature.txt", `main ${round + 1}\n`);
      f.setPrs([{ ...pr, headRefOid: fixed, mergeable: "CONFLICTING", statusCheckRollup: [] }]);
    }
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.listRuns(card.id)[0].attempt === 6 && f.board.listRuns(card.id)[0].status === "review");
    const after = f.board.getCard(card.id)!;
    assert.equal(after.conflictRepairs, 5, "a fifth repair started");
    assert.equal(after.conflictRepairFailures, 0, "none failed");
    assert.equal(f.comments().filter(c => /stopped repairing it automatically/.test(c.body)).length, 0);
    assert.match(f.status().at(-1) ?? "", /automatic conflict repair 5; it hands the pull request to a person after 3 repairs that don't resolve the conflict, or 10 in all/);
    // The board closes at cleanup, so the last repair run finishes first.
    await waitFor(() => f.board.listRuns(card.id)[0].status !== "running");
  } finally { f.cleanup(); }
});

test("github-pr: a conflict repair that rewrote the files to fit main without merging it is repaired again when main moves", async () => {
  const f = fixture();
  // The PR then merges cleanly with that main tip, though it doesn't contain it.
  const sync = repairingSync(f, fitMainRepair);
  try {
    const { card, pr } = await conflictingPr(f, "feature.txt", "main 1\n");
    const fixed = await repairRound(f, sync, card.id, 2);
    git(f.repo, "fetch", "-q", "origin");
    assert.throws(() => git(f.repo, "merge-base", "--is-ancestor", "origin/main", fixed), "the repair did not merge main");
    mainEdits(f, "feature.txt", "main 2\n");
    f.setPrs([{ ...pr, headRefOid: fixed, mergeable: "CONFLICTING", statusCheckRollup: [] }]);
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.listRuns(card.id)[0].attempt === 3 && f.board.listRuns(card.id)[0].status === "review");
    const after = f.board.getCard(card.id)!;
    assert.equal(after.conflictRepairs, 2, "a second repair started");
    assert.equal(after.conflictRepairFailures, 0, "the first repair resolved its conflict");
    await waitFor(() => f.board.listRuns(card.id)[0].status !== "running");
  } finally { f.cleanup(); }
});

test("github-pr: a conflict repair waiting for a run slot is not charged with the previous repair's outcome", async () => {
  const f = fixture();
  let full = false;
  const sync = repairingSync(f, mergeRepair, () => { if (full) throw new Error("The board is at its run limit"); });
  try {
    const { card, pr } = await conflictingPr(f, "feature.txt", "main 1\n");
    const fixed = await repairRound(f, sync, card.id, 2);
    mainEdits(f, "feature.txt", "main 2\n");
    f.setPrs([{ ...pr, headRefOid: fixed, mergeable: "CONFLICTING", statusCheckRollup: [] }]);
    full = true;
    for (let i = 0; i < 3; i++) await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.listRuns(card.id).length, 2, "no run started while the board is full");
    let after = f.board.getCard(card.id)!;
    assert.equal(after.conflictRepairs, 2, "the second repair is queued");
    assert.equal(after.conflictRepairFailures, 0, "the first repair resolved its conflict, and the queued one has no outcome yet");
    full = false;
    await repairRound(f, sync, card.id, 3);
    after = f.board.getCard(card.id)!;
    assert.equal(after.conflictRepairRunId, null, "publishing settled the queued repair");
    assert.equal(after.conflictRepairFailures, 0);
  } finally { f.cleanup(); }
});

test("github-pr: a conflict repair whose first fetch fails counts as failed and leaves the card Failed", async () => {
  const f = fixture();
  const sync = repairingSync(f, mergeRepair, () => git(f.repo, "remote", "set-url", "origin", join(f.dir, "missing.git")));
  try {
    const { card } = await conflictingPr(f, "feature.txt", "main version\n");
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.listRuns(card.id)[0].attempt === 2 && f.board.listRuns(card.id)[0].status !== "running");
    const [run] = f.board.listRuns(card.id);
    assert.equal(run.status, "failed");
    assert.match(run.error ?? "", /git fetch origin failed/);
    assert.equal(run.ciFix, 2, "the run took the repair before it fetched");
    git(f.repo, "remote", "set-url", "origin", f.origin);
    await sync.syncBoard(f.repoBoard.id);
    const after = f.board.getCard(card.id)!;
    assert.equal(after.status, "failed", "the card waits in Failed");
    assert.equal(after.conflictRepairFailures, 1);
    assert.equal(f.board.listRuns(card.id).length, 2, "no repair run on a Failed card");
  } finally { f.cleanup(); }
});

test("github-pr: a conflict repair is judged against the main tip its run repaired, not the one it was queued at", async () => {
  const f = fixture();
  // Main moves after the sync queued the repair at main 1 and before the run fetches.
  let moved = false;
  const sync = repairingSync(f, fitMainRepair, () => { if (!moved) { mainEdits(f, "feature.txt", "main 2\n"); moved = true; } });
  try {
    const { card, pr } = await conflictingPr(f, "feature.txt", "main 1\n");
    const fixed = await repairRound(f, sync, card.id, 2);
    assert.equal(git(f.origin, "show", `${fixed}:feature.txt`), "main 2");
    f.setPrs([{ ...pr, headRefOid: fixed, mergeable: "MERGEABLE", statusCheckRollup: [] }]);
    await sync.syncBoard(f.repoBoard.id);
    const after = f.board.getCard(card.id)!;
    assert.equal(after.conflictRepairFailures, 0, "it resolved the conflict with main 2, though it still conflicts with main 1");
    assert.equal(after.conflictRepairRunId, null, "judged");
  } finally { f.cleanup(); }
});

test("github-pr: a conflict repair the provider blocks goes to its retry without counting as failed", async () => {
  const f = fixture();
  const once = join(f.dir, "once");
  // The first repair call is blocked; the retry without narration merges main.
  const sync = repairingSync(f, `if [ ! -f '${once}' ]; then touch '${once}'; printf '%s\\n' '${providerBlock.replace(/'/g, "'\\''")}'; exit 0; fi\n${mergeRepair}`);
  try {
    const { card, pr } = await conflictingPr(f, "feature.txt", "main 1\n");
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.listRuns(card.id)[0].attempt === 3 && f.board.listRuns(card.id)[0].status === "review");
    const [retry, blockedRun] = f.board.listRuns(card.id);
    assert.equal(blockedRun.status, "failed");
    assert.equal(retry.ciFix, 2, "the retry is the repair");
    assert.equal(f.board.getCard(card.id)!.conflictRepairRunId, retry.id, "the retry holds the repair");
    assert.equal(f.board.getCard(card.id)!.conflictRepairFailures, 0, "the blocked run is not the repair's outcome");
    await sync.syncBoard(f.repoBoard.id);
    await sync.finishCiPushes();
    const fixed = git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`);
    f.setPrs([{ ...pr, headRefOid: fixed, mergeable: "MERGEABLE", statusCheckRollup: [] }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)!.conflictRepairFailures, 0);
    assert.equal(f.board.getCard(card.id)!.conflictRepairRunId, null, "judged");
  } finally { f.cleanup(); }
});

test("github-pr: a conflict repair run that fails counts once and leaves the card Failed for a person", async () => {
  const f = fixture();
  const sync = repairingSync(f, `echo "model unavailable" >&2\nexit 1`);
  try {
    const { card } = await conflictingPr(f, "feature.txt", "main version\n");
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.listRuns(card.id)[0].attempt === 2 && f.board.listRuns(card.id)[0].status !== "running");
    assert.equal(f.board.listRuns(card.id)[0].ciFix, 2, "a conflict repair run");
    assert.equal(f.board.listRuns(card.id)[0].status, "failed");
    await sync.syncBoard(f.repoBoard.id);
    await sync.syncBoard(f.repoBoard.id);
    const after = f.board.getCard(card.id)!;
    assert.equal(after.status, "failed", "the card waits in Failed");
    assert.equal(after.conflictRepairFailures, 1, "counted once");
    assert.equal(f.board.listRuns(card.id).length, 2, "no repair run on a Failed card");
  } finally { f.cleanup(); }
});

test("github-pr: three conflict repairs in a row that leave the conflict hand the pull request to a person", async () => {
  const f = fixture();
  // Commits something, but never merges main, so the pull request still conflicts with the same main tip.
  const sync = repairingSync(f, `echo attempt >> notes.txt\ngit add notes.txt\ngit -c user.name=t -c user.email=t@t commit -qm "not a merge"`);
  try {
    const { card, pr } = await conflictingPr(f, "feature.txt", "main version\n");
    for (let round = 1; round <= 3; round++) {
      const pushed = await repairRound(f, sync, card.id, round + 1);
      f.setPrs([{ ...pr, headRefOid: pushed, mergeable: "CONFLICTING", statusCheckRollup: [] }]);
    }
    await sync.syncBoard(f.repoBoard.id);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.listRuns(card.id).length, 4, "no fourth repair run");
    const after = f.board.getCard(card.id)!;
    assert.equal(after.conflictRepairFailures, 3);
    assert.equal(f.comments().filter(c => /stopped repairing it automatically because 3 automatic repairs did not resolve its conflicts\. A person needs to resolve it/.test(c.body)).length, 1, "said once");
    assert.match(after.prError ?? "", /3 automatic repairs did not resolve its conflicts, so a person needs to resolve it/);
  } finally { f.cleanup(); }
});

test("github-pr: a pull request whose conflict repairs stopped at three under the old count is repaired again", async () => {
  const f = fixture();
  const started: string[] = [];
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { started.push(card.id); }, async () => undefined);
  try {
    const { card, pushed } = await conflictingPr(f, "feature.txt", "main version\n");
    setCardColumns(f, card.id, { conflictRepairs: 3, conflictRepairKey: `${pushed}!`, prError: "3 automatic repairs have already been tried, so a person needs to resolve it." });
    await sync.syncBoard(f.repoBoard.id);
    assert.deepEqual(started, [card.id], "a repair run, since none of its repairs failed");
    const after = f.board.getCard(card.id)!;
    assert.equal(after.conflictRepairs, 4);
    assert.equal(after.prError, null);
  } finally { f.cleanup(); }
});

test("dismissing the tenth queued repair starts no run, even when another conflict follows", async () => {
  const f = fixture();
  let starts = 0;
  const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, () => { starts++; throw new Error("board full"); });
  try {
    const { card, pr } = await conflictingPr(f, "feature.txt", "main\n");
    setCardColumns(f, card.id, { conflictRepairs: 9 });
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(starts, 1);
    f.board.clearMergeFailure(card.id);
    for (let i = 0; i < 2; i++) await sync.syncBoard(f.repoBoard.id);
    const tree = join(f.data, "worktrees", card.id);
    git(tree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "follow-up");
    git(tree, "push", "origin", "HEAD");
    f.setPrs([{ ...pr, headRefOid: git(tree, "rev-parse", "HEAD"), mergeable: "CONFLICTING" }]);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(starts, 1, "neither the dismissed conflict nor the new one started work");
    assert.equal(f.board.getCard(card.id)!.conflictRepairs, 10);
    assert.match(f.board.getCard(card.id)!.prError ?? "", /10 times/);
  } finally { f.cleanup(); }
});

test("a later conflicting push cannot change the published repair's outcome", async () => {
  const f = fixture();
  const sync = repairingSync(f, fitMainRepair);
  try {
    const { card, pr } = await conflictingPr(f, "feature.txt", "main\n");
    await repairRound(f, sync, card.id, 2);
    const tree = join(f.data, "worktrees", card.id);
    writeFileSync(join(tree, "feature.txt"), "human follow-up\n");
    git(tree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "follow-up");
    git(tree, "push", "origin", "HEAD");
    f.setPrs([{ ...pr, headRefOid: git(tree, "rev-parse", "HEAD"), mergeable: "CONFLICTING" }]);
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.listRuns(card.id)[0].status === "review");
    assert.equal(f.board.getCard(card.id)!.conflictRepairs, 2);
    assert.equal(f.board.getCard(card.id)!.conflictRepairFailures, 0);
  } finally { f.cleanup(); }
});

test("a clean no-edit repair can repair a later conflict on the same head", async () => {
  const f = fixture();
  try {
    const { card, pushed } = await conflictingPr(f, "feature.txt", "main 1\n");
    let starts = 0;
    const sync = repairingSync(f, ":", () => {
      if (++starts === 1) mainEdits(f, "feature.txt", git(f.origin, "show", `${pushed}:feature.txt`) + "\n");
    });
    assert.equal(await repairRound(f, sync, card.id, 2), pushed);
    assert.equal(f.comments().some(c => /person needs to resolve/.test(c.body)), false);
    mainEdits(f, "feature.txt", "main conflicts again\n");
    assert.equal(await repairRound(f, sync, card.id, 3), pushed);
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(starts, 2, "an unresolved no-edit repair isn't repeated");
    assert.equal(f.board.getCard(card.id)!.conflictRepairFailures, 1);
  } finally { f.cleanup(); }
});

test("a restart retry keeps the repair and charges only its terminal outcome", async () => {
  const f = fixture();
  try {
    const { card } = await conflictingPr(f, "feature.txt", "main\n");
    setCardColumns(f, card.id, { conflictRepairFailures: 2 });
    // Persist the state a server left after claiming a repair, before its Pi process started.
    const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, c => {
      f.board.claim(c.id);
    });
    await sync.syncBoard(f.repoBoard.id);
    f.board.recoverInterruptedRuns();
    writeFileSync(f.fakePi, "#!/bin/sh\nexit 1\n");
    new AutoPickup(f.board, new Worker(f.board, f.data, f.fakePi)).tick();
    await waitFor(() => f.board.listRuns(card.id)[0].attempt === 3 && f.board.listRuns(card.id)[0].status === "failed");
    await sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.listRuns(card.id)[0].ciFix, 2);
    const after = f.board.getCard(card.id)!;
    assert.equal(after.conflictRepairs, 1);
    assert.equal(after.conflictRepairFailures, 3);
    assert.equal(after.conflictRepairRunId, null);
  } finally { f.cleanup(); }
});

test("a provider-blocked repair that cannot retry during drain counts once", async () => {
  const f = fixture();
  try {
    const { card } = await conflictingPr(f, "feature.txt", "main\n");
    writeFileSync(f.fakePi, `#!/bin/sh\nprintf '%s\\n' '${providerBlock.replace(/'/g, "'\\''")}'\n`);
    const worker = new Worker(f.board, f.data, f.fakePi);
    const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, c => { worker.start(c); worker.stopStarts(); });
    await sync.syncBoard(f.repoBoard.id);
    await waitFor(() => f.board.listRuns(card.id)[0].status === "failed");
    await sync.syncBoard(f.repoBoard.id);
    const after = f.board.getCard(card.id)!;
    assert.equal(f.board.listRuns(card.id).length, 2);
    assert.equal(after.conflictRepairs, 1);
    assert.equal(after.conflictRepairFailures, 1);
    assert.equal(after.conflictRepairRunId, null);
    assert.equal(f.board.getCiFeedback(card.id), undefined);
  } finally { f.cleanup(); }
});
