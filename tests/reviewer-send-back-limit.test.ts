import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Board } from "../server/board.js";
import { boardSettings } from "../server/schemas.js";
import { atSendBackLimit, reviewerSendBackLimit, sendBackText } from "../shared/card-state.js";
import type { Finding } from "../shared/findings.js";

const change: Finding = { severity: "major", category: "bug", title: "Broken", why: "It breaks.", fix: "fix", path: "a.ts" };

test("each board sets its reviewer send-back limit, 10 unless changed, and a card is out of send-backs at its board's limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-send-backs-"));
  const board = new Board(join(dir, "board.sqlite"));
  try {
    const repoBoard = board.addRepo(dir);
    assert.equal(repoBoard.reviewerSendBackLimit, 10);
    assert.equal(reviewerSendBackLimit.default, 10);
    const card = board.createCard({ title: "Send me back", body: "", repo: dir });
    board.setStatus(card.id, "ready");
    const sendBack = () => {
      const run = board.claim(card.id);
      board.finish(run.id, "review");
      board.beginAutoReview(card.id, run.id);
      board.finishAutoReview(run.id, "needs_human", "Sent back to the implementer: fix it", "f".repeat(64), [change]);
    };
    sendBack();
    sendBack();
    assert.equal(board.outOfReviewerSendBacks(card.id), false, "2 send-backs no longer hand the card to a person");
    assert.equal(board.getCard(card.id)!.reviewerSendBackLimit, 10);
    assert.equal(sendBackText(board.getCard(card.id)!), "Sent back 2/10");

    assert.equal(board.setReviewerSendBackLimit(repoBoard.id, 2).reviewerSendBackLimit, 2);
    assert.equal(board.outOfReviewerSendBacks(card.id), true);
    assert.equal(atSendBackLimit(board.getCard(card.id)!), true);
    assert.equal(board.listBoards()[0].reviewerSendBackLimit, 2);

    assert.equal(board.setReviewerSendBackLimit(repoBoard.id, 0).reviewerSendBackLimit, 0);
    const fresh = board.createCard({ title: "Never sent back", body: "", repo: dir });
    assert.equal(board.outOfReviewerSendBacks(fresh.id), true, "0 sends every request for changes to a person");
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("the settings route takes a whole number from 0 to 99, on its own", () => {
  assert.equal(boardSettings.safeParse({ reviewerSendBackLimit: 0 }).success, true);
  assert.equal(boardSettings.safeParse({ reviewerSendBackLimit: 99 }).success, true);
  for (const bad of [-1, 100, 2.5, "3", null])
    assert.equal(boardSettings.safeParse({ reviewerSendBackLimit: bad }).success, false, `refuses ${JSON.stringify(bad)}`);
  const mixed = boardSettings.safeParse({ reviewerSendBackLimit: 3, staleReviewDays: 3 });
  assert.equal(mixed.success, false);
});
