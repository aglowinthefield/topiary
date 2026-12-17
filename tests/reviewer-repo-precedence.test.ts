import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewerPrompt } from "../server/auto-review.js";

// A repository's own review rules win over the reviewer prompt's defaults; Topiary keeps only its reply contract and scope rules.
test("the repository's review and verification instructions win over the prompt's defaults", () => {
  const prompt = reviewerPrompt({ title: "t", body: "Do it." }, "DIFF");
  assert.match(prompt, /Where they say how to review or verify .* follow them over this prompt's defaults/);
  assert.match(prompt, /reply format, verdict values and scope rules .* still apply/);
  assert.match(prompt, /unless the repository's instructions require a person for it/);
});
