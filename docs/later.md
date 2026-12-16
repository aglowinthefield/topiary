# Later

During the [feature freeze](../AGENTS.md#scope), add one line per new idea or bug that blocked nothing. These are not commitments.

- Read-only Linear import into local cards, keyed by issue ID. Topiary won't write to Linear.
- Better process identity checks for interrupted runs on macOS and Windows, beyond PID liveness. Linux already checks the process's working directory.
- External CI before approval and automatic card creation.
- Look up one card's merge commit for `show --key` instead of building a map of every merge in the repository.
- Use one strict finding validator for reviews and task state. Keep older stored findings readable.
- Write card notes in the lifecycle transaction without calling back into `Board` through `Writers`.
- Have the squash-merge test wait for `finishCiPushes()` before checking the result.
- Separate shared rules from browser-only code so restart detection can stop scanning the server's imports at startup.
- Save replay progress with the card changes it covers. Read the run log outside the write transaction.
- Share the Git fetch code for run start, PR sync and local approval. Keep each caller's failure policy.
- Give one poller responsibility for push progress in card details. Keep the faster refresh during a push.
