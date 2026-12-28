import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Integration } from "../server/integration.js";
import { Worker } from "../server/worker.js";
import { Readiness } from "../server/readiness.js";
import { draftPullRequest, readPullRequestRules } from "../server/pr-draft.js";
import { addSecret } from "../server/secrets.js";
import type { Run } from "../server/board.js";
import { semanticTitleProblem, type SemanticTitleRules } from "../src/pr-title.js";
import { fixture, type Fixture, git, commitArgs } from "./github-pr-fixture.js";

// A repository whose own CI checks PR titles against config/pr-title-policy.json on the base commit, as silk-remix's
// does (pull_request_target, base checkout, scripts/check-pr-title.mjs).
const policy = (scopes: string[] | null) => JSON.stringify({ types: ["feat", "fix", "docs", "chore"], scopes });
const source = "config/pr-title-policy.json on origin/main";

/** Commits the policy text as origin/main of a bare-bones repository, without a remote. */
function landLocally(dir: string, text: string) {
  mkdirSync(join(dir, "config"), { recursive: true });
  writeFileSync(join(dir, "config", "pr-title-policy.json"), text);
  git(dir, "add", "config"); git(dir, ...commitArgs, "policy");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
}

/** Commits the policy text to the fixture's origin main. */
function landOnOrigin(f: Fixture, text: string) {
  git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
  mkdirSync(join(f.upstream, "config"), { recursive: true });
  writeFileSync(join(f.upstream, "config", "pr-title-policy.json"), text);
  git(f.upstream, "add", "config"); git(f.upstream, ...commitArgs, "title policy"); git(f.upstream, "push", "-q", "origin", "main");
}

/** A semantic-PR app config that splits scopes on commas, as a card could add to loosen the title check. */
const looseWorkflow = "types:\n  - feat\nscopes:\n  - web\n  - api\n";

/** Makes the next PR lookup see an open PR on the branch, as if it closed right after; later lookups are real. */
function closesAfterNextLookup(f: Fixture) {
  const real = f.github.findByBranch.bind(f.github);
  let first = true;
  f.github.findByBranch = async (repo, branch) => {
    if (!first) return real(repo, branch);
    first = false;
    return { number: 99, url: "https://github.com/acme/widgets/pull/99", state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: branch };
  };
}

/** A card whose run reached Review, awaited through the board's run-finished event. */
async function reviewed(f: Fixture, title: string, idempotencyKey?: string) {
  const card = f.board.createCard({ title, body: "Card body text.", repo: f.repo, idempotencyKey });
  f.board.setStatus(card.id, "ready");
  const finished = new Promise<Run>(resolve => f.board.onRun((event, run) => { if (event === "finished" && run.cardId === card.id) resolve(run); }));
  new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
  const run = await finished;
  assert.equal(run.status, "review", run.error ?? "");
  return f.board.getCard(card.id)!;
}

test("title policy file: read from origin/main with the checker's grammar, and a malformed file is reported", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-title-policy-"));
  try {
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "README.md"), "x\n");
    git(dir, "add", "README.md"); git(dir, ...commitArgs, "initial");
    assert.equal(readPullRequestRules(dir).semantic, null, "no origin/main");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    assert.equal(readPullRequestRules(dir).semantic, null, "no policy on origin/main");
    // Without a policy on origin/main a checkout's workflow rules apply as before.
    mkdirSync(join(dir, ".github"));
    writeFileSync(join(dir, ".github", "semantic.yml"), looseWorkflow);
    assert.equal(readPullRequestRules(dir).semantic?.source, ".github/semantic.yml");

    landLocally(dir, policy(null));
    // The checkout's own copy, as a card that edits the policy would have it, is not what the base commit checks.
    writeFileSync(join(dir, "config", "pr-title-policy.json"), JSON.stringify({ types: ["gh"] }));
    const rules = readPullRequestRules(dir).semantic!;
    assert.deepEqual(rules, { types: ["feat", "fix", "docs", "chore"], scopes: [], requireScope: false, source, exactScope: true });
    for (const title of ["gh-7803/t1: Add connectable table and repoint webToMediaCard at it", "gh-7803/t2: Gate thread reads on viewerCanReadThreadWhere", "Feat: x", " feat: x", "feat(): x", "feat( ): x"])
      assert.match(semanticTitleProblem(title, rules), /must look like "type\(scope\): subject/, title);
    for (const title of ["feat(media): add connectable table", "fix: gate thread reads", "feat!: drop v1", "feat( web ): any scope goes", "feat(gh-7803/t1): add table"])
      assert.equal(semanticTitleProblem(title, rules), "", title);
    assert.match(semanticTitleProblem("perf: faster", rules), /Unknown type "perf"/);

    // With a scope list the checker compares the whole scope: no comma lists, no padding.
    landLocally(dir, policy(["web", "api"]));
    const scoped = readPullRequestRules(dir).semantic!;
    assert.equal(scoped.source, source, "the base policy wins over the checkout's workflow file");
    assert.equal(semanticTitleProblem("feat(web): add feature", scoped), "");
    assert.match(semanticTitleProblem("feat(web,api): add feature", scoped), /Unknown scope "web,api"; use one of web, api/);
    assert.match(semanticTitleProblem("feat( web ): add feature", scoped), /Unknown scope " web "/);
    assert.match(semanticTitleProblem("feat(mobile): app", scoped), /Unknown scope "mobile"/);

    // A workflow's rules keep the action's grammar, which splits and trims scopes.
    const workflow: SemanticTitleRules = { types: ["feat"], scopes: ["web", "api"], requireScope: false, source: ".github/workflows/semantic-pr.yml" };
    assert.equal(semanticTitleProblem("feat(web,api): add feature", workflow), "");
    assert.equal(semanticTitleProblem("feat( web ): add feature", workflow), "");

    // The checker throws on a file it cannot parse, failing every title; so does Topiary, with the reason.
    const broken: [string, RegExp][] = [
      ["{", /is not valid JSON/], ["null", /has no list of types/], ["[]", /has no list of types/],
      [JSON.stringify({ types: [] }), /has no list of types/], [JSON.stringify({ types: "feat" }), /has no list of types/],
      [JSON.stringify({ types: ["feat"], scopes: [] }), /scopes value/], [JSON.stringify({ types: ["feat"], scopes: "web" }), /scopes value/],
      [JSON.stringify({ types: ["feat"], scopes: [1] }), /scopes value/],
    ];
    for (const [text, why] of broken) {
      landLocally(dir, text);
      const invalid = readPullRequestRules(dir).semantic!;
      assert.match(invalid.invalid ?? "", why, text);
      assert.match(semanticTitleProblem("feat: a fine title", invalid), /fails every title until it is fixed on main/, text);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("github-pr: a keyed card's title is checked against origin/main's policy at draft and Approve, and the PR keeps the key in its body only", async () => {
  const f = fixture();
  try {
    landOnOrigin(f, policy(null));
    const card = await reviewed(f, "gh-7803/t1: Add connectable table", "gh-7803/t1");
    const worktree = join(f.data, "worktrees", card.id);
    // The card's own edit to the policy is not the base commit's policy.
    mkdirSync(join(worktree, "config"), { recursive: true });
    writeFileSync(join(worktree, "config", "pr-title-policy.json"), JSON.stringify({ types: ["gh"] }));

    // Without a drafting agent the draft falls back to the card title, which the Approve dialog flags and automatic pushes refuse.
    const run = f.board.listRuns(card.id)[0], integration = new Integration(f.board, f.data);
    const draft = await draftPullRequest({ card, run, worktree, diff: chars => integration.draftDiff(card, chars), owner: undefined, folderFiles: async () => null, piBin: join(f.dir, "no-such-pi"), models: [] });
    assert.equal(draft.semantic?.source, source);
    assert.deepEqual(draft.semantic?.types, ["feat", "fix", "docs", "chore"]);
    assert.match(draft.problem, /Title must look like/);

    const fingerprint = integration.review(f.board.getCard(card.id)!).fingerprint;
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github), /title "gh-7803\/t1: Add connectable table" would fail config\/pr-title-policy\.json on origin\/main: Title must look like/);
    // Approve fetches first, so a policy that changed on main since the draft is the one checked.
    landOnOrigin(f, " ".repeat(1_100_000) + policy(["api"]));
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github), /Could not read the title policy/);
    landOnOrigin(f, policy(["web  api"]));
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github, { title: "feat(media): add connectable table", body: "Summary" }), /Unknown scope "media"; use one of web  api/);
    assert.throws(() => git(f.origin, "rev-parse", "--verify", "-q", `refs/heads/topiary/${card.id}`), "nothing was pushed");

    await integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github, { title: "feat(web  api): add connectable table", body: "Summary" });
    const [pr] = f.prs();
    assert.equal(pr.title, "feat(web  api): add connectable table");
    assert.match(pr.body, /Opened by Topiary for card `[\w-]+` \(key `gh-7803\/t1`\)/);
  } finally { f.cleanup(); }
});

test("publish as PR: a card title that fails origin/main's title policy is refused before the push", async () => {
  const f = fixture();
  try {
    f.board.setIntegration(f.repoBoard.id, "local");
    const card = await reviewed(f, "gh-7803/t2: Gate thread reads", "gh-7803/t2");
    const integration = new Integration(f.board, f.data);
    assert.equal((await integration.approve(card, integration.review(card).fingerprint)).status, "done");
    f.board.setIntegration(f.repoBoard.id, "github-pr");
    // Landed after the local merge; Publish fetches before it checks the title.
    landOnOrigin(f, policy(null));

    await assert.rejects(integration.publishLocalMerge(f.board.getCard(card.id)!, f.github), /title "gh-7803\/t2: Gate thread reads" would fail config\/pr-title-policy\.json on origin\/main: Title must look like.*Rename the card/);
    assert.throws(() => git(f.origin, "rev-parse", "--verify", "-q", `refs/heads/topiary/${card.id}`), "nothing was pushed");

    f.board.updateCard(card.id, { title: "fix(threads): gate thread reads", body: card.body, repo: card.repo });
    // Publish saw an open PR, so it checked no title; the PR closed before Topiary opened one, so it stops.
    closesAfterNextLookup(f);
    await assert.rejects(integration.publishLocalMerge(f.board.getCard(card.id)!, f.github), /closed while Topiary was pushing, so no new one was opened with an unchecked title/);
    assert.deepEqual(f.prs(), []);
    await integration.publishLocalMerge(f.board.getCard(card.id)!, f.github);
    const [pr] = f.prs();
    assert.equal(pr.title, "fix(threads): gate thread reads");
    assert.match(pr.body, /\(key `gh-7803\/t2`\)/);
  } finally { f.cleanup(); }
});

test("github-pr: a card's own workflow file cannot loosen the base policy, and a PR that closes after the lookup is not recreated unchecked", async () => {
  const f = fixture();
  try {
    landOnOrigin(f, policy(["web", "api"]));
    const card = await reviewed(f, "gh-7803/t1: Add connectable table", "gh-7803/t1");
    const worktree = join(f.data, "worktrees", card.id);
    mkdirSync(join(worktree, ".github"), { recursive: true });
    writeFileSync(join(worktree, ".github", "semantic.yml"), looseWorkflow);
    const integration = new Integration(f.board, f.data), fingerprint = () => integration.review(f.board.getCard(card.id)!).fingerprint;
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint(), f.github, { title: "feat(web,api): add connectable table", body: "Summary" }), /would fail config\/pr-title-policy\.json on origin\/main: Unknown scope "web,api"/);

    // Approve saw an open PR, so it checked no title; the PR closed before Topiary opened one, so it stops.
    closesAfterNextLookup(f);
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint(), f.github), /closed while Topiary was pushing, so no new one was opened with an unchecked title\. topiary\/[\w-]+ is pushed\. Try again/);
    assert.deepEqual(f.prs(), []);
    // The retry finds no open PR, so the title is checked.
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint(), f.github), /title "gh-7803\/t1: Add connectable table" would fail/);
    await integration.openPullRequest(f.board.getCard(card.id)!, fingerprint(), f.github, { title: "feat(web): add connectable table", body: "Summary" });
    assert.equal(f.prs()[0].title, "feat(web): add connectable table");
  } finally { f.cleanup(); }
});

test("github-pr: a kept draft is checked against main's policy as it is now, so Approve works after the policy changes without a new run", async () => {
  const f = fixture();
  try {
    landOnOrigin(f, JSON.stringify({ types: ["feat"] }));
    const card = await reviewed(f, "gh-7803/t1: Add connectable table", "gh-7803/t1");
    const integration = new Integration(f.board, f.data);
    let drafts = 0;
    const readiness = new Readiness(f.board, integration, {
      draft: async (_card, run) => { drafts++; return { title: "feat: add connectable table", body: "Drafted", source: "agent", problem: "", templatePath: null, semantic: readPullRequestRules(run.worktree!).semantic }; },
      sendBack: () => true,
    });
    const first = await readiness.draft(card);
    assert.deepEqual([first.semantic?.types, first.problem], [["feat"], ""]);

    const privateScope = "private-scope-fixture";
    addSecret(privateScope);
    landOnOrigin(f, JSON.stringify({ types: ["fix"], scopes: [privateScope] }));
    const fingerprint = integration.review(f.board.getCard(card.id)!).fingerprint;
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github, first), /Unknown type "feat"; use one of fix/);
    // Reopening the dialog: the kept draft carries the new rules, flags its own title, and accepts a fix title.
    const reopened = await readiness.draft(f.board.getCard(card.id)!);
    assert.equal(drafts, 1, "the kept draft is reused, not redrafted");
    assert.deepEqual(reopened.semantic?.types, ["fix"]);
    assert.deepEqual(reopened.semantic?.scopes, ["[redacted]"]);
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github, { title: `fix(${privateScope}): repair`, body: reopened.body }), (error: Error) => error.message.includes("would fail") && !error.message.includes(privateScope));
    assert.match(reopened.problem, /Unknown type "feat"/);
    assert.equal(semanticTitleProblem("fix: add connectable table", reopened.semantic!), "");

    await integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github, { title: "fix: add connectable table", body: reopened.body });
    assert.equal(f.prs()[0].title, "fix: add connectable table");
    assert.equal(f.board.listRuns(card.id).length, 1, "no new card run");
  } finally { f.cleanup(); }
});
