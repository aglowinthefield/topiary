import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Board } from "../server/board.js";
import { startServer } from "./server.js";

const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

test("the accept-findings route refuses changed files or an open pull request, and Close still ends the card", async () => {
  const home = mkdtempSync(join(tmpdir(), "topiary-accept-open-pr-")), repo = join(home, "repo"), data = join(home, "data");
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial");
  // GitHub is unreachable here, so the server's sync leaves these pull request rows as seeded.
  const bin = join(home, "bin");
  mkdirSync(bin); writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n"); chmodSync(join(bin, "gh"), 0o755);
  const seed = new Board(join(data, "topiary.sqlite")), repoBoard = seed.addRepo(repo);
  seed.setAutoReview(repoBoard.id, false);
  seed.setRemoteUrl(repoBoard.id, "https://github.com/acme/widgets");
  seed.setIntegration(repoBoard.id, "github-pr");
  const reviewed = (title: string, { change, pr }: { change: boolean; pr?: number }) => {
    const { id } = seed.createCard({ repo, title, body: "" });
    seed.setStatus(id, "ready");
    const run = seed.claim(id), worktree = join(data, "worktrees", id);
    git(repo, "worktree", "add", "-qb", `topiary/${id}`, worktree, "HEAD");
    seed.attach(run.id, process.pid, worktree);
    if (change) writeFileSync(join(worktree, "feature.txt"), "feature\n");
    seed.finish(run.id, "review");
    seed.recordChangedFiles(run.id, change ? 1 : 0);
    if (pr) {
      seed.recordPullRequest(id, { number: pr, url: `https://github.com/acme/widgets/pull/${pr}`, state: "OPEN" });
      seed.recordPullRequestPush(id, run.id, "pushed-commit");
    }
    return id;
  };
  const changedOpen = reviewed("Changed, PR open", { change: true, pr: 7 });
  const unchangedOpen = reviewed("Unchanged, PR open", { change: false, pr: 8 });
  const changed = reviewed("Changed, no PR", { change: true });
  const unchanged = reviewed("Unchanged, no PR", { change: false });
  seed.close();

  const { child, url } = await startServer({ HOME: home, USERPROFILE: home, TOPIARY_DATA_DIR: data, TOPIARY_WT_BIN: join(home, "no-wt"), PATH: `${bin}${delimiter}${process.env.PATH}` });
  try {
    const request = async (id: string, path: string, input?: unknown) => {
      const response = await fetch(`${url}/api/boards/${repoBoard.id}/cards/${id}/${path}`, input === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
      return { status: response.status, data: await response.json() };
    };
    const accept = async (id: string) => request(id, "accept-findings", { fingerprint: (await request(id, "review")).data.fingerprint });
    const openPr = /pull request is still open.*Close without merging/;
    for (const [id, refusal] of [[changedOpen, openPr], [unchangedOpen, openPr], [changed, /run changed files.*Close without merging/]] as const) {
      const refused = await accept(id);
      assert.equal(refused.status, 400, JSON.stringify(refused.data));
      assert.match(refused.data.error, refusal);
    }
    assert.equal((await accept(unchanged)).data.status, "done");

    const closed = await request(changedOpen, "close", {});
    assert.equal(closed.data.status, "done", "the refused card was still in Review, and Close ends it");
    assert.equal(closed.data.prState, "OPEN");
    assert.ok(existsSync(join(data, "worktrees", changedOpen, "feature.txt")), "its work stays");
  } finally {
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.kill("SIGKILL"); await exited;
    rmSync(home, { recursive: true, force: true });
  }
});
