# Later

During the [feature freeze](../AGENTS.md#scope), add one line per new idea or bug that blocked nothing. These are not commitments.

- Read-only Linear import into local cards, keyed by issue ID. Topiary won't write to Linear.
- Better process identity checks for interrupted runs on macOS and Windows, beyond PID liveness. Linux already checks the process's working directory.
- External CI before approval and automatic card creation.
- Look up one card's merge commit for `show --key` instead of building a map of every merge in the repository.
- Use one strict finding validator for reviews and task state. Keep older stored findings readable.
- Write card notes in the lifecycle transaction without calling back into `Board` through `Writers`.
- Separate shared rules from browser-only code so restart detection can stop scanning the server's imports at startup.
- Read the run log outside the write transaction. Let `Board` apply each batch and save its replay offset together.
- Share the Git fetch code for run start, PR sync and local approval. Keep each caller's failure policy.
- Give one poller responsibility for push progress in card details. Keep the faster refresh during a push.
- On first run, collapse passing checks into one row so the repository field stays in view. Show warnings and fixes.
- Shorten the repository hint to "Git folder on the server with at least one commit." Keep the permissions link.
- Offer a Browse button beside the repository path to navigate folders on the server without typing a starting path.
- Repair a handed-off pull request's conflict with main automatically (blocked cards 8320f039 and 45e20de0). It needs one deterministic draft-push path for the repair, and must wait while a person's comments or requested-changes start are pending. See the revert in #298.
- Load the reviewer's context files (AGENTS.md, CLAUDE.md) from main, not the card's worktree, so a diff can't loosen its own review. #299 only tells the reviewer main's copy wins (card 6a1dc165).
- Count ticking every check on a reviewer hand-off as Approve. On card 45e20de0 Tom ticked all three and expected the draft PR to move; nothing happened until Approve.
- Carry a person's ticks over to a re-review's identical checks on the same work. After Approve on 45e20de0, attempt 4's review asked again for the clip comparison Tom had just ticked.
- Show who a Mergify-held PR waits on. Its Merge Protections summary says "waiting on 🙋 you" while Topiary showed "Waiting on GitHub" (cards 6a1dc165 and 45e20de0).
- Give checks for a person a kind (CI-enforced, agent-verifiable, needs a person) so automatic merging can ignore the first two in code. v0.2.24 and v0.2.26 only ask the reviewer in its prompt.
- Keep push proof in push recovery (`recover-push`) when the head is the exact commit Topiary recorded, whichever run recorded it, as #300 did for record-pr-push and the reviewer's no-op push.
- Name the error when an agent review stops before a verdict. Card 8320f039's handoff said only "Topiary hit an error"; the cause was a commit hook rewriting the approved tree.
- Have the release script warn when code changed since the last tag and changelog.d is empty. v0.2.23 shipped notes saying "No user-facing changes".
- Give the card detail view a hierarchy: lead with what Tom must do (open checks, the one primary action), then collapse the rest. On card f6e2f73d the #9416 conflict appeared three times (card note, review finding, report gap), known gaps twice, the report opened with an aside about Docker containers, and five buttons had equal weight.
- Show unticked checks for a person as the person's turn while the PR's CI is still pending (card f6e2f73d). `reviewWait === "github"` also gates Run again, Request changes, queued starts and Approve, so the fix needs a separate "CI running on the pushed head" guard for those first.
- On a card whose pushed PR is open, offer only the actions that apply. Accept findings and Close without merging stay enabled while it waits on GitHub, yet neither closes the PR, so the card goes Done while Mergify can still merge it (card f31474e6, PR silk-remix #9702). Five buttons plus a reply box is too many for "wait".
- Settle a card as Done when a PR a person linked to it merges, even when Topiary cannot tie the merge to a run (`P6`): push the unmerged work to a backup branch and note what the merge left out. On card 67b4e74d a hand-split PR (silk-remix #9749) merged and the card stayed parked until Tom closed it. The topiary skill now tells agents to close a card instead of linking a hand-made PR.
- Show main's CI on a paused board: link the banner's commit to its checks on GitHub and say when a rerun or newer commit is running. Sync already reads main's tip and state each minute but keeps only the failed SHA. After v0.2.30 Tom had to watch the rerun on GitHub to know when merging would resume.
- Replace the Archived status with hiding older Done cards: collapse Done to its newest cards with a "show all" toggle, as `topiary cards` already does with `--all`, and allow purging attachments on any Done card. Archived only hides a Done card (it runs nothing and counts as Done for dependencies), yet it costs a status, lifecycle rows L73 and L74, the archive and restore commands, and archived-or-Done checks in about 40 places. Closing stays separate: it records that a card ended without merging, which is an outcome, not visibility.
- Resume the agent's session on a send-back instead of starting a fresh one. Each fresh session re-caches 75k to 130k tokens ($0.35 to $0.83) and re-reads files the agent already read (cards 45e20de0 and f6e2f73d; see the vault note Topiary/Long card runs 2026-12-18).
- Don't show a draft PR's checks as failing when the only failure is Mergify's "Merge Protections" check. Mergify reports it as failed while it waits on CI that drafts skip and on a person, so card 118c495b (silk-remix #9876) showed failing with no failed job.
