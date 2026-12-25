import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMarkdown } from "../src/markdown.js";
import { withoutTitle } from "../src/sandbox-files.js";

// Markdown from a repository's file, which nobody checked before it is shown (src/sandbox.tsx).
const file = { image: () => undefined, link: () => undefined };
const plain = (text: string) => [{ type: "code", lang: "", text }];

test("a file that would take too much to parse is shown whole as plain text", () => {
  const hostile = {
    "unmatched emphasis": "*a ".repeat(20_000),
    "unmatched brackets": "[".repeat(20_000),
    "a wide table with many short rows": `${"|a".repeat(5_000)}|\n${"|-".repeat(5_000)}|\n${"|x\n".repeat(5_000)}`,
    "a long run of spaces in a heading": `# a${" ".repeat(100_000)}x`,
    "a fence line that almost opens": `\`\`\`${"a".repeat(100_000)}\``,
    "an address ending in brackets": `https://a${")".repeat(100_000)}`,
    "blank lines inside a list item": `- a\n${"\n".repeat(100_000)}  b`,
    "a great many elements": "*a*\n\n".repeat(20_000),
    "a great many line breaks": "x  \n".repeat(30_000),
  };
  for (const [name, text] of Object.entries(hostile)) assert.deepEqual(parseMarkdown(text, file), plain(text), name);
});

test("a long ordinary file is parsed, and code too long to highlight in it stays code", () => {
  const night = "## Night\n\nWe tried *three* recipes, see `notes`:\n\n- one with **salt**\n- [two](https://example.com)\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```ts\nconst a = 1;\n```\n\n";
  const blocks = parseMarkdown(night.repeat(500), file);
  assert.equal(blocks.length, 2_500);
  assert.deepEqual(blocks.at(-1), { type: "code", lang: "ts", text: "const a = 1;" });
  const code = "[".repeat(10_001);
  assert.deepEqual(parseMarkdown(`\`\`\`md\n${code}\n\`\`\``, file), plain(code));
  // Text typed into Topiary is parsed as before.
  assert.equal(parseMarkdown("*a ".repeat(2_000))[0].type, "paragraph");
});

test("a file joins wrapped lines and keeps indented code", () => {
  assert.deepEqual(parseMarkdown("one\ntwo  \nthree\n\n    code\n", file), [
    { type: "paragraph", children: [{ type: "text", text: "one two" }, { type: "break" }, { type: "text", text: "three" }] },
    ...plain("code"),
  ]);
});

test("the first heading goes only when the page's title shows all of it", () => {
  assert.equal(withoutTitle("\n# First night\n\nText\n", "First night"), "\nText\n");
  for (const [text, title] of [
    ["# ![Seed](a.png) Night\n", "Night"], ["# See [notes](n.md)\n", "See notes"], ["# A *b*\n", "A b"],
    ["    # comment\n", "comment"], [`# ${"a".repeat(400)}\n`, "a".repeat(298)], ["Intro\n\n# Later\n", "Later"], ["no heading\n", "a.md"],
  ]) assert.equal(withoutTitle(text, title), text);
});
