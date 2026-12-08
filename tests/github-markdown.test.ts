import { test } from "node:test";
import assert from "node:assert/strict";
import { githubMarkdown } from "../server/github-markdown.js";
import { pullRequestBody } from "../server/pr-draft.js";
import { postPullRequestComment, type GitHub } from "../server/github.js";

const shot = "![before.png](/api/boards/b1/cards/c1/attachments/a1)";

test("githubMarkdown replaces Topiary-relative image and file links with text that names the file", () => {
  const out = githubMarkdown(
    `Before:\n${shot}\n[run.log](/api/boards/b1/cards/c1/attachments/a2)`,
  );
  assert.doesNotMatch(out, /\/api\//);
  assert.match(
    out,
    /Screenshot before\.png: kept in Topiary.*not published to GitHub/,
  );
  assert.match(out, /run\.log \(kept in Topiary as a card attachment/);
});

test("githubMarkdown leaves external links, code and plain text alone", () => {
  const text =
    "![ok](https://example.com/a.png) [d](https://github.com/x)\n\n```\n![a](/api/x)\n```\n\nUse `![a](/api/x)` literally.";
  assert.equal(githubMarkdown(text), text);
});

test("a pull request body built from a report carries no relative attachment URL", () => {
  const body = pullRequestBody(
    `Summary\n\n${shot}`,
    { id: "c1", idempotencyKey: null },
    { output: `Report\n${shot}` },
  );
  assert.doesNotMatch(body, /\(\/api\//);
  assert.match(body, /before\.png/);
  assert.match(body, /Opened by Topiary for card `c1`/);
});

test("a pull request body names the card's key, so whatever created the card can find its PR", () => {
  const body = pullRequestBody("Summary", { id: "c1", idempotencyKey: "gh-42/t1" }, { output: "" });
  assert.match(body, /Opened by Topiary for card `c1` \(key `gh-42\/t1`\)\./);
});

test("githubMarkdown leaves unrelated /api links alone and rewrites chat images", () => {
  const text = "[API documentation](/api/users) and [x](/api/boards/b/cards/c/review)";
  assert.equal(githubMarkdown(text), text);
  assert.doesNotMatch(githubMarkdown(`![c](/api/boards/b/chats/c/images/${"a".repeat(64)})`), /\/api\//);
});

test("githubMarkdown rewrites a link whose label holds code, but not a link written inside code", () => {
  const out = githubMarkdown("![Screenshot of `button`](/api/boards/b/cards/c/attachments/a)");
  assert.doesNotMatch(out, /\/api\//);
  assert.match(out, /Screenshot of button/);
  const code = "`![a](/api/boards/b/cards/c/attachments/a)`";
  assert.equal(githubMarkdown(code), code);
});

test("PR comments end in a text-only Posted by Topiary line, with Topiary links turned into text and no remote image", async () => {
  const posted: unknown[][] = [];
  const github = { comment: async (...args: unknown[]) => { posted.push(args); } } as unknown as GitHub;
  await postPullRequestComment(github, "o/r", 7, "creator", `CI failed.\n${shot}`);
  assert.deepEqual(posted, [["o/r", 7, `${githubMarkdown(`🛠️ CI failed.\n${shot}`)}\n\nPosted by Topiary`]]);
  assert.doesNotMatch(String(posted[0][2]), /<img|https?:|\/api\//);
});
