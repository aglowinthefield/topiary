import assert from "node:assert/strict";
import { test } from "node:test";
import { approveAction } from "../shared/card-state.js";

const files = [{}, {}];
const direct = { integration: "github-pr", mergeMethod: "direct" };
const pr = (prDraft: boolean | null, extra = {}) => ({ prState: "OPEN" as const, prNumber: 7, prDraft, ...extra });
const none = { prState: null, prNumber: null };
const notMerged = /This doesn't merge it\./;

test("Approve is named after what it does to the card's pull request", () => {
  const cases = [
    ["draft that holds the work", pr(true), "same", "Mark PR #7 ready", /out of draft\. It already has this work\. This doesn't merge it\.$/],
    ["open PR without the work", pr(false), "lacks", "Push to PR #7", /^Pushes 2 changed files to the pull request\. This doesn't merge it\.$/],
    ["draft without the work", pr(true), "lacks", "Push to PR #7", /Marks it ready too\./],
    ["ready PR that holds the work", pr(false), "same", "Approve PR #7", /already has this work\. This/],
    ["PR with commits the card lacks", pr(true), "ahead", "Update from PR #7", /pushes nothing\.$/],
    ["unknown draft state, holds the work", pr(null), "same", "Approve PR #7", /ready if it is a draft/],
    ["unknown draft state, lacks the work", pr(null), "lacks", "Push to PR #7", /ready if it is a draft/],
    ["unknown head", pr(true), null, "Approve PR #7", /any reviewed work the pull request doesn't have yet\. Marks it ready too/],
    ["a PR linked by hand", pr(true, { prOverrideUrl: "https://github.com/a/b/pull/7" }), null, "Push card branch", /own branch/],
    ["no open PR", none, null, "Open PR…", /edit its title and description first/],
    ["a closed PR", { ...none, prState: "CLOSED" as const, prNumber: 7 }, null, "Open PR…", /Opens a pull request/],
  ] as const;
  for (const [name, card, pullRequestHead, label, says] of cases) {
    const action = approveAction(direct, card, { files, pullRequestHead });
    assert.equal(action.label, label, name);
    assert.match(action.says, says, name);
  }
});

test("a local board merges, and a run with no changed files is accepted unless its PR is still open", () => {
  const local = approveAction({ integration: "local" }, none, { files: [{}] });
  assert.deepEqual([local.kind, local.label], ["merge", "Merge into local main"]);
  assert.match(local.says, /^Commits 1 changed file, merges into main on this machine/);
  for (const board of [direct, { integration: "local" }]) assert.equal(approveAction(board, none, { files: [] }).label, "Accept report");
  assert.equal(approveAction(direct, { ...none, reviewAction: "accept_findings" }, null).label, "Accept report", "known from the card before its review loads");
  assert.equal(approveAction(direct, pr(true), { files: [], pullRequestHead: "same" }).kind, "none");
});

test("it says nothing merges only where no automatic merge can follow", () => {
  const says = (board: object, card = pr(true)) => approveAction({ integration: "github-pr", ...board }, card, { files, pullRequestHead: "same" }).says;
  assert.match(says({ mergeMethod: "direct" }), notMerged);
  for (const board of [{ mergeMethod: "direct", autoMergeEnabled: true }, { mergeMethod: "trunk" }, { mergeMethod: "mergify" }, { mergeMethod: null }, {}])
    assert.doesNotMatch(says(board), notMerged, JSON.stringify(board));
});
