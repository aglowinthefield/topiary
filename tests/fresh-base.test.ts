import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Worker, currentMainInstructions } from "../server/worker.js";
import { Integration } from "../server/integration.js";
import { AutoReview, sendBackReason } from "../server/auto-review.js";
import { addSecret } from "../server/secrets.js";
import { fixture, type Fixture, git, commitArgs, waitFor, waitForRun, reviewedCard } from "./github-pr-fixture.js";

// Every attempt starts on current main, and every agent review judges the work against current main: origin/main,
// fetched at start, on a pull-request board, and local main otherwise.

type Mode = "github-pr" | "local";
const boardFor = (mode: Mode) => fixture(undefined, mode === "github-pr" ? "github-pr" : "default");
/** Git's shell needs a POSIX path to a script on Windows, not `C:\...`. */
const shellPath = (path: string) => process.platform === "win32" ? path.replace(/^([A-Za-z]):[\\/]/, (_, drive) => `/${drive.toLowerCase()}/`).replaceAll("\\", "/") : path;

/** Moves main on: origin/main from another clone on a pull-request board, local main otherwise. Returns the new tip. */
function moveMain(f: Fixture, mode: Mode, name: string, content = `${name}\n`): string {
  if (mode === "github-pr") {
    git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(f.upstream, name), content); git(f.upstream, "add", name); git(f.upstream, ...commitArgs, `land ${name}`); git(f.upstream, "push", "-q", "origin", "main");
    return git(f.upstream, "rev-parse", "HEAD");
  }
  writeFileSync(join(f.repo, name), content); git(f.repo, "add", name); git(f.repo, ...commitArgs, `land ${name}`);
  return git(f.repo, "rev-parse", "HEAD");
}

/** An implementer that records the HEAD it starts on, the worktree's status then, and its prompt, then does the fixture's work. */
function recordingPi(f: Fixture) {
  const bin = join(f.dir, "recording-pi"), head = join(f.dir, "head"), status = join(f.dir, "status"), prompt = join(f.dir, "prompt");
  writeFileSync(bin, `#!/bin/sh\ngit rev-parse HEAD > '${head}'\ngit status --porcelain > '${status}'\nprintf '%s\\n' "$@" > '${prompt}'\necho "feature from $(basename "$PWD")" > feature.txt\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(bin, 0o755);
  return { bin, head: () => readFileSync(head, "utf8").trim(), status: () => readFileSync(status, "utf8"), prompt: () => readFileSync(prompt, "utf8") };
}

/** A reviewer that runs `script` in the card worktree, then answers `verdict`. */
function reviewer(f: Fixture, verdict: object, script = "") {
  const bin = join(f.dir, "reviewer-pi");
  const settled = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(verdict) }] } }),
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\n");
  writeFileSync(bin, `#!/bin/sh\n${script}\ncat <<'EVENTS'\n${settled}\nEVENTS\n`);
  chmodSync(bin, 0o755);
  return bin;
}

/** Turns auto-review on, then runs the fixture's implementer so the card reaches Review as an auto-review candidate. */
async function reviewCandidate(f: Fixture) {
  const enabledAt = f.board.setAutoReview(f.repoBoard.id, true).autoReviewEnabledAt!;
  while (new Date().toISOString() <= enabledAt) { /* The run must finish after auto-review was turned on. */ }
  const card = await reviewedCard(f);
  return { card, run: f.board.listRuns(card.id)[0], worktree: join(f.data, "worktrees", card.id) };
}

test("a reviewer send-back of a branch with uncommitted work starts on current origin/main", async () => {
  const f = boardFor("github-pr");
  try {
    const { card, worktree } = await reviewCandidate(f);
    const before = git(worktree, "rev-parse", "HEAD");
    // origin/main moves while the reviewer works, after the review brought the card up to date.
    const land = `git -C '${f.upstream}' pull -q --ff-only origin main && echo later > '${f.upstream}/later.txt' && git -C '${f.upstream}' add later.txt && git -C '${f.upstream}' -c user.name=Test -c user.email=test@example.invalid commit -qm later && git -C '${f.upstream}' push -q origin main`;
    const pi = recordingPi(f), worker = new Worker(f.board, f.data, pi.bin);
    const auto = new AutoReview(f.board, new Integration(f.board, f.data),
      reviewer(f, { verdict: "request_changes", reason: "Needs a newline", changes: [
        { severity: "minor", category: "maintainability", title: "No trailing newline", why: "The file ends mid-line.", fix: "End with a blank line", path: "feature.txt" },
        { severity: "blocker", category: "testing", title: "No test", why: "Nothing covers the feature.", fix: "Add a test", path: "feature.txt", line: 1 },
      ] }, land),
      latest => worker.start(latest, { kind: "send-back", why: sendBackReason }));
    await auto.tick();
    const tip = git(f.upstream, "rev-parse", "HEAD");
    assert.notEqual(tip, before);
    const retry = f.board.listRuns(card.id)[0];
    assert.equal(retry.attempt, 2, "the send-back started a new attempt");
    await waitForRun(f.board, retry.id);
    assert.equal(f.board.getRun(retry.id)?.status, "review", f.board.getRun(retry.id)?.error ?? "");
    assert.equal(pi.head(), tip, "the agent started on the origin/main fetched at start");
    assert.match(pi.status(), /^\?\? feature\.txt$/m, "the card's work is still uncommitted");
    assert.match(pi.prompt(), new RegExp(`Topiary already fast-forwarded the card branch to origin/main \\(${tip}\\)`));
    assert.match(pi.prompt(), /End with a blank line/, "the reviewer's changes still reach the agent");
    assert.match(pi.prompt(), /blockers first:\n\n1\. Blocker · Testing: No test \(`feature\.txt:1`\)\n {3}Nothing covers the feature\.\n {3}Fix: Add a test\n2\. Minor · Maintainability: No trailing newline/,
      "each change leads with its severity and title, blockers first");
    assert.match(pi.prompt(), /Do not stage, commit, push/, "a clean update leaves the usual rules");
  } finally { f.cleanup(); }
});

test("a person's Run again on a card whose base main has moved past starts on current main", async () => {
  const f = boardFor("local");
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    writeFileSync(join(worktree, "README.md"), "card edit\n");
    const tip = moveMain(f, "local", "other.txt");
    const pi = recordingPi(f);
    const run = new Worker(f.board, f.data, pi.bin).start(f.board.getCard(card.id)!, { kind: "person" });
    await waitForRun(f.board, run.id);
    assert.equal(f.board.getRun(run.id)?.status, "review", f.board.getRun(run.id)?.error ?? "");
    assert.equal(pi.head(), tip, "the agent started on local main's tip");
    assert.match(pi.status(), /^ M README\.md$/m, "an edit to a tracked file stays uncommitted");
    assert.match(pi.status(), /^\?\? feature\.txt$/m, "a new file stays untracked");
    assert.equal(readFileSync(join(worktree, "other.txt"), "utf8"), "other.txt\n", "main's change is in the worktree");
    assert.match(pi.prompt(), new RegExp(`Topiary already fast-forwarded the card branch to main \\(${tip}\\)`));
    assert.match(f.board.getRun(run.id)!.output, /Fast-forwarded the card branch to main/);
  } finally { f.cleanup(); }
});

for (const mode of ["github-pr", "local"] as const) {
  const main = mode === "github-pr" ? "origin/main" : "main";

  test(`${mode}: a review of work that conflicts with current ${main} requests changes naming the files, without a reviewer run`, async () => {
    const f = boardFor(mode);
    try {
      const { card, run, worktree } = await reviewCandidate(f);
      const head = git(worktree, "rev-parse", "HEAD"), work = readFileSync(join(worktree, "feature.txt"), "utf8");
      // A binary file alone would hand the card to a person; the conflict is decided first.
      writeFileSync(join(worktree, "logo.bin"), Buffer.from([0, 1, 2, 0, 255]));
      const tip = moveMain(f, mode, "feature.txt", "main's own feature\n");
      const ran = join(f.dir, "reviewer-ran"), sent: string[] = [];
      const auto = new AutoReview(f.board, new Integration(f.board, f.data), reviewer(f, { verdict: "approve", reason: "Looks right" }, `touch '${ran}'`), latest => sent.push(latest.id));
      await auto.tick();
      assert.equal(existsSync(ran), false, "no reviewer was paid for work that cannot merge");
      assert.deepEqual(sent, [card.id], "the card went back to its implementer");
      const job = f.board.getAutoReviewJob(run.id)!;
      assert.equal(job.state, "needs_human");
      assert.match(job.details, new RegExp(`Sent back to the implementer: The work does not merge cleanly with current ${main} \\(${tip.slice(0, 12)}\\): merging it conflicts in feature\\.txt`));
      const changes = f.board.getReviewerChanges(run.id);
      assert.deepEqual(changes.map(item => item.path), ["feature.txt"]);
      assert.match(changes[0].why, /conflicts in this file/);
      assert.equal(changes[0].severity, "blocker", "a conflict blocks the merge");
      assert.equal(job.reviewedBase, tip, "the recorded base is the main it was judged against");
      assert.equal(git(worktree, "rev-parse", "HEAD"), head, "the branch did not move");
      assert.equal(readFileSync(join(worktree, "feature.txt"), "utf8"), work, "the card's work is untouched");
    } finally { f.cleanup(); }
  });

  test(`${mode}: a review of work that merges cleanly with current ${main} runs on the merged tree`, async () => {
    const f = boardFor(mode);
    try {
      const { run } = await reviewCandidate(f);
      const tip = moveMain(f, mode, "moved.txt");
      const log = join(f.dir, "reviewer.log");
      // On a pull-request board origin/main only reaches the repository through the review's own fetch.
      const look = `test -f moved.txt && echo merged >> '${log}'; git merge-base --is-ancestor ${tip} HEAD && echo current >> '${log}'; git status --porcelain >> '${log}'`;
      await new AutoReview(f.board, new Integration(f.board, f.data), reviewer(f, { verdict: "approve", reason: "Looks right" }, look)).tick();
      const seen = readFileSync(log, "utf8");
      assert.match(seen, /^merged$/m, "the reviewer saw main's change");
      assert.match(seen, /^current$/m, "the reviewer's tree contains current main");
      assert.match(seen, /^\?\? feature\.txt$/m, "the card's work is still uncommitted under review");
      const job = f.board.getAutoReviewJob(run.id)!;
      assert.equal(job.state, "approved", job.details);
      assert.equal(job.reviewedBase, tip, "the review's recorded base is that main");
      assert.ok(job.work.endsWith(`:${tip}`), "the reviewed work is measured from that main");
    } finally { f.cleanup(); }
  });
}

test("the instructions for an attempt Topiary could not bring onto current main name that main and why", () => {
  const local = currentMainInstructions(false, "abc123", "merging it conflicts in a.ts");
  assert.match(local, /The local `main` \(abc123\) has moved past this card's branch/);
  assert.match(local, /could not bring the worktree up to date itself: merging it conflicts in a\.ts\./);
  assert.match(local, /Do not commit the card's work/);
  const pr = currentMainInstructions(true, "", "rebasing onto it conflicts in b.ts");
  assert.match(pr, /^origin\/main has moved past/);
  assert.match(pr, /stash it first/);
  assert.match(pr, /merge origin\/main into the card branch and commit the merge there/);
  assert.match(pr, /git merge-base --is-ancestor origin\/main HEAD/);
});

/** A card in Review whose work is committed on its branch, which was never pushed: a retry rebases it on a pull-request board. */
async function committedCard(f: Fixture, extra: Record<string, string> = {}) {
  const card = await reviewedCard(f), worktree = join(f.data, "worktrees", card.id);
  for (const [name, content] of Object.entries(extra)) writeFileSync(join(worktree, name), content);
  git(worktree, "add", "-A"); git(worktree, ...commitArgs, "card work");
  return { card, worktree, head: git(worktree, "rev-parse", "HEAD") };
}
const retry = async (f: Fixture, cardId: string, bin: string) => {
  const run = new Worker(f.board, f.data, bin).start(f.board.getCard(cardId)!, { kind: "person" });
  await waitForRun(f.board, run.id);
  return f.board.getRun(run.id)!;
};

test("a pull-request review whose fetch fails stops for a person instead of judging the work against a stale origin/main", async () => {
  const f = boardFor("github-pr");
  try {
    const { run, worktree } = await reviewCandidate(f);
    moveMain(f, "github-pr", "moved.txt");
    const head = git(worktree, "rev-parse", "HEAD");
    git(f.repo, "remote", "set-url", "origin", join(f.dir, "missing.git"));
    const ran = join(f.dir, "reviewer-ran");
    await new AutoReview(f.board, new Integration(f.board, f.data), reviewer(f, { verdict: "approve", reason: "ok" }, `touch '${ran}'`)).tick();
    const job = f.board.getAutoReviewJob(run.id)!;
    assert.equal(job.state, "needs_human");
    assert.match(job.handoff, /could not fetch origin, so it could not review the work against current origin\/main/);
    assert.equal(existsSync(ran), false, "no reviewer ran");
    assert.equal(git(worktree, "rev-parse", "HEAD"), head);
  } finally { f.cleanup(); }
});

test("a pull-request review measures the work from the fetched origin/main, not a local main that cannot follow it", async () => {
  const f = boardFor("github-pr");
  try {
    const { run } = await reviewCandidate(f);
    // Another card lands a binary file on GitHub, and the operator's checkout of main is dirty, so it stays behind.
    git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(f.upstream, "logo.bin"), Buffer.from([0, 1, 2, 0, 255]));
    git(f.upstream, "add", "logo.bin"); git(f.upstream, ...commitArgs, "logo"); git(f.upstream, "push", "-q", "origin", "main");
    const tip = git(f.upstream, "rev-parse", "HEAD"), localMain = git(f.repo, "rev-parse", "main");
    writeFileSync(join(f.repo, "README.md"), "operator's own edit\n");
    await new AutoReview(f.board, new Integration(f.board, f.data), reviewer(f, { verdict: "approve", reason: "Looks right" })).tick();
    const job = f.board.getAutoReviewJob(run.id)!;
    assert.equal(job.state, "approved", `main's binary file is not the card's work: ${job.details}`);
    assert.equal(job.reviewedBase, tip);
    assert.ok(job.work.endsWith(`:${tip}`));
    assert.equal(git(f.repo, "rev-parse", "main"), localMain, "the review leaves the operator's checkout alone");
  } finally { f.cleanup(); }
});

test("a card that leaves Review while its review fetches origin keeps its worktree and gets no reviewer", async () => {
  const f = boardFor("github-pr");
  try {
    const { card, worktree } = await reviewCandidate(f);
    moveMain(f, "github-pr", "moved.txt");
    const head = git(worktree, "rev-parse", "HEAD");
    // The fetch's far side waits for the test to let it go.
    const started = join(f.dir, "fetch-started"), gate = join(f.dir, "fetch-gate"), pack = join(f.dir, "gated-upload-pack");
    writeFileSync(pack, `#!/bin/sh\ntouch '${started}'\ni=0\nwhile [ ! -f '${gate}' ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done\nexec git-upload-pack "$@"\n`);
    chmodSync(pack, 0o755);
    git(f.repo, "config", "remote.origin.uploadpack", shellPath(pack));
    const ran = join(f.dir, "reviewer-ran");
    const ticking = new AutoReview(f.board, new Integration(f.board, f.data), reviewer(f, { verdict: "approve", reason: "ok" }, `touch '${ran}'`)).tick();
    await waitFor(() => existsSync(started));
    // A person's Close waits for the review (P1), but GitHub can still close the pull request meanwhile.
    assert.throws(() => f.board.closeReview(card.id), /Agent review is in progress/);
    f.board.recordPullRequest(card.id, { number: 1, url: "https://github.com/acme/widgets/pull/1", state: "CLOSED" });
    writeFileSync(gate, "");
    await ticking;
    assert.equal(existsSync(ran), false, "no reviewer started on a card that left Review");
    assert.equal(git(worktree, "rev-parse", "HEAD"), head, "the branch did not move");
    assert.equal(existsSync(join(worktree, "moved.txt")), false, "main's change was not brought in");
    assert.equal(f.board.getCard(card.id)?.status, "failed");
  } finally { f.cleanup(); }
});

test("a retry leaves a person's interactive rebase alone and asks the agent to bring the branch up to date", async () => {
  const f = boardFor("github-pr");
  try {
    const { card, worktree } = await committedCard(f);
    writeFileSync(join(worktree, "second.txt"), "second\n"); git(worktree, "add", "second.txt"); git(worktree, ...commitArgs, "second");
    execFileSync("git", ["-C", worktree, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "rebase", "-q", "-i", "HEAD~1"], { env: { ...process.env, GIT_SEQUENCE_EDITOR: "sed -i -e s/^pick/edit/" }, stdio: "ignore" });
    const rebase = resolve(worktree, git(worktree, "rev-parse", "--git-path", "rebase-merge"));
    assert.ok(existsSync(rebase), "the person's rebase is in progress");
    const tip = moveMain(f, "github-pr", "other.txt");
    const pi = recordingPi(f);
    await retry(f, card.id, pi.bin);
    assert.ok(existsSync(rebase), "the person's rebase was not aborted");
    assert.match(pi.prompt(), new RegExp(`origin/main \\(${tip}\\) has moved past this card's branch, and Topiary could not bring the branch up to date itself: the worktree is in the middle of a Git operation \\(rebase-merge\\)`));
  } finally { f.cleanup(); }
});

test("a clean retry does not rebase over an ignored file that origin/main starts tracking", async () => {
  const f = boardFor("github-pr");
  try {
    const { card, worktree, head } = await committedCard(f, { ".gitignore": ".env\n" });
    writeFileSync(join(worktree, ".env"), "LOCAL=1\n");
    git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(f.upstream, ".env"), "FROM_MAIN=1\n");
    git(f.upstream, "add", "-f", ".env"); git(f.upstream, ...commitArgs, "track .env"); git(f.upstream, "push", "-q", "origin", "main");
    const pi = recordingPi(f);
    await retry(f, card.id, pi.bin);
    assert.equal(readFileSync(join(worktree, ".env"), "utf8"), "LOCAL=1\n", "the ignored file is untouched");
    assert.equal(pi.head(), head, "the branch was not rebased");
    assert.match(pi.prompt(), /would overwrite local files Git ignores: \.env/);
  } finally { f.cleanup(); }
});

test("a smudge filter failing partway through an update puts the branch, index and files back as they were", async () => {
  const f = boardFor("local");
  try {
    const card = await reviewedCard(f), worktree = join(f.data, "worktrees", card.id);
    writeFileSync(join(worktree, "README.md"), "card edit\n");
    const head = git(worktree, "rev-parse", "HEAD"), status = execFileSync("git", ["-C", worktree, "status", "--porcelain"], { encoding: "utf8" });
    writeFileSync(join(f.repo, ".gitattributes"), "*.dat filter=boom\n"); writeFileSync(join(f.repo, "a.dat"), "data\n");
    git(f.repo, "add", ".gitattributes", "a.dat"); git(f.repo, ...commitArgs, "filtered data");
    const tip = git(f.repo, "rev-parse", "main");
    git(f.repo, "config", "filter.boom.smudge", "false"); git(f.repo, "config", "filter.boom.required", "true");
    const pi = recordingPi(f);
    const run = await retry(f, card.id, pi.bin);
    assert.equal(pi.head(), head, "the branch went back");
    assert.equal(pi.status(), status, "the index and files went back");
    assert.match(pi.prompt(), new RegExp(`The local \`main\` \\(${tip}\\) has moved past this card's branch, and Topiary could not bring the worktree up to date itself: Git could not apply the update \\(git read-tree\\)`));
    assert.match(run.output, /smudge filter boom failed/, "Git's own output is in the run log");
  } finally { f.cleanup(); }
});

test("an update brings in a tracked file becoming a directory and back, but refuses to write over ignored contents", async () => {
  const f = boardFor("local");
  try {
    writeFileSync(join(f.repo, ".gitignore"), "build/\n");
    mkdirSync(join(f.repo, "notes")); writeFileSync(join(f.repo, "notes", "a.md"), "a\n");
    git(f.repo, "add", ".gitignore", "notes"); git(f.repo, ...commitArgs, "notes");
    const card = await reviewedCard(f), worktree = join(f.data, "worktrees", card.id);
    mkdirSync(join(worktree, "build")); writeFileSync(join(worktree, "build", "out.txt"), "the card's build\n");
    // README.md becomes README.md/README.md, notes/ becomes a file notes, and main adds a file in the ignored build/ that does not exist there.
    git(f.repo, "rm", "-q", "README.md"); mkdirSync(join(f.repo, "README.md")); writeFileSync(join(f.repo, "README.md", "README.md"), "moved\n");
    git(f.repo, "rm", "-q", "-r", "notes"); writeFileSync(join(f.repo, "notes"), "now a file\n");
    git(f.repo, "add", "-f", "README.md", "notes"); mkdirSync(join(f.repo, "build")); writeFileSync(join(f.repo, "build", "keep.txt"), "kept\n");
    git(f.repo, "add", "-f", "build/keep.txt"); git(f.repo, ...commitArgs, "reshape");
    const tip = git(f.repo, "rev-parse", "main");
    let pi = recordingPi(f);
    await retry(f, card.id, pi.bin);
    assert.equal(pi.head(), tip, "brought up to date");
    assert.equal(readFileSync(join(worktree, "README.md", "README.md"), "utf8"), "moved\n");
    assert.equal(readFileSync(join(worktree, "notes"), "utf8"), "now a file\n");
    assert.equal(readFileSync(join(worktree, "build", "out.txt"), "utf8"), "the card's build\n");
    assert.match(pi.status(), /^\?\? feature\.txt$/m);

    // The other way round, and main now tracks the ignored file the card built.
    git(f.repo, "rm", "-q", "-r", "README.md"); writeFileSync(join(f.repo, "README.md"), "a file again\n");
    writeFileSync(join(f.repo, "build", "out.txt"), "main's build\n");
    git(f.repo, "add", "-f", "README.md", "build/out.txt"); git(f.repo, ...commitArgs, "reshape back");
    pi = recordingPi(f);
    await retry(f, card.id, pi.bin);
    assert.equal(pi.head(), tip, "not brought up to date over the ignored file");
    assert.match(pi.prompt(), /would overwrite local files Git ignores: build\/out\.txt/);
    assert.equal(readFileSync(join(worktree, "build", "out.txt"), "utf8"), "the card's build\n");

    git(f.repo, "rm", "-q", "--cached", "build/out.txt"); git(f.repo, ...commitArgs, "untrack build output");
    const back = git(f.repo, "rev-parse", "main");
    pi = recordingPi(f);
    await retry(f, card.id, pi.bin);
    assert.equal(pi.head(), back, "a directory becomes a tracked file again");
    assert.equal(readFileSync(join(worktree, "README.md"), "utf8"), "a file again\n");
  } finally { f.cleanup(); }
});

test("bringing a card up to date runs Git off the event loop: a slow merge driver holds back only that attempt", async () => {
  const f = boardFor("local");
  try {
    writeFileSync(join(f.repo, "merge.txt"), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
    git(f.repo, "add", "merge.txt"); git(f.repo, ...commitArgs, "merge.txt");
    const card = await reviewedCard(f), worktree = join(f.data, "worktrees", card.id);
    writeFileSync(join(worktree, "merge.txt"), readFileSync(join(worktree, "merge.txt"), "utf8").replace("line 9", "line 9 from the card"));
    writeFileSync(join(f.repo, "merge.txt"), readFileSync(join(f.repo, "merge.txt"), "utf8").replace("line 1\n", "line 1 from main\n"));
    git(f.repo, "add", "merge.txt"); git(f.repo, ...commitArgs, "main edit");
    const tip = git(f.repo, "rev-parse", "main");
    // A merge driver that waits (at most ten seconds) for the test to let it go, then merges as Git would.
    const started = join(f.dir, "driver-started"), gate = join(f.dir, "driver-gate"), done = join(f.dir, "driver-done"), driver = join(f.dir, "driver.sh");
    writeFileSync(driver, `#!/bin/sh\ntouch '${shellPath(started)}'\ni=0\nwhile [ ! -f '${shellPath(gate)}' ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done\ntouch '${shellPath(done)}'\nexec git merge-file "$2" "$1" "$3"\n`);
    git(f.repo, "config", "merge.gate.driver", `sh '${shellPath(driver)}' %O %A %B`);
    writeFileSync(join(git(f.repo, "rev-parse", "--git-common-dir").replace(/^(?!\/)/, `${f.repo}/`), "info", "attributes"), "merge.txt merge=gate\n");
    const pi = recordingPi(f), worker = new Worker(f.board, f.data, pi.bin);
    const markers = watch(f.dir, { signal: AbortSignal.timeout(30_000) });
    const run = worker.start(f.board.getCard(card.id)!, { kind: "person" });
    try {
      assert.equal(run.status, "running", "start returned while Git works");
      for await (const { filename } of markers) if (filename === "driver-started") break;
      assert.equal(existsSync(done), false, "the server's timers ran while the merge driver waited");
      assert.equal(existsSync(join(f.dir, "head")), false, "Pi waits for the update");
    } finally {
      writeFileSync(gate, "");
      await waitForRun(f.board, run.id);
    }
    assert.equal(pi.head(), tip);
    assert.match(readFileSync(join(worktree, "merge.txt"), "utf8"), /line 1 from main[\s\S]*line 9 from the card/);
  } finally { f.cleanup(); }
});

test("Git output from a failed update reaches the run log redacted, and never the agent's prompt", async () => {
  const f = boardFor("github-pr");
  try {
    const secret = "fake-secret-0123456789abcdef";
    addSecret(secret);
    const { card, head } = await committedCard(f);
    writeFileSync(join(f.repo, ".git", "hooks", "pre-rebase"), `#!/bin/sh\necho "refusing with token ${secret}" >&2\nexit 1\n`);
    chmodSync(join(f.repo, ".git", "hooks", "pre-rebase"), 0o755);
    moveMain(f, "github-pr", "other.txt");
    const pi = recordingPi(f);
    const run = await retry(f, card.id, pi.bin);
    assert.equal(pi.head(), head, "the rebase was refused");
    assert.match(pi.prompt(), /rebasing onto it failed \(git rebase\); Git's output is in the run log/);
    assert.doesNotMatch(pi.prompt(), /refusing with token/, "the hook's output is not in the prompt");
    assert.match(run.output, /refusing with token/);
    assert.doesNotMatch(run.output, new RegExp(secret), "the run log is redacted");
  } finally { f.cleanup(); }
});
