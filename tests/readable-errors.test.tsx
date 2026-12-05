import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Board } from "../server/board.js";
import { adviseOnFirstLine } from "../server/failure-summary.js";
import { ErrorMessage } from "../src/error-message.js";

const hookOutput = [
  ...Array.from({ length: 400 }, (_, i) => `✔ passing test ${i} (0.1ms)`),
  "✖ the failing check (3ms)",
  "error: failed to push some refs",
].join("\n");

test("an error's output keeps its line breaks, under its first line", () => {
  const html = renderToStaticMarkup(createElement(ErrorMessage, { error: "push failed: the hook refused it.\n\n✔ one\n✖ two" }));
  assert.match(html, /^<p>push failed: the hook refused it\.<\/p><pre [^>]*>✔ one\n✖ two<\/pre>$/);
  assert.equal(renderToStaticMarkup(createElement(ErrorMessage, { error: "GitHub CLI unavailable" })), "<p>GitHub CLI unavailable</p>");
});

test("a long pull request error keeps its first line, its advice and the end of the hook's output", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-readable-errors-"));
  const board = new Board(join(dir, "board.sqlite"));
  try {
    board.addRepo(dir);
    const card = board.createCard({ repo: dir, title: "t", body: "b" });
    const message = `Topiary could not open the pull request automatically: push failed: the repository's pre-push hook refused it.\n\n${hookOutput}`;
    board.recordPullRequestError(card.id, adviseOnFirstLine(message, "Review it and Approve to open it yourself."));
    const stored = board.getCard(card.id)!.prError!;
    assert.ok(stored.length <= 4000);
    assert.equal(stored.split("\n")[0], "Topiary could not open the pull request automatically: push failed: the repository's pre-push hook refused it. Review it and Approve to open it yourself.");
    assert.match(stored, /✖ the failing check \(3ms\)\nerror: failed to push some refs$/);
  } finally {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
