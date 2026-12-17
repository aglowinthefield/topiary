// Card 45e20de0 on silkcx/silk-remix asked for before/after clips. They were missing, and the agent reviewer handed the
// card to a person instead of sending it back to the implementer, which can record them with its tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewerPrompt } from "../server/auto-review.js";

const card = { title: "Tune spring config", body: "## Acceptance criteria\n- AC1: Attach before/after clips of the animation." };
const rule = /When an acceptance criterion \(or, on a card without them, its stated goal\) requires an artifact the implementer can produce with its own tools \(screenshots, screen recordings or before\/after clips, test runs, logs\) and the work does not include it, that criterion is unmet: answer request_changes asking for the artifact, never needs_human, and cite the criterion that requires it/;

test("a missing artifact the implementer can produce is an unmet criterion sent back, while judging it can stay a person's check", () => {
  const prompt = reviewerPrompt(card, "DIFF");
  assert.match(prompt, rule);
  assert.match(prompt, /cite the criterion that requires it in the change's why\. This is about a deliverable the card requires, not a check the implementer did not report, which you run yourself as above\./);
  assert.match(prompt, /Judging the artifact once captured can stay a check for a person/);
  assert.doesNotMatch(prompt, /only a person can provide \([^)]*screenshots/, "screenshots are not something only a person can provide");
});

test("on a re-review the evidence request cites its criterion or fix-list item in the fields Topiary keeps a change for", () => {
  const prompt = reviewerPrompt(card, "DIFF", { fixList: [] });
  assert.match(prompt, rule);
  assert.match(prompt, /cite the criterion that requires it in the change's "criterion" \(or "fixItem" when a fix-list item asked for it\)\./);
});
