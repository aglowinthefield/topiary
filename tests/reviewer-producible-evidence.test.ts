// Card 45e20de0 on silkcx/silk-remix asked for before/after clips. They were missing, and the agent reviewer handed the
// card to a person instead of sending it back to the implementer, which can record them with its tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewerPrompt } from "../server/auto-review.js";

test("missing evidence the implementer can produce is a send-back, while judging captured evidence can stay a person's check", () => {
  const prompt = reviewerPrompt({ title: "Tune spring config", body: "Attach before/after clips of the animation." }, "DIFF");
  assert.match(prompt, /requires an artifact or evidence the implementer can produce with its own tools \(screenshots, screen recordings or before\/after clips, test runs, logs\) and it is missing, that is request_changes asking for it, citing what in the card requires it, never needs_human/);
  assert.match(prompt, /judging the evidence once captured can stay a check for a person/);
  assert.doesNotMatch(prompt, /only a person can provide \([^)]*screenshots/, "screenshots are not something only a person can provide");
});
