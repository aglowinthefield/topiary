import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Card, Run } from "../server/board.js";
import { GitHub } from "../server/github.js";
import { draftPullRequest, pullRequestBody, withCurrentTitleRules } from "../server/pr-draft.js";
import { draftBodyProblem } from "../src/pr-title.js";

// What a drafted pull request leaves for the operator: published screenshots and the issue number reach the drafter,
// and a draft that still waits on the operator is held before it opens. `gh` and Pi are scripts.

const commit = "c".repeat(40);
const attachment = (name: string) => `![${name}](/api/boards/b1/cards/c1/attachments/${name.replace(/\W/g, "-")})`;

/** Drafts with a Pi that replies with `body`, its {{images}} replaced by the https images in the prompt, and a gh that lists `folders`, by `owner/name ref`; returns the draft and Pi's prompt. */
async function draft({ output = "", report = output, key = null, body = "## Summary\n\nDone.", folders = {} }: { output?: string; report?: string | null; key?: string | null; body?: string; folders?: Record<string, string[]> }) {
  const dir = mkdtempSync(join(tmpdir(), "topiary-draft-gaps-")), pi = join(dir, "pi"), gh = join(dir, "gh");
  const script = (path: string, source: string) => { writeFileSync(path, `#!/usr/bin/env node\nconst fs = require("node:fs");\n${source}`); chmodSync(path, 0o755); };
  try {
    mkdirSync(join(dir, ".github"));
    writeFileSync(join(dir, ".github", "pull_request_template.md"), "## Summary\n\nCloses #123\n\n## Screenshots\n\n- Before: <URL>\n- After: <URL>\n");
    const events = [{ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ title: "Show the count", body }) }] } }, { type: "agent_settled", aborted: false }];
    script(pi, `const prompt = fs.readFileSync(0, "utf8"), images = (prompt.match(/!\\[[^\\]]+\\]\\(https:[^)]+\\)/g) ?? []).join(" ");
fs.writeFileSync(${JSON.stringify(join(dir, "prompt"))}, prompt);
for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event).replace("{{images}}", images));\n`);
    script(gh, `const value = name => process.argv.find(arg => arg.startsWith(name + "=")).slice(name.length + 1);
const names = ${JSON.stringify(folders)}[value("owner") + "/" + value("name") + " " + value("ref")];
if (!names) { console.error("HTTP 502: Bad Gateway"); process.exit(1); }
console.log(JSON.stringify({ data: { repository: { object: { oid: ${JSON.stringify(commit)}, tree: { entries: names.map(name => ({ name, type: "blob" })) } } } } }));\n`);
    const github = new GitHub(gh);
    const result = await draftPullRequest({ card: { id: "c1", title: "Show the count", body: "", idempotencyKey: key } as Card, run: { output, report } as Run, worktree: dir,
      diff: async () => ({ files: [], patch: "", truncated: false }), owner: "acme", folderFiles: (repo, ref) => github.folderFiles(repo, ref), piBin: pi, models: [] });
    assert.equal(result.source, "agent", result.problem);
    return { result, prompt: readFileSync(join(dir, "prompt"), "utf8") };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// silk-remix #10412 (card 20e1ce23): the run published its images but reported them as attachments beside one folder link.
test("the drafter gets the https link of each published screenshot a run reported only as an attachment", async () => {
  const output = `## Screenshots\nAlso on [\`shots/count\`](https://github.com/acme/evidence/tree/shots/count).\n\n- Before: ${attachment("before-count.png")}\n- After: ${attachment("after-count.png")}\n- Log: ${attachment("local-only.png")}`;
  const { prompt, result } = await draft({ output, body: "## Screenshots\n\n{{images}}", folders: { "acme/evidence shots/count": ["before-count.png", "after-count.png"] } });
  for (const name of ["before-count.png", "after-count.png"])
    assert.ok(pullRequestBody(result.body, { id: "c1", idempotencyKey: null }, { output }).includes(`![${name}](https://github.com/acme/evidence/blob/${commit}/${name}?raw=true)`), name);
  assert.ok(prompt.includes(attachment("local-only.png")), "a file GitHub doesn't list keeps its attachment link");
});

test("a screenshot is linked only when every folder the report links to can be read and one holds it", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const tree = "https://github.com/acme/evidence/tree/", shot = attachment("shot.png"), folders = { "acme/evidence shots/v1": ["shot.png"], "acme/evidence shots/v1+ios": ["shot.png"], "acme/evidence shots/b": ["shot.png"], "acme/evidence shots/other": ["x.png"], "other/evidence shots/v1": ["shot.png"] };
  const linked = async (links: string, report?: string | null) => !(await draft({ output: `${links}\n\n${shot}`, report, folders })).prompt.includes(shot);
  for (const link of [`${tree}shots/v1`, `See ${tree}shots/v1/.`, `[shots](${tree}shots/v1)`, `**${tree}shots/v1**`, `${tree}shots%2Fv1`, `${tree}shots/v1+ios`, `${tree}shots/v1 and ${tree}shots/other`])
    assert.equal(await linked(link), true, link);
  for (const link of [`${tree}shots/v1 and ${tree}shots/b`, `${tree}shots/v1 and ${tree}shots/unread`, `${tree}shots/v1~1`, `${tree}shots/v1:dir`, `${tree}shots/v1%ZZ`, `${tree}shots/v1/dir`, `${tree}shots/v1_`, `[proof](${tree}shots/v1(ios))`, `  \`\`\`md\n  ${tree}shots/v1\n  \`\`\``, `\`\`\`\`\n\`\`\`\n${tree}shots/v1\n\`\`\`\n\`\`\`\``, "https://github.com/other/evidence/tree/shots/v1", `\`\`\`\n${tree}shots/v1\n\`\`\``])
    assert.equal(await linked(link), false, link);
  for (const report of ["Done.", null]) assert.equal(await linked(`${tree}shots/v1`, report), false, "a link only the narration holds is not followed");
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /Could not list the screenshots a run published: .*502/);
});

test("the drafter is told the card's issue from its key, or to leave the issue line out", async () => {
  const issue = async (key: string | null) => (await draft({ key })).prompt.match(/^- Issue: (.*)$/m)![1];
  assert.match(await issue("gh-41"), /"Closes #41"/);
  assert.match(await issue("gh-41/t2"), /"Part of #41", never "Closes"/);
  for (const key of [null, "count-on-webs", "gh-2026-11-17", "gh-41beta", "gh-0"]) {
    assert.match(await issue(key), /leave the issue line out/);
    assert.doesNotMatch(await issue(key), /#\d/);
  }
});

test("a draft that waits on the operator is held, and still is when the kept draft is read again", async () => {
  const held = (await draft({ body: "## Summary\n\nTODO (operator): choose the rollout date." })).result;
  assert.match(held.problem, /needs something from you: "TODO \(operator\): choose the rollout date\."/);
  assert.equal(withCurrentTitleRules(held, "/nonexistent").problem, held.problem);
  assert.equal((await draft({ body: "## Summary\n\nDone.\n\n## Known gaps\n\n- iOS was not captured." })).result.problem, "");
});

test("a TODO is told apart from text and code about TODOs", () => {
  for (const line of ["TODO(operator): pick one", "- Mobile: n/a: TODO (operator): confirm", "- Before: TODO", "- After: TODO (`after.png`)", "| Web | TODO | TODO |", "It stopped after 80 files. TODO: rerun it.", "- **TODO:** link it", "🛠️ TODO: upload it", "## 🛠️ TODO", "- [ ] TODO: verify on mobile", "1) TODO: upload it", "```a``` b\n\nTODO (operator): pick one"])
    assert.notEqual(draftBodyProblem(`## Summary\n\n${line}`), "", line);
  for (const text of ["Removes the TODO comments in a.ts.", "- Web: shows TODO items first", "- Deletes `TODO: fix` from a.ts", "```\nTODO: in code\n```", "````md\n```\nTODO (operator): example\n```\n````", "No TODO is left."])
    assert.equal(draftBodyProblem(text), "", text);
});
