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
