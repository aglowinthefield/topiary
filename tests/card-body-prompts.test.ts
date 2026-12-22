import { test } from "node:test";
import assert from "node:assert/strict";
import type { Card, Run } from "../server/board.js";
import { reviewerPrompt } from "../server/auto-review.js";
import { draftPrompt, type PullRequestRules } from "../server/pr-draft.js";
import { discussionPrompt } from "../server/discuss.js";

// A card body at the 16,000-character limit, with its last acceptance criterion at the very end.
const body = `${"Context line.\n".repeat(1100)}AC9: the last criterion`;
const card = { title: "Long spec", body, status: "review" } as Card;

test("the pull request drafter sees published screenshot links above a long known gaps section", () => {
  const link = "![a](https://github.com/o/evidence/blob/abc/before-a.png?raw=true)";
  const output = `## Screenshots\n${link}\n\n## Known gaps\n${"- A gap.\n".repeat(1000)}`;
  const prompt = draftPrompt(card, { output } as Run, { template: null, semantic: null } as PullRequestRules, { files: [], patch: "", truncated: false });
  assert.ok(prompt.includes(link));
});

test("the reviewer, the pull request drafter and a discussion see the whole card body", () => {
  assert.ok(body.length > 15_000 && body.length <= 16_000);
  const prompts = {
    reviewer: reviewerPrompt(card, ""),
    drafter: draftPrompt(card, { output: "" } as Run, { template: null, semantic: null } as PullRequestRules, { files: [], patch: "", truncated: false }),
    discussion: discussionPrompt(card, undefined, [], "hi"),
  };
  for (const [name, prompt] of Object.entries(prompts)) assert.ok(prompt.includes("AC9: the last criterion"), name);
});
