# UD contract: TaskState and Verdict

Topiary's copy of the TaskState and Verdict schemas and their fixtures from unconscious-development's `docs/contract/`. The UD folder is the one home of the contract; change it there first, then copy it here.

Copied from the draft on top of UD commit `589c61be1f5f82ddd26e07e3c1f86a07b0079651`, before UD committed `docs/contract/`. Replace this note with the UD commit once the contract lands there.

Topiary produces a TaskState for a card by its key: `topiary show --key KEY --json`, or `GET /api/boards/:board/cards?key=KEY`. `server/task-state.ts` builds it, and `tests/task-state.test.ts` checks it against `task-state.schema.json`.

How Topiary fills it:

- `status` is the card's lane. Topiary's Interrupted lane, a run a restart cut off that waits for a person, reports `failed`.
- `verdict` is the agent reviewer's latest verdict and reason. `criteria` holds the criteria a reviewer command judged; the built-in reviewer judges none, and reviews from before Topiary stored criteria report none. `findings` holds the verdict's findings that are already contract findings, which leaves out send-backs saved before findings had a severity. Reviews from before Topiary saved the verdict get the one their record proves (see `server/migrations/20261205T0038-review-verdict.ts`); when it can't tell, such as an approval that then failed with an error, the review counts as having no verdict.
- `mergedSha` is the commit that brought the card into main: Topiary's merge on a local board, or the pull request's merge commit.
- `prUrl` is the card's pull request, when it has one.

Every review ends in a Verdict. The built-in reviewer's reply becomes one, with an empty `criteria` list and its requested changes as `findings`; its checks for a person and follow-ups stay beside the Verdict, never inside it. A board's [reviewer command](../automation.md#a-reviewer-command) prints one, and `parseVerdict` in `shared/findings.ts` checks it. `tests/review-findings.test.ts` checks the finding parser against `verdict.schema.json` and the fixtures, and `tests/reviewer-command.test.ts` checks `parseVerdict` against the schema with Ajv.

Topiary gives a reviewer command a Task file, which the contract has no schema for yet. [The reviewer command docs](../automation.md#a-reviewer-command) list its fields.
