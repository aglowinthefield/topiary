import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, type Card } from "../server/board.js";
import { Integration, IntegrationConflictError } from "../server/integration.js";

function git(repo: string, ...args: string[]) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}
function fixture(title = "Review work") {
  const dir = mkdtempSync(join(tmpdir(), "topiary-integrate-"));
  const repo = join(dir, "repo"), data = join(dir, "data");
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n");
  git(repo, "add", "README.md");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  const board = new Board(join(dir, "board.sqlite"));
  const card = board.createCard({ title, body: "", repo });
  board.setStatus(card.id, "ready");
  const run = board.claim(card.id), worktree = join(data, "worktrees", card.id);
  git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD");
  board.attach(run.id, process.pid, worktree);
  board.finish(run.id, "review");
  const integration = new Integration(board, data);
  return { dir, repo, data, board, card: board.getCard(card.id)!, worktree, integration,
    approve: (reviewedCard: Card) => integration.approve(reviewedCard, integration.review(reviewedCard).fingerprint),
    close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("the fingerprint check matches the full review and changes when the worktree does", () => {
  const item = fixture();
  try {
    const first = item.integration.review(item.card).fingerprint;
    assert.equal(item.integration.reviewFingerprint(item.card), first);
    writeFileSync(join(item.worktree, "README.md"), "edited after review\n");
    const second = item.integration.reviewFingerprint(item.card);
    assert.notEqual(second, first);
    assert.equal(item.integration.review(item.card).fingerprint, second);
  } finally { item.close(); }
});

test("approval commits reviewed work, reconciles with newer main, and only then marks Done", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "original\nreviewed\n");
    writeFileSync(join(item.worktree, "new.txt"), "new file\n");
    writeFileSync(join(item.repo, "main.txt"), "new main change\n");
    git(item.repo, "add", "main.txt");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "other work");
    const mainBefore = git(item.repo, "rev-parse", "HEAD");
    assert.throws(() => item.board.setStatus(item.card.id, "done"), /Done needs Approve/);
    const done = await item.approve(item.card);
    assert.equal(done.status, "done");
    assert.equal(item.board.wasIntegrated(item.card.id), true);
    assert.notEqual(git(item.repo, "rev-parse", "HEAD"), mainBefore);
    assert.equal(readFileSync(join(item.repo, "main.txt"), "utf8"), "new main change\n");
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "original\nreviewed\n");
    assert.equal(readFileSync(join(item.repo, "new.txt"), "utf8"), "new file\n");
    assert.equal(git(item.repo, "status", "--porcelain"), "");
    assert.equal(git(item.worktree, "status", "--porcelain"), "");
    assert.deepEqual(item.board.listMergeFailures(item.repo), []);
    assert.equal(item.board.setStatus(item.card.id, "ready").status, "ready");
    assert.equal(git(item.repo, "log", "-1", "--format=%s"), "Merge card: Review work");
    assert.equal(git(item.repo, "log", "-1", "--format=%b"), `Card: ${item.card.id}\nBranch: topiary/${item.card.id}`);
  } finally { item.close(); }
});

test("approving a card leaves its undecided follow-ups in Triage, unchanged", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "original\nreviewed\n");
    const runId = item.board.listRuns(item.card.id)[0].id;
    const followUp = item.board.createCard({ title: "Add an index", body: "Add an index", repo: item.repo, idempotencyKey: `follow-up:${runId}:0` });
    assert.equal((await item.approve(item.card)).status, "done");
    assert.deepEqual(item.board.getCard(followUp.id), followUp);
  } finally { item.close(); }
});

test("a reviewed run that changed no files closes on Accept findings without touching Git", async () => {
  const item = fixture("Research");
  try {
    const mainBefore = git(item.repo, "rev-parse", "main"), branchBefore = git(item.worktree, "rev-parse", "HEAD");
    const review = item.integration.review(item.card);
    assert.deepEqual(review.files, []);
    await assert.rejects(item.approve(item.card), /no unmerged commits/);
    assert.throws(() => item.integration.acceptFindings(item.card, "0".repeat(64)), /changed since review/);
    const done = item.integration.acceptFindings(item.card, review.fingerprint);
    assert.equal(done.status, "done");
    assert.equal(item.board.wasIntegrated(item.card.id), false);
    assert.equal(git(item.repo, "rev-parse", "main"), mainBefore);
    assert.equal(git(item.worktree, "rev-parse", "HEAD"), branchBefore);
    // Reopening returns the accepted run to Review rather than starting over.
    assert.equal(item.board.setStatus(item.card.id, "ready").status, "review");
  } finally { item.close(); }
});

test("Accept findings on a run that changed files closes the card without merging and keeps its work", () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "changed\n");
    const mainBefore = git(item.repo, "rev-parse", "main"), branchBefore = git(item.worktree, "rev-parse", "HEAD");
    const review = item.integration.review(item.card);
    writeFileSync(join(item.worktree, "README.md"), "changed again\n");
    assert.throws(() => item.integration.acceptFindings(item.card, review.fingerprint), /changed since review/);
    assert.equal(item.board.getCard(item.card.id)!.status, "review");
    const done = item.integration.acceptFindings(item.card, item.integration.review(item.card).fingerprint);
    assert.equal(done.status, "done");
    assert.equal(item.board.wasIntegrated(item.card.id), false);
    assert.match(item.board.listCardEvents(item.card.id).at(-1)?.reason ?? "", /^Findings accepted without merging; the run's changed file stays unmerged on the card's branch and worktree$/);
    assert.equal(git(item.repo, "rev-parse", "main"), mainBefore);
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "original\n");
    assert.equal(git(item.worktree, "rev-parse", "HEAD"), branchBefore);
    assert.equal(readFileSync(join(item.worktree, "README.md"), "utf8"), "changed again\n");
  } finally { item.close(); }
});

test("merge commit subject truncates long titles and keeps shell text literal", async () => {
  const title = "Fix `rm -rf $HOME` && \"quotes\"; $(whoami)\n" + "x".repeat(100);
  const item = fixture(title);
  try {
    writeFileSync(join(item.worktree, "README.md"), "original\nreviewed\n");
    assert.equal((await item.approve(item.card)).status, "done");
    const subject = git(item.repo, "log", "-1", "--format=%s");
    assert.equal([...subject].length, 72);
    assert.ok(subject.startsWith("Merge card: Fix `rm -rf $HOME` && \"quotes\"; $(whoami) xxx"));
    assert.ok(subject.endsWith("x…"));
  } finally { item.close(); }
});

test("draft feedback blocks integration before any commit", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "reviewed\n");
    const run = item.board.listRuns(item.card.id)[0];
    const draft = item.board.addReviewComment(item.card.id, run.id, item.integration.review(item.card).fingerprint, "README.md", 3, "add", "reviewed", "Clarify this");
    const before = git(item.worktree, "rev-parse", "HEAD");
    await assert.rejects(item.approve(item.card), /Submit or remove draft review comments/);
    assert.equal(git(item.worktree, "rev-parse", "HEAD"), before);
    item.board.deleteReviewComment(item.card.id, draft.id);
    assert.equal((await item.approve(item.card)).status, "done");
  } finally { item.close(); }
});

test("a conflict preserves the reviewed branch and keeps the card in Review", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "card change\n");
    writeFileSync(join(item.repo, "README.md"), "main change\n");
    git(item.repo, "add", "README.md");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "other work");
    const mainBefore = git(item.repo, "rev-parse", "HEAD");
    await assert.rejects(item.approve(item.card), error => {
      assert.ok(error instanceof IntegrationConflictError);
      assert.deepEqual(error.files, ["README.md"]);
      assert.equal(error.cardId, item.card.id);
      assert.match(error.details, /CONFLICT/);
      return true;
    });
    assert.equal(item.board.getCard(item.card.id)?.status, "review");
    assert.equal(git(item.repo, "rev-parse", "HEAD"), mainBefore);
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "main change\n");
    assert.equal(readFileSync(join(item.worktree, "README.md"), "utf8"), "card change\n");
    assert.equal(item.board.getApproval(item.card.id), undefined);
    assert.deepEqual(item.board.listMergeFailures(item.repo).map(failure => failure.files), [["README.md"]]);
    const reopened = new Board(join(item.dir, "board.sqlite"));
    assert.deepEqual(reopened.listMergeFailures(item.repo).map(failure => failure.files), [["README.md"]]);
    assert.deepEqual(reopened.listMergeFailures(item.worktree), []);
    reopened.close();
    await assert.rejects(item.approve(item.card), IntegrationConflictError);
    item.board.clearMergeFailure(item.card.id);
    assert.deepEqual(item.board.listMergeFailures(item.repo), []);
    assert.equal(git(item.repo, "status", "--porcelain"), "");
  } finally { item.close(); }
});

test("reviewed conflict resolution on the card branch can be approved without changing main first", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "card change\n");
    writeFileSync(join(item.repo, "README.md"), "main change\n");
    git(item.repo, "add", "README.md");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "main change");
    const main = git(item.repo, "rev-parse", "main");
    await assert.rejects(item.approve(item.card), IntegrationConflictError);
    assert.throws(() => git(item.worktree, "merge", "main"));
    writeFileSync(join(item.worktree, "README.md"), "main change\ncard change\n");
    git(item.worktree, "add", "README.md");
    git(item.worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "resolve conflict on card branch");
    assert.equal(git(item.repo, "rev-parse", "main"), main);
    assert.equal((await item.approve(item.board.getCard(item.card.id)!)).status, "done");
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "main change\ncard change\n");
  } finally { item.close(); }
});

test("failed repair keeps merge diagnostics until a reviewed attempt completes", () => {
  const item = fixture();
  try {
    item.board.recordMergeFailure(item.card.id, ["README.md"], "old conflict");
    assert.equal(item.board.listMergeFailures(item.repo).length, 1);
    const failed = item.board.claim(item.card.id);
    assert.deepEqual(item.board.listMergeFailures(item.repo), []);
    item.board.finish(failed.id, "failed", "Pi failed");
    assert.equal(item.board.listMergeFailures(item.repo).length, 1);
    const repaired = item.board.claim(item.card.id);
    item.board.finish(repaired.id, "review");
    assert.deepEqual(item.board.listMergeFailures(item.repo), []);
  } finally { item.close(); }
});

test("ignored files in main cannot be overwritten by an approved card", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "local.txt"), "reviewed file\n");
    git(item.worktree, "add", "local.txt");
    writeFileSync(join(item.repo, ".gitignore"), "local.txt\n");
    git(item.repo, "add", ".gitignore");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "ignore local file");
    writeFileSync(join(item.repo, "local.txt"), "important ignored data\n");
    await assert.rejects(item.approve(item.card), /merge failed/);
    assert.equal(readFileSync(join(item.repo, "local.txt"), "utf8"), "important ignored data\n");
    assert.equal(item.board.getCard(item.card.id)?.status, "review");
  } finally { item.close(); }
});

test("an approved card that turns a tracked file into a directory merges into the root", async () => {
  const item = fixture();
  try {
    rmSync(join(item.worktree, "README.md"));
    mkdirSync(join(item.worktree, "README.md"));
    writeFileSync(join(item.worktree, "README.md", "inner.txt"), "inner\n");
    assert.equal((await item.approve(item.card)).status, "done");
    assert.equal(readFileSync(join(item.repo, "README.md", "inner.txt"), "utf8"), "inner\n");
    assert.equal(git(item.repo, "status", "--porcelain"), "");
  } finally { item.close(); }
});

test("approval resumes after main moved but before the Done status was saved", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "reviewed\n");
    git(item.worktree, "add", "-A");
    git(item.worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "reviewed work");
    const candidate = git(item.worktree, "rev-parse", "HEAD");
    const run = item.board.listRuns(item.card.id)[0];
    item.board.recordApproval(item.card.id, run.id, candidate);
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-ff", "--no-edit", candidate);
    const preparedHead = git(item.repo, "rev-parse", "HEAD");
    item.board.recordPreparedMerge(item.card.id, run.id, candidate, preparedHead);
    assert.equal(item.board.getCard(item.card.id)?.status, "review");
    assert.equal((await item.approve(item.board.getCard(item.card.id)!)).status, "done");
    assert.equal(git(item.repo, "rev-parse", "HEAD"), preparedHead);
  } finally { item.close(); }
});

test("a changed main tip cannot silently complete an interrupted approval", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "reviewed\n");
    git(item.worktree, "add", "-A");
    git(item.worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "reviewed work");
    const candidate = git(item.worktree, "rev-parse", "HEAD"), run = item.board.listRuns(item.card.id)[0];
    item.board.recordApproval(item.card.id, run.id, candidate);
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-ff", "--no-edit", candidate);
    item.board.recordPreparedMerge(item.card.id, run.id, candidate, git(item.repo, "rev-parse", "HEAD"));
    writeFileSync(join(item.repo, "README.md"), "original\n");
    git(item.repo, "add", "README.md");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "revert work");
    await assert.rejects(item.approve(item.board.getCard(item.card.id)!), /Main changed after Topiary merged/);
    assert.equal(item.board.getCard(item.card.id)?.status, "review");
  } finally { item.close(); }
});

test("outside merges do not count as Topiary's prepared integration", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "reviewed\n");
    git(item.worktree, "add", "-A");
    git(item.worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "reviewed work");
    const candidate = git(item.worktree, "rev-parse", "HEAD");
    const run = item.board.listRuns(item.card.id)[0];
    item.board.recordApproval(item.card.id, run.id, candidate);
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "-s", "ours", "--no-ff", "--no-edit", candidate);
    await assert.rejects(item.approve(item.board.getCard(item.card.id)!), /merged outside Topiary/);
    assert.equal(item.board.getCard(item.card.id)?.status, "review");
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "original\n");
  } finally { item.close(); }
});

test("withdrawal unlocks revision but cannot hide an integration already on main", () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "reviewed\n");
    git(item.worktree, "add", "-A");
    git(item.worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "reviewed work");
    const candidate = git(item.worktree, "rev-parse", "HEAD"), run = item.board.listRuns(item.card.id)[0];
    item.board.recordApproval(item.card.id, run.id, candidate);
    assert.throws(() => item.board.claim(item.card.id), /Approval is in progress/);
    item.integration.withdraw(item.card);
    assert.equal(item.board.getApproval(item.card.id), undefined);
    assert.equal(git(item.worktree, "rev-parse", "HEAD"), candidate);
    item.board.recordApproval(item.card.id, run.id, candidate);
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "merge", "--no-ff", "--no-edit", candidate);
    item.board.recordPreparedMerge(item.card.id, run.id, candidate, git(item.repo, "rev-parse", "HEAD"));
    assert.throws(() => item.integration.withdraw(item.card), /reached main/);
    assert.equal(item.board.getApproval(item.card.id)?.candidate, candidate);
  } finally { item.close(); }
});

test("unrelated dirty files on main survive approval", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.repo, "notes.txt"), "baseline\n");
    git(item.repo, "add", "notes.txt");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "notes");
    writeFileSync(join(item.repo, "notes.txt"), "local edit\n");
    writeFileSync(join(item.repo, "scratch.txt"), "untracked local edit\n");
    writeFileSync(join(item.worktree, "README.md"), "card change\n");
    assert.equal((await item.approve(item.card)).status, "done");
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "card change\n");
    assert.equal(readFileSync(join(item.repo, "notes.txt"), "utf8"), "local edit\n");
    assert.equal(readFileSync(join(item.repo, "scratch.txt"), "utf8"), "untracked local edit\n");
    assert.match(git(item.repo, "status", "--porcelain"), /M notes.txt/);
  } finally { item.close(); }
});

test("overlapping dirty files on main block approval without losing local edits", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "card change\n");
    writeFileSync(join(item.repo, "README.md"), "uncommitted main change\n");
    const mainBefore = git(item.repo, "rev-parse", "HEAD");
    await assert.rejects(item.approve(item.card), /Uncommitted changes on main would be overwritten: README\.md\./);
    assert.equal(git(item.repo, "rev-parse", "HEAD"), mainBefore);
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "uncommitted main change\n");
    assert.equal(item.board.getCard(item.card.id)?.status, "review");
    // Blocked before approval starts: no card commit, no pending approval to withdraw.
    assert.equal(item.board.getApproval(item.card.id), undefined);
    assert.match(git(item.worktree, "status", "--porcelain"), /README\.md/);
    writeFileSync(join(item.repo, "README.md"), "original\n");
    assert.equal((await item.approve(item.card)).status, "done");
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "card change\n");
  } finally { item.close(); }
});

test("a legacy Done card with a reviewed run returns to Review for approval", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "card change\n");
    // Simulate the old Mark done action on the real database, not a new public shortcut.
    const db = new DatabaseSync(join(item.dir, "board.sqlite"));
    db.prepare("UPDATE cards SET status='done' WHERE id=?").run(item.card.id); db.close();
    assert.equal(item.board.setStatus(item.card.id, "ready").status, "review");
    assert.equal((await item.approve(item.board.getCard(item.card.id)!)).status, "done");
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "card change\n");
    assert.ok(existsSync(item.worktree));
  } finally { item.close(); }
});

test("review patches include untracked files and approval rejects changes after inspection", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "reviewed change\n");
    writeFileSync(join(item.worktree, "new.txt"), "untracked\n");
    const head = git(item.worktree, "rev-parse", "HEAD");
    const review = item.integration.review(item.card);
    assert.deepEqual(review.files.map(file => file.path), ["README.md", "new.txt"]);
    assert.match(review.files[0].patch ?? "", /\+reviewed change/);
    assert.match(review.files[1].patch ?? "", /\+untracked/);
    assert.equal(git(item.worktree, "status", "--porcelain").includes("?? new.txt"), true);
    writeFileSync(join(item.worktree, "new.txt"), "changed after review\n");
    await assert.rejects(item.integration.approve(item.card, review.fingerprint), /changed since review/);
    assert.equal(git(item.worktree, "rev-parse", "HEAD"), head);
    assert.equal(item.board.getApproval(item.card.id), undefined);
    const fresh = item.integration.review(item.card);
    assert.notEqual(fresh.fingerprint, review.fingerprint);
    assert.equal((await item.integration.approve(item.card, fresh.fingerprint)).status, "done");
    assert.equal(readFileSync(join(item.repo, "new.txt"), "utf8"), "changed after review\n");
  } finally { item.close(); }
});

test("a pre-commit hook cannot merge content absent from the reviewed diff", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "reviewed change\n");
    const hook = join(item.repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\nprintf 'hook changed this\\n' > README.md\ngit add README.md\n");
    chmodSync(hook, 0o755);
    const reviewed = item.integration.review(item.card);
    assert.match(reviewed.files[0].patch ?? "", /reviewed change/);
    await assert.rejects(item.integration.approve(item.card, reviewed.fingerprint), /changed since review/);
    assert.equal(item.board.getCard(item.card.id)?.status, "review");
    assert.equal(item.board.getApproval(item.card.id), undefined);
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "original\n");
    assert.equal((await item.integration.approve(item.card, item.integration.review(item.card).fingerprint)).status, "done");
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "hook changed this\n");
  } finally { item.close(); }
});

test("main advancing during card commit requires review against its new tip", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "reviewed change\n");
    const hook = join(item.repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR\ngit -C '${item.repo}' -c core.hooksPath=/dev/null -c user.name=Test -c user.email=test@example.invalid commit --allow-empty -qm 'other change'\n`);
    chmodSync(hook, 0o755);
    const reviewed = item.integration.review(item.card), mainBefore = git(item.repo, "rev-parse", "main");
    await assert.rejects(item.integration.approve(item.card, reviewed.fingerprint), /Main changed during approval/);
    assert.notEqual(git(item.repo, "rev-parse", "main"), mainBefore);
    assert.equal(item.board.getCard(item.card.id)?.status, "review");
    assert.equal((await item.integration.approve(item.card, item.integration.review(item.card).fingerprint)).status, "done");
  } finally { item.close(); }
});

test("a diff loaded before main moved stays approvable: the card's diff is unchanged and Approve merges with the new main", async () => {
  const item = fixture();
  try {
    writeFileSync(join(item.worktree, "README.md"), "card change\n");
    const review = item.integration.review(item.card);
    writeFileSync(join(item.repo, "other.txt"), "other change\n");
    git(item.repo, "add", "other.txt");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "other work");
    const current = item.integration.review(item.card);
    assert.equal(current.fingerprint, review.fingerprint);
    assert.deepEqual(current.files.map(file => file.path), ["README.md"]);
    assert.equal((await item.integration.approve(item.card, review.fingerprint)).status, "done");
    assert.equal(readFileSync(join(item.repo, "other.txt"), "utf8"), "other change\n");
    assert.equal(readFileSync(join(item.repo, "README.md"), "utf8"), "card change\n");
  } finally { item.close(); }
});

// A local board whose repository has an origin: Approve fetches it and refuses to merge into a stale main.
function withOrigin(item: ReturnType<typeof fixture>) {
  const remote = join(item.dir, "origin.git"), other = join(item.dir, "other");
  git(item.dir, "init", "-q", "--bare", "-b", "main", remote);
  git(item.repo, "remote", "add", "origin", remote);
  git(item.repo, "push", "-q", "origin", "main");
  git(item.dir, "clone", "-q", remote, other);
  const commit = (repo: string, file: string) => {
    writeFileSync(join(repo, file), `${file}\n`);
    git(repo, "add", file);
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", file);
  };
  return { remote, pushUpstream: (file: string) => { commit(other, file); git(other, "push", "-q", "origin", "main"); }, commitLocal: (file: string) => commit(item.repo, file) };
}

test("approval is blocked when local main is behind origin/main", async () => {
  const item = fixture();
  try {
    const origin = withOrigin(item);
    origin.pushUpstream("upstream.txt");
    writeFileSync(join(item.worktree, "README.md"), "original\nreviewed\n");
    const main = git(item.repo, "rev-parse", "main");
    await assert.rejects(item.approve(item.card), /Fast-forwarded main over 1 commit from origin\/main\. Refresh the diff and approve again/);
    assert.equal(git(item.repo, "rev-parse", "main"), git(item.repo, "rev-parse", "origin/main"));
    assert.notEqual(git(item.repo, "rev-parse", "main"), main);
    assert.equal(item.board.getCard(item.card.id)!.status, "review");
    assert.equal(item.board.getApproval(item.card.id), undefined);
    assert.equal(git(item.worktree, "rev-list", "--count", "main..HEAD"), "0", "nothing was committed on the card branch");
    // The refreshed review approves.
    assert.equal((await item.approve(item.card)).status, "done");
  } finally { item.close(); }
});

test("approval proceeds when local main is ahead of origin/main", async () => {
  const item = fixture();
  try {
    withOrigin(item).commitLocal("local.txt");
    writeFileSync(join(item.worktree, "README.md"), "original\nreviewed\n");
    assert.equal((await item.approve(item.card)).status, "done");
    assert.deepEqual(item.integration.warnings, []);
  } finally { item.close(); }
});

test("approval is blocked when main is behind and has uncommitted tracked changes", async () => {
  const item = fixture();
  try {
    withOrigin(item).pushUpstream("upstream.txt");
    writeFileSync(join(item.repo, "README.md"), "local edit\n");
    writeFileSync(join(item.worktree, "README.md"), "original\nreviewed\n");
    await assert.rejects(item.approve(item.card), /Local main is 1 commit behind origin\/main\. Update main first/);
  } finally { item.close(); }
});

test("a diverged local main is rebased onto origin/main, keeping the local commit", async () => {
  const item = fixture();
  try {
    const origin = withOrigin(item);
    origin.pushUpstream("upstream.txt");
    origin.commitLocal("local.txt");
    writeFileSync(join(item.worktree, "README.md"), "original\nreviewed\n");
    await assert.rejects(item.approve(item.card), /Rebased 1 local commit on main onto origin\/main\. Refresh the diff and approve again/);
    assert.equal(git(item.repo, "rev-list", "--left-right", "--count", "main...origin/main"), "1\t0");
    assert.equal((await item.approve(item.card)).status, "done");
  } finally { item.close(); }
});

test("approval is blocked when local main has diverged from origin/main and the rebase conflicts", async () => {
  const item = fixture();
  try {
    const origin = withOrigin(item);
    origin.pushUpstream("same.txt");
    writeFileSync(join(item.repo, "same.txt"), "different\n");
    git(item.repo, "add", "same.txt");
    git(item.repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "same");
    const local = git(item.repo, "rev-parse", "main");
    writeFileSync(join(item.worktree, "README.md"), "original\nreviewed\n");
    await assert.rejects(item.approve(item.card), /Local main has diverged from origin\/main \(1 local, 1 commit behind\)/);
    assert.equal(git(item.repo, "rev-parse", "main"), local, "the aborted rebase left main as it was");
    assert.equal(git(item.repo, "status", "--porcelain"), "");
    assert.equal(item.board.getCard(item.card.id)!.status, "review");
  } finally { item.close(); }
});

test("a failed fetch of origin warns and approval proceeds", async () => {
  const item = fixture();
  try {
    const origin = withOrigin(item);
    git(item.repo, "remote", "set-url", "origin", join(item.dir, "missing.git"));
    rmSync(origin.remote, { recursive: true, force: true });
    writeFileSync(join(item.worktree, "README.md"), "original\nreviewed\n");
    assert.equal((await item.approve(item.card)).status, "done");
    assert.equal(item.integration.warnings.length, 1);
    assert.match(item.integration.warnings[0], /^git fetch origin failed/);
  } finally { item.close(); }
});

test("with pushMainAfterMerge on, approval pushes main to origin; a failing push leaves the card Done and says why", async () => {
  for (const reachable of [true, false]) {
    const item = fixture();
    try {
      const origin = join(item.dir, "origin.git");
      execFileSync("git", ["init", "-q", "--bare", origin]);
      git(item.repo, "remote", "add", "origin", reachable ? origin : join(item.dir, "missing.git"));
      item.board.setPushMainAfterMerge(item.board.boardForRepo(item.repo)!.id, true);
      writeFileSync(join(item.worktree, "new.txt"), "work\n");
      const done = await item.approve(item.card);
      assert.equal(done.status, "done");
      const note = item.board.listCardEvents(item.card.id).at(-1)!.reason;
      if (reachable) {
        assert.equal(git(origin, "rev-parse", "main"), git(item.repo, "rev-parse", "main"));
        assert.match(note, /^Pushed main to origin/);
      } else assert.match(note, /pushing main to origin failed[\s\S]*Push it yourself/);
    } finally { item.close(); }
  }
});

test("main is not pushed unless the board opts in", async () => {
  const item = fixture();
  try {
    const origin = join(item.dir, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", origin]);
    git(item.repo, "remote", "add", "origin", origin);
    writeFileSync(join(item.worktree, "new.txt"), "work\n");
    await item.approve(item.card);
    assert.throws(() => git(origin, "rev-parse", "main"));
  } finally { item.close(); }
});
