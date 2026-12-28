import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "../server/worker.js";
import { Integration, PushHookError, type CommitHookError } from "../server/integration.js";
import { Readiness } from "../server/readiness.js";
import { AutoReview } from "../server/auto-review.js";
import { GitHub, GitHubSync, detectGithubIntegration } from "../server/github.js";
import { draftPrompt, draftPullRequest, maxDraftSummaryChars, readPullRequestRules, type PullRequestRules } from "../server/pr-draft.js";
import type { Card, Run } from "../server/board.js";
import { semanticTitleProblem } from "../src/pr-title.js";
import { addSecret, addWebhookSecret } from "../server/secrets.js";
import { fixture, type Fixture, git, commitArgs, waitFor, waitForRun, reviewedCard, approve, externalRow } from "./github-pr-fixture.js";

// Drafting and pushing the PR: drafts from the repository's PR rules, refused pushes and gh errors, pre-push hooks and
// readiness at Review, detecting whether a GitHub remote needs PRs, and publishing a card already merged into local main.

// Shaped like a real product repo: amannn/action-semantic-pull-request with types and scopes, and a template with
// Staging QA and Screenshots sections that a separate workflow checks.
const semanticWorkflow = `name: Semantic PR Title
on:
  pull_request:
    types: [opened, edited]
jobs:
  semantic-pr:
    runs-on: ubuntu-latest
    steps:
      - uses: amannn/action-semantic-pull-request@48f256284bd46cdaab1048c3721360e808335d50 # v6
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        with:
          types: |
            feat
            fix
            chore
          # Dependabot's own scopes must be allowed too.
          scopes: |
            web
            api
            deps
      - name: Unrelated
        with:
          scopes: |
            nope
`;

const prTemplate = "Summary\n\n- What changed and why?\n\n## Staging QA\n\n- Action: <action on staging>\n\n## Screenshots / Demos\n\n- Before: <URL>\n- After: <URL>\n";

/** Lands the repository's PR rules on origin/main before the card starts, so its worktree has them. */
function landPullRequestRules(f: Fixture) {
  git(f.upstream, "pull", "-q", "--ff-only", "origin", "main");
  mkdirSync(join(f.upstream, ".github", "workflows"), { recursive: true });
  writeFileSync(join(f.upstream, ".github", "workflows", "semantic-pr.yml"), semanticWorkflow);
  writeFileSync(join(f.upstream, ".github", "PULL_REQUEST_TEMPLATE.md"), prTemplate);
  git(f.upstream, "add", ".github"); git(f.upstream, ...commitArgs, "pr rules"); git(f.upstream, "push", "-q", "origin", "main");
}

/** A tool-free Pi stand-in that records its arguments and replies with one JSON draft. */
function fakeDrafter(f: Fixture, reply: string) {
  const path = join(f.dir, "pi-drafter"), event = (value: unknown) => JSON.stringify(value).replace(/'/g, "'\\''");
  // It keeps its arguments, then the prompt, which Topiary sends on stdin.
  writeFileSync(path, `#!/bin/sh\n{ printf '%s\\n' "$@"; cat; } > "${join(f.dir, "drafter-args")}"\nprintf '%s\\n' '${event({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] } })}' '${event({ type: "agent_settled", aborted: false })}'\n`);
  chmodSync(path, 0o755);
  return { path, args: () => readFileSync(join(f.dir, "drafter-args"), "utf8") };
}

async function draftFor(f: Fixture, cardId: string, piBin: string) {
  const card = f.board.getCard(cardId)!, run = f.board.listRuns(cardId)[0];
  return draftPullRequest({ card, run, worktree: run.worktree!, diff: chars => new Integration(f.board, f.data).draftDiff(card, chars), owner: undefined, folderFiles: async () => null, piBin, models: [] });
}

test("semantic PR rules: read from the workflow step's own types and scopes, and titles are checked against them", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-rules-"));
  try {
    assert.deepEqual(readPullRequestRules(dir), { template: null, semantic: null });
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, ".github", "workflows", "semantic-pr.yml"), semanticWorkflow);
    writeFileSync(join(dir, ".github", "pull_request_template.md"), prTemplate);
    const rules = readPullRequestRules(dir);
    assert.deepEqual(rules.semantic, { types: ["feat", "fix", "chore"], scopes: ["web", "api", "deps"], requireScope: false, source: ".github/workflows/semantic-pr.yml" });
    assert.deepEqual(rules.template, { path: ".github/pull_request_template.md", text: prTemplate });
    const semantic = rules.semantic!;
    assert.equal(semanticTitleProblem("feat(web): add the inbox filter", semantic), "");
    assert.equal(semanticTitleProblem("fix: handle empty lists", semantic), "");
    assert.equal(semanticTitleProblem("feat(web,api)!: drop v1", semantic), "");
    assert.match(semanticTitleProblem("Add feature", semantic), /must look like "type\(scope\): subject/);
    assert.match(semanticTitleProblem("docs(web): readme", semantic), /Unknown type "docs"; use one of feat, fix, chore/);
    assert.match(semanticTitleProblem("feat(mobile): app", semantic), /Unknown scope "mobile"; use one of web, api, deps/);
    assert.match(semanticTitleProblem("feat: x", { ...semantic, requireScope: true }), /scope is required/);
    // Without a types list the action's defaults apply.
    writeFileSync(join(dir, ".github", "workflows", "semantic-pr.yml"), "steps:\n  - uses: amannn/action-semantic-pull-request@v6\n");
    assert.ok(readPullRequestRules(dir).semantic!.types.includes("refactor"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("github-pr: with a PR template and a semantic-PR check, Approve drafts from them, refuses a bad title before pushing, and opens the edited PR", async () => {
  const f = fixture();
  try {
    landPullRequestRules(f);
    const card = await reviewedCard(f, "Add feature");
    const drafter = fakeDrafter(f, JSON.stringify({ title: "feat(web): add feature file", body: "Summary\n\n- Adds feature.txt.\n\n## Staging QA\n\nNo manual step: test fixture\n\n## Screenshots / Demos\n\nNo screenshots: nonvisual fixture file" }));
    const draft = await draftFor(f, card.id, drafter.path);
    assert.equal(draft.source, "agent");
    assert.equal(draft.title, "feat(web): add feature file");
    assert.match(draft.body, /^🛠️ Summary\n[\s\S]*## Staging QA[\s\S]*## Screenshots/, "the coding agent's draft carries its icon");
    assert.equal(draft.problem, "");
    assert.equal(draft.templatePath, ".github/PULL_REQUEST_TEMPLATE.md");
    assert.deepEqual(draft.semantic?.scopes, ["web", "api", "deps"]);
    const args = drafter.args();
    for (const flag of ["--no-tools", "--no-skills", "--no-context-files"]) assert.ok(args.includes(`${flag}\n`), flag);
    assert.match(args, /--thinking\nlow\n/, "one fast turn, no extended thinking");
    assert.match(args, /type one of feat, fix, chore and scope, if any, one of web, api, deps/);
    assert.match(args, /<template>\nSummary[\s\S]*## Staging QA/);
    assert.match(args, /<card-title>\nAdd feature\n<\/card-title>/);
    assert.match(args, /\+feature from/, "the diff is in the prompt");

    // A title that fails the check, from the card or the dialog, is refused before anything is committed or pushed.
    const integration = new Integration(f.board, f.data);
    const fingerprint = integration.review(f.board.getCard(card.id)!).fingerprint;
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github), /title "Add feature" would fail \.github\/workflows\/semantic-pr\.yml: Title must look like/);
    await assert.rejects(integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github, { title: "feat(mobile): x", body: "b" }), /Unknown scope "mobile"/);
    assert.throws(() => git(f.origin, "rev-parse", "--verify", "-q", `refs/heads/topiary/${card.id}`));
    assert.equal(git(join(f.data, "worktrees", card.id), "status", "--porcelain"), "?? feature.txt", "the reviewed work is still uncommitted");

    // The operator's edited draft becomes the PR, with Topiary's footer appended.
    const approved = await integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github, { title: "fix(api): add feature file", body: `${draft.body}\n\nEdited.` });
    assert.equal(approved.prNumber, 100);
    const [pr] = f.prs();
    assert.equal(pr.title, "fix(api): add feature file");
    assert.match(pr.body, /^🛠️ Summary\n\n- Adds feature\.txt\.[\s\S]*No screenshots: nonvisual fixture file\n\nEdited\.\n\n---\n\nOpened by Topiary for card `[\w-]+`\.\n\n<details><summary>Run summary/);

    // An agent failure still gives the operator the template and the reason, and flags the card title.
    const broken = await draftFor(f, card.id, join(f.dir, "no-such-pi"));
    assert.equal(broken.source, "card");
    assert.equal(broken.body, prTemplate.trim(), "a template no agent filled in carries no icon");
    assert.match(broken.problem, /ENOENT[\s\S]*Title must look like/);
    const fenced = await draftFor(f, card.id, fakeDrafter(f, "not json").path);
    assert.match(fenced.problem, /reply was not JSON/);
    // A drafter that reads a skill file first sends a tool-call message before its reply; only the last one is the draft.
    const reading = join(f.dir, "pi-reading"), line = (value: unknown) => JSON.stringify(value).replace(/'/g, "'\\''");
    const reply = JSON.stringify({ title: "feat(web): add feature file", body: "Summary\n\n- Adds feature.txt." });
    writeFileSync(reading, `#!/bin/sh\nprintf '%s\\n' '${line({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "read" }] } })}' '${line({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] } })}' '${line({ type: "agent_settled", aborted: false })}'\n`);
    chmodSync(reading, 0o755);
    const afterRead = await draftFor(f, card.id, reading);
    assert.doesNotMatch(afterRead.problem, /did not finish/);
    assert.equal(afterRead.title, "feat(web): add feature file");
  } finally { f.cleanup(); }
});

test("github-pr: a diff of more than 200 files shows in the viewer and gets a drafted pull request", async () => {
  const f = fixture();
  try {
    landPullRequestRules(f);
    const card = await reviewedCard(f, "Add many files");
    const worktree = join(f.data, "worktrees", card.id);
    for (let i = 0; i < 250; i++) writeFileSync(join(worktree, `generated-${i}.txt`), `line ${i}\n`);
    assert.equal(new Integration(f.board, f.data).review(card).files.filter(file => file.patch !== null).length, 251, "the viewer has no file cap");
    const drafter = fakeDrafter(f, JSON.stringify({ title: "feat(web): add many files", body: "Summary\n\n- Adds files." }));
    const draft = await draftFor(f, card.id, drafter.path);
    assert.equal(draft.problem, "");
    assert.equal(draft.source, "agent");
    const args = drafter.args();
    assert.equal(args.match(/^(feature|generated-\d+)\.txt \(\+1 -0\)$/gm)?.length, 251, "every file is listed");
    assert.match(args, /rest of the patch is not shown/);
  } finally { f.cleanup(); }
});

test("github-pr: with neither a PR template nor a semantic-PR check, the draft is the card text and no agent runs", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f, "Add feature");
    const draft = await draftFor(f, card.id, join(f.dir, "no-such-pi"));
    assert.deepEqual({ ...draft }, { title: "Add feature", body: "Card body text.", source: "card", problem: "", templatePath: null, semantic: null });
    const integration = new Integration(f.board, f.data);
    await integration.openPullRequest(f.board.getCard(card.id)!, integration.review(f.board.getCard(card.id)!).fingerprint, f.github, { title: "Any title at all", body: draft.body });
    const [pr] = f.prs();
    assert.equal(pr.title, "Any title at all");
    assert.match(pr.body, /^Card body text\.\n\n---\n\nOpened by Topiary for card /);
  } finally { f.cleanup(); }
});

test("github-pr: gh errors from creating the PR reach the card verbatim, and the agent never pushed", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f, "bad title");
    writeFileSync(join(f.ghDir, "create-error"), "pull request create failed: GraphQL: Title must match ^(feat|fix): (createPullRequest)\n");
    await assert.rejects(approve(f, card.id), { message: "pull request create failed: GraphQL: Title must match ^(feat|fix): (createPullRequest)" });
    assert.equal(f.board.getCard(card.id)?.status, "review");
    // The prompt still forbids the agent from pushing; only the operator's Approve pushes.
    assert.match(f.board.listRuns(card.id)[0].output + readFileSync(new URL("../server/worker.ts", import.meta.url), "utf8"), /Do not stage, commit, push, create a PR/);
  } finally { f.cleanup(); }
});

test("github-pr: a refused push's hook output goes to the card's next run, which still waits for Approve", async () => {
  const f = fixture();
  const promptFile = join(f.dir, "prompt.txt");
  const fixPi = join(f.dir, "pi-fix");
  writeFileSync(fixPi, `#!/bin/sh\nfor last; do :; done\nprintf '%s' "$last" > "${promptFile}"\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fixPi, 0o755);
  try {
    const card = await reviewedCard(f);
    writeFileSync(join(f.repo, ".git", "hooks", "pre-push"), "#!/bin/sh\necho 'Unused files (1)'\nexit 1\n");
    chmodSync(join(f.repo, ".git", "hooks", "pre-push"), 0o755);
    const error = await approve(f, card.id).catch((e: unknown) => e);
    assert.ok(error instanceof PushHookError);
    f.board.recordPushFailure(card.id, error.sha, error.output);
    assert.equal(f.board.getCiFeedback(card.id)?.source, "push");
    f.board.dropCiFeedback(card.id);
    assert.ok(f.board.getCiFeedback(card.id), "a CI sync does not drop hook output");
    const worker = new Worker(f.board, f.data, fixPi);
    const run = worker.start(f.board.getCard(card.id)!);
    await waitForRun(f.board, run.id);
    assert.equal(f.board.getCard(card.id)!.status, "review");
    const prompt = readFileSync(promptFile, "utf8");
    assert.match(prompt, /pre-push hook refused it/);
    assert.match(prompt, /Unused files \(1\)/);
    assert.match(prompt, /rerun the failing command if the repository allows it locally/i);
    assert.match(prompt, /Do not skip or bypass the hook/);
    assert.doesNotMatch(prompt, /run the checks it runs before you finish|full local verification/);
    assert.doesNotMatch(prompt, /failed CI/);
    assert.equal(f.board.listRuns(card.id)[0].ciFix, 0, "its result is not pushed without Approve");
    assert.equal(f.board.getCiFeedback(card.id), undefined);
  } finally { f.cleanup(); }
});

test("github-pr: a failing pre-push hook's stdout and stderr both reach the error, and push progress records each step and line", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    // Like a real knip pre-push hook: the noise goes to stderr, the actual findings to stdout.
    writeFileSync(join(f.repo, ".git", "hooks", "pre-push"), "#!/bin/sh\necho 'Missing API environment target' >&2\necho 'Unused exports (1)'\necho 'SETTINGS_TAB_IDS  settingsTabs.ts:9:14'\necho 'Failing command: npm run knip:ci' >&2\nexit 1\n");
    chmodSync(join(f.repo, ".git", "hooks", "pre-push"), 0o755);
    const integration = new Integration(f.board, f.data);
    const pending = integration.openPullRequest(f.board.getCard(card.id)!, integration.review(f.board.getCard(card.id)!).fingerprint, f.github);
    assert.equal(integration.pushProgress(card.id)?.finishedAt, null, "progress exists while the push runs");
    // Git passes a pre-push hook's stdout to its own stdout, so the hook's two streams reach Topiary on separate pipes
    // and their lines interleave in whatever order they are read. Each stream's own lines stay in order.
    await assert.rejects(pending, (error: Error) => error instanceof PushHookError && error.message.startsWith("push failed: the repository's pre-push hook refused it.\n\n") && /Unused exports \(1\)\n(?:.*\n)*SETTINGS_TAB_IDS/.test(error.message) && /Missing API environment target/.test(error.message) && /npm run knip:ci/.test(error.message));
    const progress = integration.pushProgress(card.id)!;
    assert.match(progress.step, /^Pushing topiary\//, "the failed step is the push");
    assert.ok(progress.log.includes("SETTINGS_TAB_IDS  settingsTabs.ts:9:14"));
    assert.match(progress.error ?? "", /Unused exports/);
    assert.ok(progress.finishedAt);
    assert.equal(f.prs().length, 0, "no PR without a pushed branch");

    rmSync(join(f.repo, ".git", "hooks", "pre-push"));
    await integration.openPullRequest(f.board.getCard(card.id)!, integration.review(f.board.getCard(card.id)!).fingerprint, f.github);
    assert.equal(integration.pushProgress(card.id)?.step, "Done");
    assert.equal(integration.pushProgress(card.id)?.error, null);
  } finally { f.cleanup(); }
});

test("github-pr: a pre-push hook that prints the Discord webhook and fails leaves it out of push progress and the error", async () => {
  const f = fixture(), token = "push_hook_secret_token_for_the_test", hook = `https://discord.com/api/webhooks/3/${token}`;
  try {
    addWebhookSecret(hook);
    const card = await reviewedCard(f);
    writeFileSync(join(f.repo, ".git", "hooks", "pre-push"), `#!/bin/sh\necho 'Posting to ${hook}' >&2\necho 'token ${token} is set'\nexit 1\n`);
    chmodSync(join(f.repo, ".git", "hooks", "pre-push"), 0o755);
    const integration = new Integration(f.board, f.data);
    const error = await integration.openPullRequest(f.board.getCard(card.id)!, integration.review(f.board.getCard(card.id)!).fingerprint, f.github).catch((e: unknown) => e);
    assert.ok(error instanceof PushHookError);
    const progress = integration.pushProgress(card.id)!;
    assert.ok(progress.log.includes("Posting to [redacted]") && progress.log.includes("token [redacted] is set"), progress.log.join("\n"));
    for (const text of [progress.log.join("\n"), progress.error ?? "", error.message, error.output]) assert.ok(!text.includes(token), text);
    assert.match(progress.error ?? "", /Posting to \[redacted\]/);
  } finally { f.cleanup(); }
});

test("github-pr: a secret a failing pre-push hook prints across the 8,000-character line cut stays hidden", async () => {
  const f = fixture(), secret = "cut_secret_value_for_the_push_test";
  try {
    addSecret(secret);
    const card = await reviewedCard(f);
    // A finished line longer than the cap with the secret across the cut, then an unfinished one the same way.
    writeFileSync(join(f.repo, ".git", "hooks", "pre-push"), `#!/bin/sh\nprintf '%7990s' '' | tr ' ' x\nprintf '${secret.slice(0, 8)}\\033[32m${secret.slice(8)}'\nprintf '%100s\\n' '' | tr ' ' y\nprintf '%7995s' '' | tr ' ' x\nprintf '${secret}'\nexit 1\n`);
    chmodSync(join(f.repo, ".git", "hooks", "pre-push"), 0o755);
    const integration = new Integration(f.board, f.data);
    const error = await integration.openPullRequest(f.board.getCard(card.id)!, integration.review(f.board.getCard(card.id)!).fingerprint, f.github).catch((e: unknown) => e);
    assert.ok(error instanceof PushHookError);
    const progress = integration.pushProgress(card.id)!;
    assert.ok(progress.log.every(line => line.length <= 8000), "a finished line is capped too");
    assert.ok(progress.log[0].endsWith("[redacted]"), "the secret is replaced before the line is cut");
    for (const text of [progress.log.join("\n"), progress.error ?? "", error.message, error.output])
      for (const part of [secret.slice(0, 10), secret.slice(10)]) assert.ok(!text.includes(part), `${part} in ${text.slice(-300)}`);
  } finally { f.cleanup(); }
});

test("github-pr: without gh, or when gh is signed out, the board shows an error and does nothing", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    f.setPrs([{ ...pr, state: "CLOSED" }]);
    const before = git(f.repo, "rev-parse", "main");
    f.landUpstream("later.txt");

    writeFileSync(join(f.ghDir, "auth-fail"), "");
    // The access check passed earlier and is reused, so the first gh call reports the sign-out...
    await f.sync.syncBoard(f.repoBoard.id);
    assert.match(f.board.getBoard(f.repoBoard.id)!.integrationError, /GitHub CLI is not signed in.*not logged into/s);
    // ...and drops the reused check, so the next sync runs gh auth status again.
    await f.sync.syncBoard(f.repoBoard.id);
    assert.match(f.board.getBoard(f.repoBoard.id)!.integrationError, /gh auth status failed.*not logged into/s);
    rmSync(join(f.ghDir, "auth-fail"));

    const missing = new GitHubSync(f.board, f.data, new GitHub(join(f.dir, "no-such-dir", "gh")));
    await missing.syncBoard(f.repoBoard.id);
    assert.match(f.board.getBoard(f.repoBoard.id)!.integrationError, /GitHub CLI unavailable: .*not installed/);
    assert.equal(f.board.getCard(card.id)?.status, "review", "no local fallback: the closed PR was not acted on");
    assert.equal(git(f.repo, "rev-parse", "main"), before, "main was not touched");
    await assert.rejects(new Integration(f.board, f.data).openPullRequest(f.board.getCard(card.id)!, "x".repeat(64), new GitHub(join(f.dir, "no-such-dir", "gh"))), /GitHub CLI unavailable/);

    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.integrationError, "", "a good sync clears the error");
    assert.equal(f.board.getCard(card.id)?.status, "failed");
  } finally { f.cleanup(); }
});

test("GitHub remote: a main that only accepts pull requests makes the board github-pr", async () => {
  const f = fixture(undefined, "default");
  try {
    assert.equal(f.board.getBoard(f.repoBoard.id)!.integration, "local");
    writeFileSync(join(f.ghDir, "rules.json"), JSON.stringify([{ type: "deletion" }, { type: "pull_request", parameters: { required_approving_review_count: 1 } }]));
    let detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true);
    assert.equal(detected?.integration, "github-pr");
    assert.equal(detected?.githubMainProtected, true);
    assert.equal(detected?.integrationChosen, false);
    assert.match(detected!.integrationNote, /acme\/widgets only accepts pull requests \(a ruleset requires a pull request\)\. Topiary switched/);
    assert.deepEqual(f.calls().find(args => args[0] === "api"), ["api", "repos/acme/widgets/rules/branches/main"]);

    // Classic branch protection counts too, on a board whose remote changes to another repository.
    rmSync(join(f.ghDir, "rules.json"));
    writeFileSync(join(f.ghDir, "protection.json"), JSON.stringify({ required_pull_request_reviews: { required_approving_review_count: 1 } }));
    const other = f.board.addRepo(join(f.dir, "other"));
    f.board.setRemoteUrl(other.id, "https://github.com/acme/other");
    detected = await detectGithubIntegration(f.board, other.id, f.github, true);
    assert.equal(detected?.integration, "github-pr");
    assert.match(detected!.integrationNote, /branch protection requires a pull request/);
  } finally { f.cleanup(); }
});

test("GitHub remote: a main that accepts direct pushes stays local", async () => {
  const f = fixture(undefined, "default");
  try {
    // Protection without a pull request requirement still allows pushes.
    writeFileSync(join(f.ghDir, "rules.json"), JSON.stringify([{ type: "non_fast_forward" }]));
    let detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true);
    assert.equal(detected?.integration, "local");
    assert.equal(detected?.githubMainProtected, false);
    assert.match(detected!.integrationNote, /accepts direct pushes/);
    writeFileSync(join(f.ghDir, "protection.json"), JSON.stringify({ required_status_checks: { contexts: ["ci"] } }));
    detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true);
    assert.equal(detected?.integration, "local");
    assert.equal(detected?.githubMainProtected, false);
    // Local Approve works as before.
    const card = await reviewedCard(f);
    const integration = new Integration(f.board, f.data);
    assert.equal((await integration.approve(card, integration.review(card).fingerprint)).status, "done");
  } finally { f.cleanup(); }
});

test("GitHub remote: local Approve on a protected main refuses until the operator chooses local, and that choice is kept", async () => {
  const f = fixture(undefined, "default");
  try {
    writeFileSync(join(f.ghDir, "rules.json"), JSON.stringify([{ type: "merge_queue" }]));
    // The startup check records protection without changing an existing board's mode.
    let detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, false);
    assert.equal(detected?.integration, "local");
    assert.equal(detected?.githubMainProtected, true);
    assert.match(detected!.integrationNote, /a ruleset requires a merge queue\)\. Choose an Integration mode/);
    const card = await reviewedCard(f);
    const integration = new Integration(f.board, f.data);
    const before = git(f.repo, "rev-parse", "main");
    await assert.rejects(integration.approve(card, integration.review(card).fingerprint), /acme\/widgets only accepts pull requests.*Integration.*board's settings/s);
    assert.equal(git(f.repo, "rev-parse", "main"), before, "local main was not touched");

    f.board.setIntegration(f.repoBoard.id, "local");
    assert.equal(f.board.getBoard(f.repoBoard.id)!.integrationChosen, true);
    detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true);
    assert.equal(detected?.integration, "local", "an explicit local choice is never overridden");
    assert.match(detected!.integrationNote, /stays Local merge because you chose it/);
    assert.equal((await integration.approve(card, integration.review(card).fingerprint)).status, "done");
  } finally { f.cleanup(); }
});

test("GitHub remote: when gh is missing, signed out, or GitHub cannot say, the mode stays and settings say why", async () => {
  const f = fixture(undefined, "default");
  try {
    writeFileSync(join(f.ghDir, "rules.json"), JSON.stringify([{ type: "pull_request" }]));
    let detected = await detectGithubIntegration(f.board, f.repoBoard.id, new GitHub(join(f.dir, "no-such-dir", "gh")), true);
    assert.equal(detected?.integration, "local");
    assert.equal(detected?.githubMainProtected, null);
    assert.match(detected!.integrationNote, /Could not check whether main on acme\/widgets requires pull requests.*GitHub CLI unavailable/s);

    writeFileSync(join(f.ghDir, "auth-fail"), "");
    detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true);
    assert.equal(detected?.integration, "local");
    assert.equal(detected?.githubMainProtected, null);
    assert.match(detected!.integrationNote, /gh auth status failed/);
    rmSync(join(f.ghDir, "auth-fail"));

    // Without a ruleset answer and without permission to read branch protection, Topiary cannot tell.
    writeFileSync(join(f.ghDir, "rules.json"), "[]");
    writeFileSync(join(f.ghDir, "protection.json"), "not json");
    detected = await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true);
    assert.equal(detected?.githubMainProtected, null);
    assert.match(detected!.integrationNote, /left as is/);

    // Unknown protection does not block local Approve: behavior is as before the check existed.
    const card = await reviewedCard(f);
    const integration = new Integration(f.board, f.data);
    assert.equal((await integration.approve(card, integration.review(card).fingerprint)).status, "done");
  } finally { f.cleanup(); }
});

test("GitHub remote: changing the remote clears what was detected about the old one", async () => {
  const f = fixture(undefined, "default");
  try {
    writeFileSync(join(f.ghDir, "rules.json"), JSON.stringify([{ type: "pull_request" }]));
    await detectGithubIntegration(f.board, f.repoBoard.id, f.github, false);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.githubMainProtected, true);
    const moved = f.board.setRemoteUrl(f.repoBoard.id, "https://gitlab.com/acme/widgets");
    assert.equal(moved.githubMainProtected, null);
    assert.equal(moved.integrationNote, "");
    assert.equal((await detectGithubIntegration(f.board, f.repoBoard.id, f.github, true))?.githubMainProtected, null, "non-GitHub remotes are not checked");
  } finally { f.cleanup(); }
});

test("publish as PR: a card merged into local main goes back to Review, opens a PR, local main resets on confirmation, and the PR merge makes it Done", async () => {
  const f = fixture();
  try {
    // The board integrated locally when the card was approved: Topiary merged it into local main.
    f.board.setIntegration(f.repoBoard.id, "local");
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id);
    const integration = new Integration(f.board, f.data);
    const delivered: string[] = [];
    integration.onDelivered = kind => { delivered.push(kind); };
    assert.equal((await integration.approve(card, integration.review(card).fingerprint)).status, "done");
    const candidate = git(worktree, "rev-parse", "HEAD");
    const mergedTip = git(f.repo, "rev-parse", "main");
    assert.equal(f.board.getCard(card.id)?.locallyMerged, true);

    // Switched to github-pr: the card is listed, and main cannot be reset while the card exists only locally.
    f.board.setIntegration(f.repoBoard.id, "github-pr");
    let listed = await integration.localMerges(f.repo);
    assert.deepEqual(listed.cards.map(item => [item.card.id, item.candidate, item.commits, item.blocker]), [[card.id, candidate, 1, ""]]);
    assert.equal(listed.main?.tip, mergedTip);
    assert.equal(listed.main?.resettable, false);
    assert.match(listed.main?.reason ?? "", /still merged only into local main; publish it/);
    await assert.rejects(integration.resetLocalMain(f.repo, mergedTip), /still merged only into local main/);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.match(f.board.getBoard(f.repoBoard.id)!.integrationError, /Local main is ahead of origin\/main/);

    // Publish: the approved candidate is pushed to topiary/<id>, a PR opens, the local record is cleared.
    const published = await integration.publishLocalMerge(f.board.getCard(card.id)!, f.github);
    assert.deepEqual(delivered, ["merge", "pr"], "publishing counts the PR it creates");
    assert.equal(published.card.status, "review");
    assert.equal(published.card.prNumber, 100);
    assert.equal(published.card.prState, "OPEN");
    assert.equal(published.card.locallyMerged, false);
    assert.equal(f.board.wasIntegrated(card.id), false);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/topiary/${card.id}`), candidate);
    const [pr] = f.prs();
    assert.equal(pr.title, "Add feature");
    assert.equal(pr.headRefName, `topiary/${card.id}`);
    assert.match(pr.body, /^Card body text\.[\s\S]*Opened by Topiary for card/);
    assert.equal(git(f.repo, "rev-parse", "main"), mergedTip, "publishing does not touch local main");
    assert.deepEqual((await integration.localMerges(f.repo)).cards, [], "a published card is no longer offered");
    await assert.rejects(integration.publishLocalMerge(f.board.getCard(card.id)!, f.github), /Only a Done card/);

    // Local main now holds only the published card merge: it may be reset, but only on confirming its tip.
    assert.equal(published.main?.resettable, true, published.main?.reason);
    assert.equal(published.main?.recoveryBranch, `topiary-recovery/${mergedTip.slice(0, 12)}`);
    await assert.rejects(integration.resetLocalMain(f.repo, "0".repeat(40)), /moved since you confirmed/);
    assert.equal(git(f.repo, "rev-parse", "main"), mergedTip);
    assert.equal(await integration.resetLocalMain(f.repo, mergedTip), null, "nothing left to reset");
    assert.equal(git(f.repo, "rev-parse", "main"), git(f.repo, "rev-parse", "origin/main"));
    assert.equal(git(f.repo, "rev-parse", `topiary-recovery/${mergedTip.slice(0, 12)}`), mergedTip, "the old tip is saved");
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getBoard(f.repoBoard.id)!.integrationError, "", "main is back in step");

    // The PR merges on GitHub: the card is Done through the PR, and main fast-forwards to the merge.
    const merge = f.squashMerge(`topiary/${card.id}`);
    f.setPrs([{ ...pr, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: { oid: merge }, headRefOid: candidate }]);
    await f.sync.syncBoard(f.repoBoard.id);
    const done = f.board.getCard(card.id)!;
    assert.equal(done.status, "done", done.prError ?? "");
    assert.equal(done.prState, "MERGED");
    assert.equal(externalRow(f, card.id)?.mergeCommit, merge);
    assert.equal(git(f.repo, "rev-parse", "main"), merge);
    assert.equal(readFileSync(join(f.repo, "feature.txt"), "utf8"), `feature from ${card.id}\n`);
    assert.equal(existsSync(worktree), false);
  } finally { f.cleanup(); }
});

test("publish as PR: refused on a local board and for a branch carrying other local merges; main with other local commits is not offered a reset", async () => {
  const f = fixture();
  try {
    f.board.setIntegration(f.repoBoard.id, "local");
    const integration = new Integration(f.board, f.data);
    const first = await reviewedCard(f, "First");
    await integration.approve(first, integration.review(first).fingerprint);
    // Started from local main after the first merge, so its branch contains that merge.
    const second = await reviewedCard(f, "Second");
    await integration.approve(second, integration.review(second).fingerprint);
    await assert.rejects(integration.publishLocalMerge(f.board.getCard(first.id)!, f.github), /Switch this board to GitHub pull requests/);

    f.board.setIntegration(f.repoBoard.id, "github-pr");
    const listed = await integration.localMerges(f.repo);
    assert.deepEqual(listed.cards.map(item => item.card.id).sort(), [first.id, second.id].sort());
    assert.match(listed.cards.find(item => item.card.id === second.id)!.blocker, /includes 1 merge commit from local main .*Merge card: First/);
    await assert.rejects(integration.publishLocalMerge(f.board.getCard(second.id)!, f.github), /includes 1 merge commit/);
    assert.equal(f.board.getCard(second.id)?.status, "done", "a refused publish changes nothing");
    assert.equal(f.prs().length, 0);

    await integration.publishLocalMerge(f.board.getCard(first.id)!, f.github);
    let main = (await integration.localMerges(f.repo)).main;
    assert.equal(main?.resettable, false);
    assert.match(main?.reason ?? "", /Second .* still merged only into local main/);

    // A commit on main that is not a Topiary card merge is never reset away.
    writeFileSync(join(f.repo, "mine.txt"), "mine\n"); git(f.repo, "add", "mine.txt"); git(f.repo, ...commitArgs, "operator commit");
    main = (await integration.localMerges(f.repo)).main;
    assert.match(main?.reason ?? "", /\(operator commit\) that is not a Topiary card merge/);
    await assert.rejects(integration.resetLocalMain(f.repo, main!.tip), /not a Topiary card merge/);
    assert.equal(git(f.repo, "log", "-1", "--format=%s", "main"), "operator commit");
  } finally { f.cleanup(); }
});

test("the PR drafter lists the files that fit and counts the rest, and marks a cut patch", () => {
  const files = Array.from({ length: 2000 }, (_, i) => `src/file-${i}.ts (+1 -0)`);
  const prompt = draftPrompt({ title: "t", body: "b" } as Card, { output: "" } as Run, { template: null, semantic: null } as PullRequestRules, { files, patch: "diff --git a/x b/x", truncated: true });
  assert.match(prompt, /<diff-summary>\nsrc\/file-0\.ts \(\+1 -0\)\n/);
  const shown = prompt.match(/src\/file-\d+\.ts/g)!.length;
  assert.match(prompt, new RegExp(`… and ${2000 - shown} more files\n</diff-summary>`));
  assert.match(prompt, /rest of the patch is not shown/);
  assert.ok(prompt.length < maxDraftSummaryChars + 4000);
});

test("github-pr: Git refusing a push because origin moved during it overwrites nothing and is not retried", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    const worktree = join(f.data, "worktrees", card.id), branch = `topiary/${card.id}`;
    // A pre-push hook that, once, lands another commit on the PR branch after Topiary's fetch and before its push.
    const hooks = join(f.repo, ".git", "hooks"), marker = join(f.dir, "raced");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-push"), `#!/bin/sh\n[ -e "${marker}" ] && exit 0\ntouch "${marker}"\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\ncd "${f.upstream}" || exit 1\ngit checkout -q -B race main && echo race > race.txt && git add race.txt && git -c user.name=t -c user.email=t@t commit -q -m "raced" && git push -q origin "HEAD:refs/heads/${branch}"\n`);
    chmodSync(join(hooks, "pre-push"), 0o755);
    await assert.rejects(approve(f, card.id), new RegExp(`${branch} on origin changed while Topiary was pushing.*nothing was overwritten`, "s"));
    const raced = git(f.upstream, "rev-parse", "race");
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), raced, "the concurrent commit survives");
    assert.equal(git(worktree, "status", "--porcelain"), "");
    assert.equal(f.prs().length, 0, "no PR opened for a push that did not happen");
  } finally { f.cleanup(); }
});

/** A Done card merged into local main (board since switched to github-pr), whose topiary/<id> on origin then moved. */
async function locallyMergedCard(f: Fixture, remoteFile: string, remoteContent: string) {
  f.board.setIntegration(f.repoBoard.id, "local");
  const card = await reviewedCard(f);
  const integration = new Integration(f.board, f.data);
  await integration.approve(card, integration.review(card).fingerprint);
  const candidate = git(join(f.data, "worktrees", card.id), "rev-parse", "HEAD");
  f.board.setIntegration(f.repoBoard.id, "github-pr");
  const branch = `topiary/${card.id}`;
  git(f.upstream, "fetch", "-q", "origin", "main");
  git(f.upstream, "checkout", "-q", "-B", branch, "origin/main");
  writeFileSync(join(f.upstream, remoteFile), remoteContent); git(f.upstream, "add", remoteFile); git(f.upstream, ...commitArgs, "someone else's work");
  git(f.upstream, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  const theirs = git(f.upstream, "rev-parse", "HEAD");
  git(f.upstream, "checkout", "-q", "main");
  return { card, candidate, branch, theirs, integration };
}

test("publish as PR: a diverged topiary/<id> on origin is merged with the approved commit, both kept, and pushed as a fast-forward", async () => {
  const f = fixture();
  try {
    const { card, candidate, branch, theirs, integration } = await locallyMergedCard(f, "remote.txt", "remote\n");
    const published = await integration.publishLocalMerge(f.board.getCard(card.id)!, f.github);
    assert.equal(published.card.status, "review");
    const pushed = git(f.origin, "rev-parse", `refs/heads/${branch}`);
    assert.equal(git(f.origin, "rev-parse", `${pushed}^1`), candidate);
    assert.equal(git(f.origin, "rev-parse", `${pushed}^2`), theirs, "origin's commit is kept");
    assert.equal(git(f.repo, "worktree", "list", "--porcelain").includes("topiary-publish-merge"), false, "the scratch worktree is gone");
  } finally { f.cleanup(); }
});

test("publish as PR: a conflicting diverged topiary/<id> stops with nothing pushed or changed", async () => {
  const f = fixture();
  try {
    const { card, branch, theirs, integration } = await locallyMergedCard(f, "feature.txt", "conflicting\n");
    await assert.rejects(integration.publishLocalMerge(f.board.getCard(card.id)!, f.github), /conflicts in feature\.txt\. Topiary aborted the merge and changed nothing; nothing was pushed/);
    assert.equal(git(f.origin, "rev-parse", `refs/heads/${branch}`), theirs);
    assert.equal(f.board.getCard(card.id)?.locallyMerged, true, "the card is still offered for publishing");
    assert.equal(git(f.repo, "worktree", "list", "--porcelain").includes("topiary-publish-merge"), false);
  } finally { f.cleanup(); }
});

test("github-pr: an agent-drafted pull request opened without a person carries the Creator's icon once, however often its draft is read", async () => {
  const f = fixture();
  try {
    landPullRequestRules(f);
    const card = await reviewedCard(f, "Add feature"), integration = new Integration(f.board, f.data);
    // The drafter already opened its body with the icon, and the stored draft is read again for the push.
    const drafter = fakeDrafter(f, JSON.stringify({ title: "feat(web): add feature file", body: "🛠️ Summary\n\n- Adds feature.txt." }));
    const readiness = new Readiness(f.board, integration, {
      draft: (current, run) => draftPullRequest({ card: current, run, worktree: run.worktree!, diff: chars => integration.draftDiff(current, chars), owner: undefined, folderFiles: async () => null, piBin: drafter.path, models: [] }),
      sendBack: () => false,
    });
    assert.equal((await readiness.draft(card)).body, "🛠️ Summary\n\n- Adds feature.txt.");
    const fingerprint = integration.reviewFingerprint(card);
    await integration.openPullRequest(f.board.getCard(card.id)!, fingerprint, f.github, await readiness.draft(card), "auto-pull-request");
    assert.match(f.prs()[0].body, /^🛠️ Summary\n\n- Adds feature\.txt\.\n\n---\n\nOpened by Topiary/);
  } finally { f.cleanup(); }
});

test("github-pr readiness: an automatic push to an open pull request needs no draft, so a title the policy refuses cannot hold it", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f, "gh-6903/t1: Add a centroid");
    const { readiness, drafts } = readinessFor(f);
    f.board.recordPullRequest(card.id, { number: 7, url: "https://github.com/acme/widgets/pull/7", state: "OPEN" });
    assert.deepEqual(await readiness.pushDraft(f.board.getCard(card.id)!), { title: card.title, body: card.body, problem: "" });
    assert.deepEqual(drafts, [], "no drafter ran");
    f.board.recordPullRequest(card.id, { number: 7, url: "https://github.com/acme/widgets/pull/7", state: "CLOSED" });
    assert.equal((await readiness.pushDraft(f.board.getCard(card.id)!)).title, "feat: add feature", "a new pull request is drafted");
    assert.deepEqual(drafts, [card.id]);
  } finally { f.cleanup(); }
});

/** Readiness wired like the server: a counting stand-in for the Pi drafter, and send-backs recorded instead of started. */
function readinessFor(f: Fixture, integration = new Integration(f.board, f.data)) {
  const drafts: string[] = [], sentBack: (PushHookError | CommitHookError)[] = [];
  const readiness = new Readiness(f.board, integration, {
    draft: async (card) => { drafts.push(card.id); return { title: "feat: add feature", body: "Drafted at Review", source: "agent", problem: "", templatePath: null, semantic: null }; },
    sendBack: (_card, error) => { sentBack.push(error); return true; },
  });
  return { integration, readiness, drafts, sentBack };
}

/** A pre-push hook that appends one line per run to `log`, with the stdin Git gave it, and exits `code`. */
function prePushHook(f: Fixture, log: string, code = 0) {
  const hook = join(f.repo, ".git", "hooks", "pre-push");
  writeFileSync(hook, `#!/bin/sh\nprintf 'ran %s\\n' "$(cat)" >> "${log}"\necho 'Unused files (1)'\nexit ${code}\n`);
  chmodSync(hook, 0o755);
}

const hookRuns = (log: string) => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];

test("github-pr readiness: at Review Topiary drafts the PR and runs the hooks, so Approve pushes without running them again", async () => {
  const f = fixture();
  try {
    const log = join(f.dir, "hook.log");
    prePushHook(f, log);
    const card = await reviewedCard(f);
    const { integration, readiness, drafts } = readinessFor(f);
    const before = integration.reviewFingerprint(card);
    readiness.prepare(card);
    readiness.prepare(card);
    const worktree = f.board.listRuns(card.id)[0].worktree!;
    await waitFor(() => readiness.status(card.id).hooks?.state === "passed");
    const candidate = git(worktree, "rev-parse", "HEAD");
    assert.equal(git(worktree, "status", "--porcelain"), "", "the work is committed on the card branch");
    assert.equal(readiness.status(card.id).hooks?.candidate, candidate);
    assert.equal(hookRuns(log).length, 1, "the hook ran once, for both prepare calls");
    assert.match(hookRuns(log)[0], new RegExp(`refs/heads/topiary/${card.id}`), "the dry run hands the hook the real push's refs");
    assert.throws(() => git(f.repo, "ls-remote", "--exit-code", "origin", `refs/heads/topiary/${card.id}`), "the dry run pushed nothing");
    assert.equal(integration.reviewFingerprint(card), before, "committing does not make the diff under review stale");
    assert.equal(drafts.length, 1);
    assert.equal((await readiness.draft(card)).body, "Drafted at Review");
    assert.equal(drafts.length, 1, "the dialog gets the stored draft");

    const opened = await integration.openPullRequest(f.board.getCard(card.id)!, before, f.github, await readiness.draft(card), "operator", () => readiness.passedCommit(card.id));
    assert.equal(opened.prState, "OPEN");
    assert.equal(hookRuns(log).length, 1, "Approve skipped the hook that already passed on this commit");
    assert.match(integration.pushProgress(card.id)!.step, /Done/);
    assert.equal(git(f.repo, "ls-remote", "origin", `refs/heads/topiary/${card.id}`).split("\t")[0], candidate);
  } finally { f.cleanup(); }
});

test("readiness lists PR drafts while their agents write them, and a draft waiting for a slot as queued until it gets one", async () => {
  const f = fixture();
  try {
    const cards = [await reviewedCard(f, "One"), await reviewedCard(f, "Two"), await reviewedCard(f, "Three")];
    const releases = new Map<string, () => void>();
    const readiness = new Readiness(f.board, new Integration(f.board, f.data), {
      draft: async (card, _run, onProgress) => {
        onProgress("Model is thinking");
        await new Promise<void>(resolve => releases.set(card.id, resolve));
        return { title: "feat: add feature", body: "Drafted", source: "agent", problem: "", templatePath: null, semantic: null };
      },
      sendBack: () => true,
    });
    const state = () => new Map(readiness.drafts().map(item => [item.cardId, item.since === null ? "queued" : item.step]));
    assert.deepEqual(readiness.drafts(), []);
    const drafts = cards.map(card => readiness.draft(card));
    // Two drafting slots: the third draft waits for one.
    await waitFor(() => releases.size === 2);
    assert.deepEqual(state(), new Map([[cards[0].id, "Model is thinking"], [cards[1].id, "Model is thinking"], [cards[2].id, "queued"]]));
    // A new attempt drops the card's job (the server calls cancel when a run starts), but its draft still holds or
    // waits for a slot, so it stays listed until its promise settles.
    readiness.cancel(cards[0].id);
    readiness.cancel(cards[2].id);
    assert.deepEqual(state(), new Map([[cards[0].id, "Model is thinking"], [cards[1].id, "Model is thinking"], [cards[2].id, "queued"]]), "a rerun during drafting keeps both drafts listed");
    releases.get(cards[0].id)!();
    await drafts[0];
    // The replaced draft that waited takes the free slot, then stops before its agent starts, and leaves the list.
    await assert.rejects(drafts[2], /newer attempt replaced/);
    assert.equal(releases.has(cards[2].id), false, "the replaced draft never started its agent");
    assert.deepEqual(state(), new Map([[cards[1].id, "Model is thinking"]]));
    assert.ok(readiness.drafts().every(item => typeof item.since === "number"));
    releases.get(cards[1].id)!();
    await drafts[1];
    assert.deepEqual(readiness.drafts(), [], "finished drafts are no longer listed");
  } finally { f.cleanup(); }
});

test("an agent-approved review leaves the running work when its reviewer exits, and its PR draft takes over", async () => {
  const f = fixture();
  const release = join(f.dir, "release"), piBin = join(f.dir, "fake-reviewer");
  const settled = [
    JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"verdict":"approve","reason":"Looks right"}' }] } }),
    JSON.stringify({ type: "agent_settled", aborted: false }),
  ].join("\n");
  // The fake reviewer calls one tool, then waits to be released before its verdict.
  writeFileSync(piBin, `#!/bin/sh\necho '{"type":"tool_execution_start","toolCallId":"a","toolName":"read"}'\nwhile [ ! -f '${release}' ]; do sleep 0.05; done\ncat <<'EVENTS'\n${settled}\nEVENTS\n`);
  chmodSync(piBin, 0o755);
  try {
    const enabledAt = f.board.setAutoReview(f.repoBoard.id, true).autoReviewEnabledAt!;
    while (new Date().toISOString() <= enabledAt) { /* The run must finish after auto-review was enabled. */ }
    const card = await reviewedCard(f);
    let finishDraft!: () => void;
    const integration = new Integration(f.board, f.data);
    const readiness = new Readiness(f.board, integration, {
      draft: async () => {
        await new Promise<void>(resolve => { finishDraft = resolve; });
        return { title: "feat: add feature", body: "Drafted", source: "agent", problem: "", templatePath: null, semantic: null };
      },
      sendBack: () => true,
    });
    // Like the server: an approval drafts the PR, then pushes; the push is left out here.
    const auto = new AutoReview(f.board, integration, piBin, undefined, async current => { await readiness.draft(current); return f.board.getCard(current.id)!; });
    const ticking = auto.tick();
    await waitFor(() => auto.inProgress[0]?.tool === "read");
    assert.deepEqual(auto.inProgress.map(item => item.cardId), [card.id]);
    assert.deepEqual(readiness.drafts(), []);
    writeFileSync(release, "");
    await waitFor(() => readiness.drafts().length === 1);
    assert.deepEqual(auto.inProgress, [], "the review is not listed while its job drafts the PR");
    assert.equal(auto.activeCount, 1, "the review still holds its slot");
    assert.equal(readiness.drafts()[0].cardId, card.id);
    finishDraft();
    await ticking;
    assert.deepEqual([auto.inProgress, readiness.drafts(), auto.activeCount], [[], [], 0]);
  } finally { f.cleanup(); }
});

test("github-pr readiness: work that changed after the check runs the hook again on Approve", async () => {
  const f = fixture();
  try {
    const log = join(f.dir, "hook.log");
    prePushHook(f, log);
    const card = await reviewedCard(f);
    const { integration, readiness } = readinessFor(f);
    readiness.prepare(card);
    await waitFor(() => readiness.status(card.id).hooks?.state === "passed");
    writeFileSync(join(f.board.listRuns(card.id)[0].worktree!, "later.txt"), "edited by hand\n");
    await integration.openPullRequest(f.board.getCard(card.id)!, integration.reviewFingerprint(card), f.github, undefined, "operator", () => readiness.passedCommit(card.id));
    assert.equal(hookRuns(log).length, 2, "a new commit goes through the hook");
  } finally { f.cleanup(); }
});

test("github-pr readiness: a hook refused at Review is sent back, two attempts in a row at most", async () => {
  const f = fixture();
  try {
    prePushHook(f, join(f.dir, "hook.log"), 1);
    const card = await reviewedCard(f);
    const sentBack: (PushHookError | CommitHookError)[] = [];
    const worker = new Worker(f.board, f.data, f.fakePi);
    const readiness = new Readiness(f.board, new Integration(f.board, f.data), {
      draft: async () => { throw new Error("No draft needed"); },
      sendBack: (_card, error, op) => {
        sentBack.push(error);
        return worker.finishHookFailure(op, { source: "push", sha: "sha" in error ? error.sha : "", output: error.output });
      },
    });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const checked = f.board.listRuns(card.id)[0];
      readiness.prepare(f.board.getCard(card.id)!);
      await Promise.resolve(); // Let the scheduled check take its slot before Approve asks for its result.
      await readiness.passedCommit(card.id);
      assert.equal(JSON.parse(f.board.getReadiness(checked.id) ?? "{}").hooks?.sentBack, attempt <= 2, `attempt ${attempt}`);
      await waitForRun(f.board, f.board.listRuns(card.id)[0].id);
    }
    assert.equal(sentBack.length, 2);
    assert.match(sentBack[0].output, /Unused files \(1\)/);
    assert.ok(f.board.listCardEvents(card.id).some(event => /hook send-back limit was reached/.test(event.reason)));
    assert.equal(await readiness.passedCommit(card.id), null, "Approve runs the hook itself");
  } finally { f.cleanup(); }
});

test("github-pr readiness: a commit hook refused at Review starts a run with its output, two attempts in a row at most", async () => {
  const f = fixture();
  const promptFile = join(f.dir, "prompt.txt"), fixPi = join(f.dir, "pi-fix");
  // Records the prompt and changes nothing, so the work stays uncommitted and the hook refuses it again.
  writeFileSync(fixPi, `#!/bin/sh\nfor last; do :; done\nprintf '%s' "$last" > "${promptFile}"\nprintf '%s\\n' '{"type":"agent_settled","aborted":false}'\n`);
  chmodSync(fixPi, 0o755);
  try {
    const hook = join(f.repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho 'lint: 2 problems in feature.txt'\nexit 1\n");
    chmodSync(hook, 0o755);
    const card = await reviewedCard(f);
    const worker = new Worker(f.board, f.data, fixPi);
    const sentBack: Error[] = [];
    // Sends back as the server does, so each refusal starts the agent's next run.
    const readiness = new Readiness(f.board, new Integration(f.board, f.data), {
      draft: async () => ({ title: "feat: add feature", body: "Drafted", source: "agent", problem: "", templatePath: null, semantic: null }),
      sendBack: (_current, error, op) => { sentBack.push(error); return worker.finishHookFailure(op, { source: "commit", sha: "", output: error.output }); },
    });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const runs = f.board.listRuns(card.id).length;
      readiness.prepare(f.board.getCard(card.id)!);
      await Promise.resolve(); // Let the scheduled check take its slot before Approve asks for its result.
      await readiness.passedCommit(card.id);
      if (attempt <= 2) {
        assert.equal(f.board.listRuns(card.id).length, runs + 1);
        await waitForRun(f.board, f.board.listRuns(card.id)[0].id);
        assert.equal(sentBack.length, attempt);
        assert.equal(JSON.parse(f.board.getReadiness(f.board.listRuns(card.id)[1].id) ?? "{}").hooks?.hook, "commit");
        const prompt = readFileSync(promptFile, "utf8");
        assert.match(prompt, /pre-commit or commit-msg hook refused the commit/, `attempt ${attempt}`);
        assert.match(prompt, /lint: 2 problems in feature\.txt/);
        assert.doesNotMatch(prompt, /pre-push hook refused it/, "a refused commit has no SHA to name");
        assert.equal(f.board.getCiFeedback(card.id), undefined, "the output is handed over once");
      } else {
        assert.equal(readiness.status(card.id).hooks?.state, "failed");
        assert.equal(readiness.status(card.id).hooks?.sentBack, false);
      }
    }
    assert.equal(sentBack.length, 2, "the third refusal in a row is left for a person");
    assert.equal(f.board.listRuns(card.id).length, 3);
    assert.ok(f.board.listCardEvents(card.id).some(event => /commit hook refused again; the hook send-back limit was reached/.test(event.reason)));
    assert.equal(await readiness.passedCommit(card.id), null, "Approve runs the hooks itself");
  } finally { f.cleanup(); }
});

test("github-pr readiness: a new attempt stops a running hook check and its child processes", async () => {
  const f = fixture();
  try {
    const started = join(f.dir, "started"), pidFile = join(f.dir, "hook.pid");
    const hook = join(f.repo, ".git", "hooks", "pre-push");
    // The hook's own child (sleep) must die too, or a killed check would leave a test suite running.
    writeFileSync(hook, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\ntouch "${started}"\nwait\n`);
    chmodSync(hook, 0o755);
    const card = await reviewedCard(f);
    const { readiness } = readinessFor(f);
    readiness.prepare(card);
    await waitFor(() => existsSync(started));
    const pid = Number(readFileSync(pidFile, "utf8"));
    readiness.cancel(card.id);
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    assert.equal(JSON.parse(f.board.getReadiness(f.board.listRuns(card.id)[0].id) ?? "{}").hooks, undefined, "no hook result is stored for a cancelled check");
  } finally { f.cleanup(); }
});

for (const mode of ["auto-review", "automatic pull requests"] as const) {
  test(`github-pr readiness: with ${mode} on, which push at Review themselves, nothing is prepared`, async () => {
    const f = fixture();
    try {
      if (mode === "auto-review") f.board.setAutoReview(f.repoBoard.id, true);
      else f.board.setAutoPullRequest(f.repoBoard.id, true);
      const card = await reviewedCard(f);
      const { readiness, drafts } = readinessFor(f);
      readiness.prepare(card);
      // A started check shows as queued at once, so this would catch one that would race their push.
      assert.equal(readiness.status(card.id).hooks, null);
      assert.equal(drafts.length, 0, "they draft on demand instead");
    } finally { f.cleanup(); }
  });
}
