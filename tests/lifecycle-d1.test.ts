// d1 of docs/lifecycle.md: the old writers no longer repeat a row's guard, so each refusal below comes from the row in
// server/lifecycle.ts alone, in the words the writer used to give itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-d1-"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  const board = new Board(join(dir, "board.sqlite"));
  const repoBoard = board.addRepo(repo, false);
  return { repo, board, repoBoard, close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("d1 L66: a PR link waits out a merge in progress or one sync has not settled, and a refused link changes nothing", () => {
  const f = fixture();
  try {
    const url = "https://github.com/acme/widgets/pull/5";
    const card = f.board.createCard({ repo: f.repo, title: "Linked", body: "" });
    assert.equal(f.board.beginAutoMerge(card.id), true);
    assert.throws(() => f.board.setPullRequestOverride(card.id, url), /^Error: Wait for the pull request merge to finish$/);
    f.board.endAutoMerge(card.id);
    f.board.sqlite.prepare("UPDATE cards SET prNumber=4, prUrl='https://github.com/acme/widgets/pull/4', prState='MERGED' WHERE id=?").run(card.id);
    assert.equal(f.board.lifecycle.facts(card.id)?.mergeUnsettled, true);
    assert.throws(() => f.board.setPullRequestOverride(card.id, url), /^Error: Wait for the pull request merge to finish$/);
    assert.deepEqual([f.board.getCard(card.id)!.prOverrideUrl, f.board.getCard(card.id)!.prNumber], [null, 4]);
  } finally { f.close(); }
});

test("d1 L72: the publish start refuses a local board, a card that is not Done and a linked card, before any Git or GitHub call", () => {
  const f = fixture();
  try {
    const card = f.board.createCard({ repo: f.repo, title: "Published", body: "" });
    const begin = () => f.board.lifecycle.begin(card.id, "publish");
    assert.throws(begin, /Switch this board to GitHub pull requests before publishing a card as a pull request/);
    f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/acme/widgets");
    f.board.setIntegration(f.repoBoard.id, "github-pr");
    assert.throws(begin, /Only a Done card that was merged into local main can be published as a pull request/);
    f.board.setPullRequestOverride(card.id, "https://github.com/acme/widgets/pull/55");
    f.board.setStatus(card.id, "done");
    assert.throws(begin, /linked to https:\/\/github\.com\/acme\/widgets\/pull\/55\..*clear the link first/);
    assert.equal(f.board.lifecycle.holdKind(card.id), null, "a refused start takes no slot");
  } finally { f.close(); }
});
