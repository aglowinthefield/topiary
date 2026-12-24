# Card, run and pull request lifecycle

This page is the plan for giving the card, run and pull request lifecycle one owner, `server/lifecycle.ts`, in plain TypeScript (no XState).

It covers how stages are derived, the transitions with today's guards, the planned guard changes, the holds that protect Git work, queued starts, pull request settlement, and the rules a model check proves. Subtask ids (c1 to c6, m0 to m9, d1, d2) are the cards planned from Topiary card d4ce868f.

"Writer today" says where each transition lives now: a row moved into `server/lifecycle.ts` names the Board method that applies it, and the rest name their old writer. Functions are named instead of line numbers, because the lines move. "Latest run" is the card's run with the highest `attempt`.

## Why one owner

The stage of a card is spread over `cards.status`, `runs.status`, `approvals`, `auto_review_jobs`, `queued_starts`, `ci_feedback`, `merge_failures`, `review_comments` and the `cards.pr*` fields. Seven files write them: `server/board.ts`, `server/worker.ts`, `server/integration.ts`, `server/github.ts`, `server/auto-review.ts`, `server/auto-pickup.ts`, and the route table in `server/index.ts`.

Each writer checks its own guards, and the guard matrix below shows where they disagree. Pushes are tracked only in memory (`Integration.progress`, and a `pushing` map in `server/index.ts` that feeds the running view), and no guard reads either.

```mermaid
flowchart LR
  subgraph today[Today]
    B[board.ts mutators] --> DB[(SQLite)]
    W[worker.ts] --> B
    I[integration.ts] --> B
    G[github.ts sync] --> B
    AR[auto-review.ts] --> B
    AP[auto-pickup.ts] --> B
    R[index.ts routes] --> B
  end
  subgraph planned[Planned]
    W2[worker / integration / sync / reviewer / pickup / routes] -->|"apply(cardId, event)"| L[lifecycle.ts<br/>deriveStage + table + holds]
    L -->|one transaction| DB2[(SQLite)]
  end
```

## Stage derivation

`deriveStage(facts)` in `server/lifecycle.ts` is a pure function. `readFacts(db, cardId)` loads the facts for one card in one query, and `Lifecycle.apply` reads them in the same transaction that writes. No `stage` column is added. Since m0, Board's card reads take `reviewWait` and `reviewAction` from `deriveStage`, and Board's `awaitsAutoReview` and `autoReviewHandoff` call the module's `awaitsAutoReview` and `handoffText`, so the rule has one copy. Since m1, Board owns one `Lifecycle`, and its card reads and person moves read facts through it. Board hands it the state it still keeps in memory: GitHub sync merging the card's PR (`beginAutoMerge`). Until m5b it also handed over the `cleanup` hold (`cleaningUp`), which is now the lifecycle's own. Since m2, a run's claim, end and restart cut-off are rows L10 to L17 too. Board's `claim` reads the board's and the machine's run counts in the claim's transaction and passes them in the event, since they are not one card's facts. Since m3, the lifecycle also owns the `approve` hold, review comments, requests for changes, local approval checkpoints, and Accept findings. Since m4a, it owns PR push, publish, and readiness starts and outcomes, plus the automatic PR draft reservation. Since m6, it owns automatic PR feedback, its cursors, merge failures and repair merges. Since m7, it owns the agent review jobs: their begin, keep, end, restart recovery, requeue, hand-off text, resolve and repair-merge writes (rows L20 to L27, "L22 hand-off", "L55 hand-off" and L40). Board's feedback methods stay as thin callers, so tests and callers keep their names, and Board still logs conflict files for the hotspot count in the same transaction. The rows call the Board writer a later subtask moves: conflict repair outcomes. Since m8, it owns queued starts: rows L7 (`queue-start`), "L7 defer" (`defer-start`) and L8 (`cancel-start`), with the claim (L10) checking a start taken from the queue against its stored intent (P10). Board's `queueStart`, `deferDrainStart` and `cancelQueuedStart` stay as thin callers. Since m9, the dependent update's Git write holds the card's `dependent-update` slot (row "L27 write"), whose start rechecks the card, run, approval and agent review.

### Top-level stage

`cards.status` alone decides the top-level stage. The latest run's status does not override it.

| Stage | Encoded by | Notes |
|---|---|---|
| `triage` | `status='triage'` | |
| `ready` | `status='ready'`, `autoRetryAt` null or past | The latest run can be anything, including `review`, because `setStatus('ready')` moves a Review card here and keeps its runs. |
| `ready.backoff` | `status='ready'`, `autoRetryAt` in the future | It turns into `ready` when the time passes, with no write. |
| `running` | `status='running'` | |
| `interrupted` | `status='interrupted'` | |
| `failed` | `status='failed'` | The latest run may be `failed`, `interrupted`, or still `review` (after `closePullRequestUnmerged`). |
| `review.*` | `status='review'` | See the sub-stages below. A Review card whose latest run is not in `review` gets no wait, so it derives `review.person` (or a refinement); no writer makes it. |
| `done.merged_local` | `status='done'`, `approvals.merged=1`, no `external_integrations` row | |
| `done.merged_external` | `status='done'`, an `external_integrations` row | |
| `done.closed` | `status='done'`, no `approvals.merged=1` and no `external_integrations` row | Close, Accept report and Mark Done store the same values. `card_events` tells them apart. |
| `archived` | `status='archived'` | |

### Review sub-stages today

The wire values (`reviewWait`, `reviewAction` in `shared/wire.ts`) come from this rule, which `deriveStage` returns as `wait` and `action`. c5 pins it in `tests/lifecycle-c5.test.ts`, with a row where each guard alone decides the result, and `deriveStage` must reproduce it until a planned change says otherwise. A Review card with a push token is internally `review.pushing`, without replacing the wire wait or action. Otherwise, each wait names its sub-stage: `agent_review` is `review.agent_reviewing` while the job runs and `review.agent_review_queued` otherwise, and `github`, `ci_fix` and `rerun_queued` are `review.github`, `review.ci_fix` and `review.rerun_queued`.

A card gets no wait and no action unless `status='review'` and its latest run is in `review`. A Review card whose board is archived gets no wait, but `reviewAction` is still worked out below.

First a base wait, tested in order. On a pull-request board:

1. No `prState`, or an open PR pushed from the latest run whose job holds a person's Review again (`retry`), and the job is `running` or `awaitsAutoReview` holds: `agent_review` (sub-stage `review.agent_reviewing` or `review.agent_review_queued`).
2. `prState='MERGED'`: `github` (`review.github`, waiting for the merge to reach `origin/main`).
3. The PR is open, `prPushedRunId` is the latest run, and `autoReviewHandoff` is not null: no wait (`review.person`, the reviewer handoff). This beats step 6 even when checks are pending or green.
4. The PR is not open, or there is no override and `prPushedRunId` is not the latest run: no wait (`review.person`, work not pushed).
5. `conflict` or `comment` feedback: `ci_fix` (`review.ci_fix`).
6. Checks not failing: `github` (`review.github`), except passing checks with `prUnresolvedThreads` above 0 (the sync found unresolved review threads were all that blocked the merge): no wait (`review.person`, the person resolves them). Passing checks with unticked checks for a person on the latest run's agent review also mean no wait: automatic merging waits for the ticks.
7. Failing checks with `prCiPending=1` or `ci` feedback: `ci_fix`. Otherwise no wait.

On a local board, step 1 without the `prState` condition, otherwise no wait.

The two helpers these steps name:

- `awaitsAutoReview`: agent review is on, the latest run finished after it was turned on, its job is missing or `requeued=1`, and the card has no approval in progress (a pending `approvals` row, or the `approve` hold), no PR push, readiness check or dependent update holding the slot, no `merge_failures` row, no unproven merge (`prMergeUnproven`, P6), and no draft or requested comments on that run. Without the job condition it is `reviewable`, which also gates a person's Review again.
- `autoReviewHandoff` is not null when the job is `needs_human` with no reviewer changes or with handoff text. A send-back whose rerun could not start keeps its changes and gains handoff text (`handOffSendBack`), so it is a handoff and not a send-back.

Then the rerun override: if the base wait is not `github`, a `queued_starts` row with `untilSlot=1` turns it into `rerun_queued` when any of these holds:

- a reviewer send-back is waiting (no `prState`, `state='needs_human'`, `changes<>''`, `handoff=''`);
- the person requested changes on the latest run;
- a local board holds `conflict` feedback.

The override beats `agent_review`, `ci_fix` and the reviewer handoff.

`reviewAction` is set only with no wait. It is null when `changedFiles` is null, a local Approve holds the card or has a pending `approvals` row, or a `merge_failures` row exists. A PR push does not suppress the wire action: the slot refuses competing actions at the writer, and the push takes the card out of the agent review queue (`awaitsAutoReview`). It is `accept_findings` for zero changed files without an open PR, even with a closed one. For an open, pushed reviewer handoff it is the hand-off's action (below) even with failing checks. For an open PR with an override or pushed from the latest run, passing checks and `prUnresolvedThreads` above 0, it is `resolve_threads`. Otherwise it is null for `prState='CLOSED'`, failing checks, or zero changed files. Otherwise it is `agent_approved` (job `approved`), the hand-off's action (job `needs_human`), or `pr_ready`. A hand-off's action, there and for the open pushed hand-off above, is `review_stopped` when the review stopped before a verdict (`noVerdict`), `changes_requested` when its last verdict asked for changes, and `needs_you` otherwise (`handoffAction` in `shared/card-state.ts`).

### Refinements

These names refine "no wait" without changing today's wire values until a planned change says so. The first that applies wins, in this order:

- `review.approving`: an `approvals` row with `merged=0`, or the `approve` hold.
- `review.pushing`: a `push` hold (see Holds).
- `review.hook_fix_queued`: `push` or `commit` feedback.
- `review.merge_conflict`: a `merge_failures` row.
- `review.merged_unproven` (new in m5b): a verified merge whose work Topiary cannot tie to a run. It takes precedence over every review wait, the GitHub wait included, and offers no review action. See "Merge settlement".

### Overlaps

- Conflict repair writes `merge_failures` and `conflict` feedback together (`recordConflictRepair`). Queued, it is `rerun_queued` on a local board, and `ci_fix` behind a pushed PR. Started, the card is `running`. Neither started nor queued, it is `review.merge_conflict`.
- Queueing or cancelling a start re-derives the stage. Cancelling restores whatever the base rule gives, which is not always `review.person`.
- Adding the first draft comment makes `awaitsAutoReview` false, so `review.agent_review_queued` becomes `review.person`. Deleting the last draft reverses it.
- A Failed card whose PR closed keeps its latest run in `review`.

## Every input and its owner

Each input that `deriveStage` or a guard reads has one owner group and moves in exactly one subtask. The ownership test, `tests/lifecycle-d2.test.ts` (d2), reads every SQL string in `server/`, `shared/` and `scripts/` outside `server/lifecycle.ts` and the migrations, and fails on a write to an input. It tokenizes the SQL, so keywords match in any case, quoted and schema-qualified names count, keywords inside values, comments or subqueries do not end a SET clause, and a statement split over a `+` chain is read whole. A name it cannot read, such as an interpolated table or SET list, counts as a write to an input. It holds the inputs as tables, not rows of this list:

- Every row and column of `approvals`, `auto_pull_requests`, `ci_feedback`, `external_integrations`, `hook_fix_runs`, `merge_failures`, `push_intents`, `queued_starts`, `repair_merges` and `review_comments`.
- Adding or deleting a row of `cards`, `runs` or `auto_review_jobs`, and every column of theirs except those listed as plain writes below. A column added later belongs to the owner until it is listed there.
- The test also records, through SQLite's authorizer, every table `readFacts` reads, and fails on one it has not classified.

| Input | Writer methods today | Moves in |
|---|---|---|
| `INSERT INTO cards` | `Lifecycle.create`, called by `createCard` (also via `createPlanCards`, the conflict-hotspot card and staged uploads) | m1, done |
| `cards.status` for person moves | rows L1 to L6, L70, L71, L73 and L74, applied by `setStatus`, `moveToReadyWithDependencies`, `closeReview`, `setArchived`, `resolveInterrupted` | m1, done |
| `INSERT INTO runs`; `cards.status`, `autoRetryAt`, `autoRetries`, `prClosedNumber` and the PR reset on a rerun (the override too, past an unproven merge); `runs.status`, `retryScheduled`, `failureKind`, `finishedAt`; deleting the consumed `queued_starts` row; binding `repair_merges.runId`, or deleting the unbound row on a person's start | rows L10 to L17, applied by `claim`, `finish`, `recoverInterruptedRuns`, `interruptRun` | m2, done |
| `review_comments`; `approvals`; `cards.status` on Approve and Accept report; clearing review retry and the repair record on merge | rows L28 to L31, L33 to L36 and L38, applied by `addReviewComment`, `deleteReviewComment`, `requestChanges`, `recordApproval`, `recordPreparedMerge`, `cancelApproval`, `completeApproval`, `acceptFindings` | m3, done |
| `prPushedRunId` and `prPushedSha`; PR link on push and publish; `approvals` deletion and `cards.status` on publish; `auto_pull_requests`; PR override; hook feedback and `hook_fix_runs` | `push.end`, `publish.end`, `record-pr-push` (unchanged CI fix), `claim-auto-pr`, `override`, and hook refusals in `push.end` or `readiness.end` | m4a, done |
| `cards.prPushedHead`; `push_intents` | push and publish checkpoints and outcomes, L54, `recover-push`, board remote changes | m4b, done |
| `prNumber`, `prUrl`, `prState`, `prChecks`, `prCiPending`, `prUnresolvedThreads`, `prDraft`, `prHead`, `prOverrideUrl`, `cards.linkGeneration` (new column, moved on by a trigger whenever `prNumber`, `prUrl` or `prOverrideUrl` changes) | row "L63, L64" (`observe-pr`), applied by `recordPullRequest`, which also took over `closePullRequestUnmerged`; the push's `merged` outcome for a PR found merged before or during a push; `override` (m4a) | m5a, done |
| `external_integrations`; `cards.status` on a merge; `cards.prMergeUnproven` (new column) | row L65, the `cleanup` start with a `merge` (was `recordPullRequestMerge`); row "L65 unproven" (`merge-unproven`); row L43 (`external-merge`, via `recordExternalIntegration`); a rerun (L10), a new link (L63) and an override (L66) clear `prMergeUnproven` | m5b, done |
| `ci`, `conflict` and `comment` feedback, and the hook feedback `clearCiFeedback` and `restoreCiFeedback` clear; `merge_failures`; `runs.ciFix`; `repair_merges` records; the owned cursors `ciReworkSha`, `ciReworks`, `conflictRepairKey`, `conflictRepairs`, `prCommentsSeen` | rows "L58 to L60" (`pr-feedback`, via `recordCiFailure`, `recordConflictRepair`, `recordCommentRequests`), "L60, L62" (`feedback-cursor`, via `markCommentsSeen`, `markCiHandled`, `markConflictHandled`) and L61 (`drop-feedback`, via `dropCiFeedback` and the P11 retry); the claim (L10) takes a rework's row; `Lifecycle.handOffFeedback`, `restoreFeedback`, `clearFeedback`, `recordMergeFailure`, `clearMergeFailure`, `recordRepairMerge` and `takeRepairMerge` back Board's methods of the same purpose, and `Lifecycle.settleConflictRepair` settles a repair's outcome, its round and its conflict feedback (d1). `ci_feedback` gains `runId` and `prNumber` (new columns) | m6, done |
| `auto_review_jobs.state`, `requeued`, `changes`, `handoff`, `work`, `reusedFrom`, `retry`, `verdict`, `noVerdict`, the `interruptions` counter; `runs.byPerson` (new column) | rows L20 (`begin-review`, via `beginAutoReview`), L21 (`keep-handoff`, via `keepAutoReview`), "L22 to L24" (`finish-review`, via `finishAutoReview`), "L22 hand-off" (`send-back-handoff`, via `handOffSendBack`), "L25, L26" (`recover-review`, via `recoverAutoReviews`), L27 (`requeue-review`, via `requeueAutoReview`), "L55 hand-off" (`resolve-handoff`, via `resolveHandoff`), L40 (`review-merged`, via `markAutoReviewMerged`), and since d1 "L27 again" (`review-again`, via `reviewAgain`) and "L27 again cancelled" (`cancel-review-again`, via `cancelReviewAgain`); the claim (L10) records `byPerson`. Board keeps the redaction, readers and checklist ticks; AutoReview keeps L21's Git check | m7, done |
| `queued_starts`, plus a new `intent` column (`byPerson` follows from the intent, as for any claim) | rows L7 (`queue-start`, via `queueStart`, and the cut-off's restart retry in L15), "L7 defer" (`defer-start`, via `deferDrainStart`) and L8 (`cancel-start`, via `cancelQueuedStart`, and L42's cancel of a queued repair, which also deletes a `repair_merges` row no run has taken); "L65 unproven" and the claim (L10) delete the row | m8, done |

The cursors are owned because they gate paid work (`runs/I2`). The `merge_failures` clears inside `finish`, `recordApproval`, `completeApproval`, `recordPullRequestMerge`, `recordExternalIntegration` and `recordPublishedLocalMerge` move with their parent method.

These stay plain writes outside the owner, as the ownership test's explicit exceptions:

- Migrations in `server/migrations/*.ts`.
- Board configuration, the whole `boards` table (`autoReviewEnabled`, `autoReviewEnabledAt`, `integration`, `remoteUrl`, `autoPullRequestEnabled`, `autoPickupEnabled`, limits). These change the derived stage without an event (rule N6).
- `runs.changedFiles` (`recordChangedFiles`), which switches `reviewAction` but never the stage.
- Fields that cannot change the stage. On `cards`: `prError` and `prStatusComment`. On `runs`: `output`, `heldOutput`, `report`, `pid`, `pidStart`, `worktree`, `lastActivityAt`, `eventsOffset`, `followState`, `sessionFile`, `stuck`, `turns`, `agent`, the usage columns and `cacheTasks`, `cacheHits` and `cacheSavedMs`. On `auto_review_jobs`: `details` (job progress), `agent`, the usage columns, `humanChecksTicked` with its `humanChecksRevision`, and `handoffPending`. And `pr_readiness`.
- Card content and notes GitHub sync reads back: `title`, `body`, `priority`, `updatedAt`, `unseen`, `fixList`, `knownGaps` with `knownGapsPending`, `createdCardIds`, `reviewThreadsPending`, `autoMergeRefusal`, and `conflictRepairMain` (the main tip a repair merges against, which only the repair's proof reads). Also `cards.repo`, which moves with `boards.repo` in one transaction when a board's repository moves.
- Scheduling markers that only defer or acknowledge work: `dependent_updates`, `conflict_checks`, `card_dependencies`, and `pr_request_acks`. `conflict_hotspot_card_files` is a marker too: it lists a hotspot card's files and only guards that card's text and its return to Triage.
- `interventions` records (`recordIntervention`), which Statistics reads and nothing derives a stage from.
- `card_events`, the history. The owner writes each status row with its reason (N6); `noteCard` adds a note with no status, which no stage or guard reads.

## Transition table

Every row is one event on one stage. "Guard today" is current behaviour, which c1 to c6 pin. Planned changes are listed separately (P1 to P13), so each characterization assertion stays valid until the subtask named there flips it.

Each transition writes in one `BEGIN IMMEDIATE` transaction (a savepoint inside an outer one), with a reason on every `card_events` status row it writes, on any card (rule N6). "Re-derived" means the next stage is whatever `deriveStage` gives after the write.

### Creation and person moves

| Id | From | Event | Guard today | To | Writer today |
|---|---|---|---|---|---|
| L0 | none | create | dependencies valid; a used idempotency key returns its card, and a key closed unused (`resolveIdempotencyKey`) refuses | `ready`, or `triage` for undecided sources or `triage: true` | `Lifecycle.create`, from `createCard`, which keeps the key and dependency checks |
| L1 | `triage`, `ready` (Ready stays Ready) | `move-to-ready` | no approval or cleanup, no agent review running (P1). Only `moveToReadyWithDependencies` moves Triage dependencies with it | `ready` | `setStatus`, `moveToReadyWithDependencies` |
| L2 | `ready` | `move-to-triage` | as L1, then not a conflict hotspot card, then no runs | `triage` | `setStatus` |
| L3 | `triage`, `ready`, and `done.closed` with no runs (it stays Done) | `mark-done` | as L1, then no runs | `done.closed` | `setStatus` |
| L4 | `triage`, `ready`, `failed`, `review.*` | `close` | as L1 | re-derived `done.*`: `done.closed`, or `done.merged_local` or `done.merged_external` for a reopened merged card, which keeps its merge record | `closeReview` |
| L5 | `failed`, `review.*` | `move-to-ready` | as L1, and on a Review card every draft comment on the latest run is on the current diff. Those drafts become requested changes, so its next attempt gets them | `ready` | `setStatus('ready')` |
| L6 | `interrupted` | `resolve` | the process is gone: the caller checks the run's process and the event carries what it found | `failed` | `resolveInterrupted` |
| L7 | any but `triage` | queue start, with its intent | refuses `triage` and a pending approval. A drain start also requires finished dependencies. An existing row is never overwritten, whatever its intent. Route `start` refuses a card waiting on GitHub before anything else. During a drain it queues any other eligible card, `done` and `running` included; the consumers drop what no longer applies (see "Queued starts"). The other callers queue only after a refused claim, or from `failed` or `review.*`. | re-derived | `queueStart`, the cut-off (L15) |
| L7 defer | any | a replayed drain start waits | none: the row becomes a slot row with the same intent and a new `why` | re-derived | `deferDrainStart` |
| L8 | any | cancel queued start | none; drops an unbound repair merge too, and settles a queued automatic repair as failed | re-derived | `cancelQueuedStart`, L42 |

"Ready" in a From column includes `ready.backoff`. A person's `setStatus` is one of `move-to-ready`, `move-to-triage` or `mark-done`, or `reopen` when it asks for Ready from Done. An action with no row from the card's stage is refused in the words the old writer used, checked in its order: a running or Interrupted card, an archived one, the cleanup hold, an approval, then the move's own reason (a hotspot card, Triage only from an unstarted Ready card, Done only without runs). L1's `ready` row and L3's `done.closed` row keep today's behaviour: the move writes no status change.

### Runs

| Id | From | Event | Guard today | To | Writer today |
|---|---|---|---|---|---|
| L10 | see "Start intents" | claim | shared checks plus the intent's own | `running` | `claim`, through `Worker.start` or directly (`retryWithoutNarration`) |
| L11 | `running` | run succeeded | run still `running` | re-derived `review.*` | `finish` |
| L12 | `running` | automatic run hit `transient` or `rate-limit` | `startedBy='auto'`, retryable (not stopped, timed out or over cost), retries left | `ready.backoff` | `finish` |
| L13 | `running` | any other failure | none | `failed` | `finish` |
| L14 | `running` | stop | the run belongs to this process | L13 on `close` | `Worker.stop` |
| L15 | `running` | restart, process gone, previous attempt not interrupted | none | `failed` plus a slot-queued restart retry | `recoverInterruptedRuns`, `interruptRun` |
| L16 | `running` | restart, process gone, previous attempt interrupted | none | `failed` | `recoverInterruptedRuns`, `interruptRun` |
| L17 | `running` | restart, process may be alive | none | `interrupted` | `recoverInterruptedRuns`, `interruptRun` |

In `server/lifecycle.ts` L11 to L13 are one row on the `finish` event and L15 to L17 one on `cut-off`, since the payload picks the outcome. Board sends either only while the run is `running`, and its card is then Running, because every other writer refuses a running card. The rows keep today's behaviour if a database edit moved the card anyway: `finish` moves it from whatever stage it is in, and `cut-off` closes the run and leaves the card alone. `interruptRun` cuts off one run the worker could not follow after a restart, as L17 when it could not confirm the run's processes are gone, else as L15 or L16.

### Review on any board

L20 to L26 describe eligibility and the stored review job, not an assumed visible sub-stage. The stage is derived afterwards: an open, pushed PR can keep `review.github` when its review begins, and restart recovery can requeue the job without the card showing `review.agent_review_queued` (`runs/I4`).

| Id | From | Event | Guard today | To | Writer today |
|---|---|---|---|---|---|
| L20 | eligible run, no current review job | begin agent review | still a candidate: auto-review on and turned on before the run finished; no job on the run unless it is requeued (a running job blocks too); no approval, `merge_failures` row, draft or requested comment. Not draining, and a board review slot and a machine agent slot are free | stored job `running`; visible stage re-derived | `beginAutoReview` (row L20, `begin-review`) |
| L21 | eligible run with an earlier handoff | keep the earlier handoff | the card's latest review job (by start time) is a hand-off from the work itself, not a reviewer failure; same card text; and either out of send-backs, that job is this run's own or this run is a CI fix or repair (the job may then be on any earlier run, not only the previous one), and only main moved; or (P13) that job is on an earlier run, still waits on a person, and every attempt since the review that wrote it (a copy's `reusedFrom`), this one included, is a proven automatic CI fix or conflict repair. A person's repair still keeps the hand-off through the first branch, as before P13 | stored handoff kept, with a card note; visible stage re-derived | `keepAutoReview` (row L21, `keep-handoff`) |
| L22 | stored review job `running` | verdict request changes | the reviewer has a send-back callback, not a local repair run, send-backs left | L10 (send-back), `review.rerun_queued`, or `review.person` with a handoff | `finishAutoReview`, `Worker.start`, `queueStart`, `handOffSendBack` (row "L22 hand-off", `send-back-handoff`) |
| L23 | stored review job `running` | needs a person, request changes with no send-back (none left, no send-back callback, or a local repair run), or failure | none; on a verdict other than approve, a local repair run's merge record is taken; a reviewer failure keeps it | stored job `needs_human`; visible stage re-derived, usually `review.person` | `finishAutoReview('needs_human')` (row "L22 to L24", `finish-review`), `takeRepairMerge` |
| L24 | stored review job `running` | verdict approve, on a local board, a PR board with no push callback, or a PR board whose dependent update was deferred during the review | none | stored job `approved`; visible stage re-derived, then L40 for a repair run; the deferred update then requeues the review (L27) | `finishAutoReview('approved')` |
| L25 | stored review job `running` | restart | first interruption | stored job `needs_human` with `requeued=1`; visible stage re-derived (`runs/I4`) | `recoverAutoReviews` (row "L25, L26", `recover-review`) |
| L26 | stored review job `running` | restart | second interruption | stored job `needs_human` without a requeue; visible stage re-derived | `recoverAutoReviews` |
| L27 | `review.*` without an open PR or override | parent merged, work updated from main | latest run in Review; no approval and no agent review running, otherwise deferred; skipped while the worktree is mid-merge or mid-rebase. Conflict reporting can happen before the final check. The clean Git write takes the `dependent-update` slot (P12), and its start (row "L27 write") rechecks the card and run, and defers on an approval or a running agent review, so a late one still defers the write. Another operation holding the slot defers it too. The write runs Git off the event loop (`applyCatchUpAsync`) | re-derived; a conflict records `merge_failures` (`review.merge_conflict`) | `Integration.updateDependent`, the `dependent-update` start (row "L27 write"), `requeueAutoReview` (row L27, `requeue-review`) |
| L27 again | `review.person` after a review with no verdict | a person's Review again | `Board.reviewAgainJob` finds the latest run's review stopped without a verdict, eligible for the review queue, on work unchanged since (Integration compares the worktree); the write rechecks the job (`needs_human`, `noVerdict`, not requeued, same fingerprint) in its transaction | stored job requeued with the stopped review in `retry`, with a card note; re-derived `review.agent_review_queued` | `reviewAgain` (row "L27 again", `review-again`) |
| L27 again cancelled | `review.agent_review_queued` or `review.agent_reviewing` holding a Review again | the work changed before the reviewer started | the job still holds that retry, waiting or running | stored job back to the stopped review, with a card note; re-derived `review.person` | `cancelReviewAgain` (row "L27 again cancelled", `cancel-review-again`) |
| L28 | adding: any `review.*` that meets the guards; deleting: any stage | add or delete a draft comment | both refuse while the latest run's agent review runs. Adding: card in Review on its latest run, no approval, no requested changes, the route's fingerprint matches; no cap on drafts. Deleting: it is a draft of this card, on any run, in any card status, with no approval in progress | re-derived (see Overlaps) | `addReviewComment`, `deleteReviewComment` |
| L29 | any `review.*` that meets the guards | request changes | the route's fingerprint matches; card in Review on its latest run, no approval or running agent review, not already requested, at least one draft and only on the current fingerprint | The drafts become requested. Then the route starts L10 (person) or L7, or notes why the start was refused; an unfinished dependency leaves the changes saved without a start. While `reviewWait='github'` it starts and queues nothing, notes that, and the card stays `review.github` | `requestChanges`, route `request-changes` |
| L30 | any `review.*` that meets the guards | accept findings | Integration: fingerprint matches (`delivery/I2`). Board: card in Review on its latest run, no approval or running agent review, no open PR, no changed files | re-derived `done.*`, normally `done.closed` | `Integration.acceptFindings`, `Board.acceptFindings` |

### Review on a local board

| Id | From | Event | Guard today | To | Writer today |
|---|---|---|---|---|---|
| L31 | `review.*` that meets the guards, including a queued agent review | approve | not a pull-request board, and GitHub main takes direct pushes or someone chose Local merge, no agent review running, no requested or draft comments, main checked out and current, no local changes in the way, fingerprint matches (`delivery/I2`), all before `commitReviewed`; then the candidate has commits main lacks (with nothing to commit, nothing was committed) | `review.approving`, which stays when a later step refuses (main moved, merged outside Topiary, or main's ignored files refuse the fast-forward, which leaves the merge prepared) and L32 retries it | `Integration.approve`, `checkLocalApproval`, `recordApproval` |
| L32 | `review.approving` | approve again (retry) | same run, worktree `HEAD` is the candidate and clean; a prepared head already on main completes only while main still points at it, and is refused once main moved past it | `review.approving` or `done.merged_local` | `Integration.approve` |
| L33 | `review.approving` | merge prepared | same approval, run and candidate, card in Review | same | `recordPreparedMerge` |
| L34 | `review.approving` | merge reached main | same approval and candidate for the latest reviewed run | `done.merged_local` | `completeApproval` |
| L35 | `review.approving` | merge conflicted | none | L37. `cancelApproval` clears an unprepared approval, and releasing the hold lets L37 try to start a repair. A prepared approval stays; its pending row refuses the repair claim (`runs/I1`), leaving the repair record unbound if L37 wrote one | `cancelApproval`, `Integration.recordConflict` |
| L36 | `review.approving` | merge check refused | none | re-derived after clearing an unprepared approval; `review.approving` on a retry of a prepared approval, which `cancelApproval` keeps | `cancelApproval` |
| L37 | `review.*`, local board | conflict found, at Approve or after main moved | for a repair: a starter is available, repairs left and this work's key not tried; the round and an unbound repair record are written before attempting the start. A slot refusal queues the repair; another refusal, including a pending approval blocking its claim (`runs/I1`), leaves the record unbound. The cap and already-tried key branches write no fresh record (`runs/I2`). After main moved, deferred to `conflict_checks` while an approval or agent review holds the card, and skipped while feedback waits or a PR is open or linked | L10 (local repair), `review.rerun_queued` at the run limit, or `review.merge_conflict` | `Integration.recordConflict`, `checkReviewConflict` |
| L38 | `review.approving` | withdraw | a pending approval whose prepared head, if any, is not on main | re-derived | `Integration.withdraw`, `cancelApproval` |
| L39 | `review.person` (`agent_approved`) | Approve all | job `approved`, recorded work matches; with no stored work, a legacy fingerprint matching today's run, tree and diff base is accepted | as L31 | `Integration.approveAgentApproved` |
| L40 | `review.person` (`agent_approved`), right after L24 on a repair run | repair merge | the repair record names this run with `ciFix=2`, no checks for a person, settings unchanged, the merge changes only conflicted files | `done.merged_local` with no human Approve | `mergeRepairedConflict`, `markAutoReviewMerged` (row L40, `review-merged`) |
| L41 | as L40 | repair merge fallback | checks for a person, settings changed, or the merge check refused | `review.person` (`agent_approved`) with a note; a new conflict goes to L37. This repair record is spent, so this run needs Approve. When a starter is available, L37 counts the round and writes an unbound record before starting or queueing the next repair, which may merge without Approve again. A refused start can leave it unbound. At the cap or with the key tried there is no fresh record, and the next merge needs Approve (`runs/I2`) | `mergeRepairedConflict` |
| L42 | `review.*`, `failed` | dismiss | none; the UI also exposes a conflict on a Review card with a prepared approval | re-derived; `merge_failures` is cleared. Conflict feedback and a queued repair are cancelled, but a prepared approval stays | route `DELETE conflict`, `clearMergeFailure` |
| L43 | `review.*`, `failed` | merge found outside Topiary | a local board that is not archived, no approval, not integrated, latest run unchanged and its status matching the card; the worktree is clean on the original card branch, and its `HEAD` is a later parent of a merge commit on main's first-parent line that changed the tree (a fast-forward or an `ours` merge does not count) | `done.merged_external` | `Integration.reconcile`, then row L43 (`external-merge`) through `recordExternalIntegration`; the guard also refuses while any operation holds the card |

Local Approve holds the card while Integration checks Git. The L31 check refuses a running agent review, requested changes and draft comments before committing. The later `recordApproval` row checks the latest run again; it refuses a pending approval, a running agent review or requested changes. Drafts are checked before the commit, not when recording its candidate.

### Review on a pull-request board

| Id | From | Event | Guard today | To | Writer today |
|---|---|---|---|---|---|
| L50 | `review.*`, latest run in Review; no wait is checked, so Approve while the PR waits on GitHub pushes again | Approve (push) | no override or running agent review; no requested or draft comments; fingerprint matches before the PR lookup and again after fetching, just before `commitReviewed` | `review.pushing` | route `approve`, `openPullRequest('operator')` |
| L51 | `review.agent_reviewing` | verdict approve | settings unchanged, no deferred dependent update, card in Review, no override | `review.pushing` with the job still `running` | `AutoReview.process`, `openPullRequest('agent-review')` |
| L52 | `review.*` with no explicit PR override, closed PR (`prClosedNumber`) or merged PR, whose latest run is not the pushed run (`prPushedRunId`); the guard reads no other stage, so an open PR sync found on the branch does not stop it | automatic PR, opened or updated as a draft | `awaitsAutoPullRequest` (not a CI fix unless the reviewer handed it to a person, finished after the opt-in, this run untried, under the push cap since the last push, no requested or draft comments, no agent review pending), agent slot claimed | `review.pushing` | `claimAutoPullRequest`, `AutoPullRequest` |
| L53 | `review.*`, open PR, latest run a CI fix not yet pushed | push the CI fix | see "Automatic PR feedback"; the sync pass continues without waiting on the push | `review.pushing` | `GitHubSync.pushCiFix` |
| L54 | as L53 | CI fix changed nothing | worktree `HEAD` is the PR head and clean; the run is still latest | re-derived; the run counts as pushed, keeping `prPushedSha` only when it already is that head | `record-pr-push` |
| L55 | `review.pushing` | push and PR succeeded | the operation still holds the slot and the run is still latest | link and push recorded together; re-derived (`review.github`, or `review.person` for a reviewer handoff). A person's Approve then resolves the run's handoff (row "L55 hand-off", `resolve-handoff`) | `push.end`, `resolveHandoff` |
| L56 | `review.pushing`, or Review readiness | hook refused | the operation still holds the slot, was not aborted, and the run is still latest; readiness skips this outcome during a restart drain; automatic send-backs share one cap, and an agent-review push settles its matching job first | L10 (hook fix), feedback waiting for capacity or dependencies, push feedback kept through a restart, or a note at the cap | `push.end`, `readiness.end` |
| L57 | `review.pushing` | push failed otherwise | none; the branch may already be on origin, with no PR linked | re-derived; the operator's Approve reports the error in its reply and push progress only, a CI fix or automatic PR writes `prError`, and the agent reviewer writes it to the job | `trackPush`, `recordPullRequestError` |
| L58 | `review.*`, open PR, whatever the wait | CI failed | see "Automatic PR feedback"; a sync's write is dropped as L63's is (P5) | `review.ci_fix` when the PR holds Topiary's push of the latest run, otherwise still `review.person`; then L10 (rework) | `recordCiFailure`, `startRework` |
| L59 | as L58 | PR conflicts with main | see "Automatic PR feedback" | as L58 | `recordConflictRepair` |
| L60 | as L58 | trusted `/topiary` request | see "Automatic PR feedback" | as L58 | `recordCommentRequests` |
| L61 | `review.*`, open PR | failures went stale, or a retry no longer holds (P11) | `source='ci'` only for stale failures; a P11 drop removes only the row it read | re-derived; the dropped row's CI or conflict round is given back, with a note for a P11 drop. A sync's drop carries its read and is dropped itself as L63's write is (P5) | `drop-feedback`, via `dropCiFeedback` and the sync's P11 checks |
| L62 | `review.*`, open PR | out of fixes or repairs | a sync's write as L58 | record the exhausted round and re-derive with `prError`: `review.person` when out of CI fixes; after conflict repairs run out, `review.github` only if the latest run is pushed and its checks are not failing | `markCiHandled`, `markConflictHandled` |
| L63 | any card | PR observed | P5: dropped when the link (`prOverrideUrl`, `prNumber`, `prUrl`, `prClosedNumber`, `linkGeneration`), the latest run, `prPushedRunId` or `prPushedHead` changed since the sync read the card, when the PR is in another repository than the card's link or board points at now, and while an approve, push or publish holds the card. A confirmed merge is not replaced by a stale OPEN poll. Sync calls it only for the cards `listPullRequestCards` selects: attempted Review cards, linked or not (the branch lookup links them), and Failed cards only while linked. Sync discards a PR lookup if the attempt count has changed | re-derived | `observe-pr`, via `recordPullRequest` |
| L64 | `review.*`, `failed` | PR closed unmerged | as L63; sync skips the PR in `prClosedNumber` only while the card is no longer linked to it; otherwise the same observation records the closed PR, and only a card in Review is failed | `failed` (a Failed card stays `failed`, with no event) | `observe-pr`, via `recordPullRequest` |
| L65 | `review.*`, `failed` | PR merged, merge on `origin/main`, proved (P6) | the card still waits on this very merge (`mergeUnsettled`: not settled under this PR number, not merged into local main, not flagged unproven), no pending approval, the sync's read unchanged (P5), and the proof names a run: `prPushedRunId` by push, the latest run by content. A reopened card settles its next PR in place of the earlier one, and sync skips the settled PR it is still linked to | `done.merged_external` in the transaction that takes the `cleanup` hold, then cleanup, skipped when the latest run is newer than the integrated one | `GitHubSync.mergeProof`, the `cleanup` start with `merge`, `removeWorktree` |
| L65 unproven | as L65 | PR merged, merge on `origin/main`, not proved | as L63, nothing holds the card, and the flag is not already set | the status is kept; `prMergeUnproven=1` (`review.merged_unproven` on a Review card) with one note naming the merge and why; nothing is deleted. Sync then leaves the PR alone until the link changes | `merge-unproven` |
| L66 | any but `done.*` and `archived`, `running` included | link or clear a PR | an empty value clears the link; a nonempty value must be a pull request URL in the board's repository | re-derived, with no `card_events` row; `prNumber` and `prUrl` follow the link, `prState`, `prChecks`, `prError` and `prUnresolvedThreads` are cleared, and `prPushedRunId`, `prCiPending` and `prClosedNumber` are kept | `setPullRequestOverride` |

### After Done

| Id | From | Event | Guard today | To | Writer today |
|---|---|---|---|---|---|
| L70 | `done.*` | `reopen` | as L1, latest run `review`, never integrated | re-derived `review.*` | `setStatus('ready')` |
| L71 | `done.*` | `reopen` | as L1, otherwise | `ready` | `setStatus('ready')` |
| L72 | `done.merged_local` | publish as a PR | a pull-request board, no override, still Done, and the same approved candidate still `merged=1`; a PR from the branch that merged with the candidate is linked instead of opening one (then L65), and one that merged without it refuses | re-derived `review.*` for the pushed approved run, for example `review.github`, or `review.person` when that run keeps a reviewer handoff or a newer attempt is the latest run | `publishLocalMerge`, `publish.end` |
| L73 | `done.*` | archive | none | `archived` | `setArchived` |
| L74 | `archived` | restore | none | `done.*` | `setArchived` |

## Start intents

Every intent ends in `claim`, which runs the shared checks: the card is not `running`, `interrupted`, `done`, `archived` or `triage`; all dependencies are Done or archived, including on retries; no approval is pending; the linked PR has not merged unsettled, and GitHub sync is not merging it; past an unproven merge (P6), only a `byPerson` start or an intent-less `queued` claim, since flagging the merge drops queued starts; no agent review runs; the board's run limit holds when pickup is on; and the machine limit holds unless `byPerson` (`runs/I3`). Each intent adds its own eligibility, which the plan keeps (`runs/I1` to `runs/I4`).

| Intent | Kind | Started by | `byPerson` today | Its own eligibility today | Pinned by |
|---|---|---|---|---|---|
| Person start | `person` | route `POST start`, and the replay of a start queued during a drain | yes | refused while `reviewWait='github'`; may claim during `ready.backoff` | GitHub wait: `github-pr-sync` "a manual start is refused while the card waits on GitHub CI", and during a drain `drain-start`; backoff: c1 |
| Person's requested changes | `requested-changes` | route `request-changes` | yes | feedback stays requested without a start while `reviewWait='github'` or dependencies are unfinished | `api` "requesting changes while the pushed PR waits on GitHub ...", for an open PR with pending checks and a merged PR, with and without a drain |
| Person recovery | `person-recovery` | none today: the UI and CLI post to `recover`, which has had no route since the route table (404) | yes, through `Worker.recover` | card and latest run failed with `invalid-history`, not draining | c1; the 404: `route-parity` |
| Pickup | `pickup` | `AutoPickup` | no | `status='ready'`, pickup on, no blocker, refusal or integration error, backoff elapsed | c1 |
| Hook fix | `hook-fix` | `startHookFix`, called by `sendBackHookFailure` and `AutoPickup` | no | `startHookFix` adds no status or feedback check of its own: it returns false while draining or blocked on dependencies, otherwise calls `Worker.start`, whose guards and `claim`'s apply. `AutoPickup` passes only Review cards with `push` or `commit` feedback (`listWaitingHookFixes`). | c1 |
| Restart retry | `restart-retry`, from the slot queue | queued by `recoverInterruptedRuns` | no; P13 counts it as a person's, since it may replay one | the first cut-off attempt in a row; started only while the card is still Failed (`runs/I4`) | c1 (L15, L16), m8 |
| Reviewer send-back | `send-back` | `AutoReview` | no | send-backs left, not a local repair run | `auto-review` "... or sends back too often ..."; `local-conflict-repair` "an agent reviewer asking for changes to an automatic repair ..." |
| PR rework | `rework` | `GitHubSync.startRework` | no | the card is still in Review when the callback runs | c1 |
| Local conflict repair | `conflict-repair` | `Integration.recordConflict` | no | repairs left, the work's key not tried | key: c1; cap: `local-conflict-repair` "after 3 automatic repairs ..." |
| Automatic rejected-session recovery | `recovery` | `recoverAfterRejection` | no | the failed run is not a recovery, Topiary did not end it, not draining | `worker` "a recovery that is rejected again stops ..." and "Stop with a rejected history ..."; draining: c1 |
| Retry without narration | `narration-retry` | `retryWithoutNarration` (calls `claim` directly) | no | output blocked with the narration instruction present (once), Topiary did not end it, not draining | `worker` "... retried once, without narration ..." and "Stop with an output-duplication block ..."; draining: c1 |

"c1" is `tests/lifecycle-c1.test.ts`. The other names are files under `tests/` and the titles of their tests. c1 also pins the shared checks, including the dependency gate.

m2 made the intent explicit: `Worker.start(card, intent)` and `Board.claim(cardId, intent)` take `{ kind, why, freshSession, recoveryOf }`, and the kind decides the rest, so the two can't disagree: only `pickup` is `startedBy='auto'`, and only `person`, `requested-changes` and `person-recovery` are `byPerson`. Since m8 a queued start keeps its kind (P10), and its consumer passes `fromQueue`, so the claim also checks the stored intent. `queued` is left only as an intent-less `claim`, as in tests; it counts as a person's for P13 but not for capacity. A refusal is a `LifecycleRefusal`, marked `wait` (keep the intent) for unfinished dependencies and a full run limit (`RunLimitError`), and `cancel` for the rest. `AutoPickup`'s slot queue and the drain replay keep a start the claim refuses with `wait`. Queued intents are in the next section.

## Queued starts

`queued_starts` has one row per card (`cardId`, `queuedAt`, `untilSlot`, `why`, and since m8 `intent`). A second queue request for a card is ignored, whatever its intent: the first row, its intent and its `why` stay. Any claim deletes the card's row, so a row never outlives the run it was queued after.

Since m8 (P10) a row keeps the intent that queued it until a claim takes it or something cancels it. `byPerson` follows from the intent, as for any claim, so a person's start or requested changes skip the machine limit (`runs/I3`) and the rest wait for it. `queuedRefusal` in `server/lifecycle.ts` is the one status rule (G5) both consumers check before any Git work and the claim checks again in its transaction:

| Intent | Queued by | Starts from |
|---|---|---|
| `person` | route `start` while draining | `ready`, `failed`, `review.*` |
| `requested-changes` | route `request-changes` while draining or at a run limit | `ready`, `failed`, `review.*` |
| `send-back` | `AutoReview` at a run limit | `review.*` |
| `conflict-repair` | `Integration.recordConflict` at a run limit | `review.*` |
| `restart-retry` | the cut-off (L15) | `failed`, so it stays one-shot (`runs/I4`) |

Every intent waits, keeping its row, on unfinished dependencies and while the card is in `review.github` (G4). A row of another intent, or a card outside its statuses, is dropped.

| Row | Consumed | Waits | Dropped |
|---|---|---|---|
| Drain (`untilSlot=0`) | at listen, the replay starts each with its intent; `claim` consumes the row | a wait above, a held worktree or a refused claim marked `wait` (`RunLimitError`) moves the row to the slot queue in place, with its intent (L7 defer) | missing cards and stale rows silently; other refusals with a note |
| Slot (`untilSlot=1`) | each `AutoPickup` tick; any `claim` deletes the slot row | a wait above, the board's run limit, the machine's limit unless `byPerson`, a refused claim marked `wait` | stale rows, board removed, other start errors (a send-back hands its findings to a person) |

A wait lasts only while its reason holds:

- Capacity ends when a run ends (E1).
- Draining ends at the restart.
- `review.github` ends when the PR fails, merges or closes. That can wait on a person (merging the PR), and on GitHub for a merge that never reaches `origin/main`. Such a card shows `github`, and the queued intent waits with it. E3 accepts that as a wait for a named person or outside action, not as progress Topiary owes.

The m8 migration gives each older row the intent its `why` names: a drain row is a person's start, and a restart retry keeps its intent only while its card is still Failed on the attempt the restart cut off. Any other row is cancelled with a note, rather than given an intent that could start paid work nobody can account for.

c6 pins the queue, including a drain start that waits on GitHub and moves to the slot queue as a person's. `tests/lifecycle-m8.test.ts` covers each intent's statuses, the waits, a waited start claimed exactly once, and the migration.

## Automatic PR feedback

These guards stop repeated paid work (`runs/I2`) and keep strangers from steering the agent. `GitHubSync.settle` runs in this order for an open PR on a Review card: the CI-fix push first, then comments, then conflict, then CI. It sends nothing back for a Failed card. While the latest review has an unresolved handoff, sync records the PR and its checks and handles explicit `/topiary` requests, but does not push a CI fix or start a CI or conflict repair. The guards below read stored facts, not the derived stage: a PR Topiary never pushed gets feedback too, while the card shows no wait.

### First admission

| Row | Guard today, in order |
|---|---|
| L53 and L54, CI fix result | Card in Review, latest run `review` with `ciFix`, not yet pushed, no override, no unresolved reviewer handoff. Then the unchanged check: if the worktree `HEAD` is the PR head and the tree is clean, the run is recorded as pushed with one comment (L54), before any approval or comment gate. Otherwise a push needs the `autoApprove` callback, no requested or draft comments, and no approval (L53). |
| L58, CI failed | Rework on, no override, a head, failures exist (otherwise L61), not a draft PR, head not already sent (`ciReworkSha`), while other checks run it waits until the newest failure finished 10 minutes ago, worktree exists at the PR head and is clean, under `maxCiReworks` (otherwise L62 with one comment). |
| L59, conflict | Rework on, no override, a head, no `ci` feedback waiting, worktree at the PR head and clean (or, with no worktree, the card branch at the PR head; the repair run checks it out again), `origin/main` not already in the head, GitHub reports `CONFLICTING`, head not already tried (`conflictRepairKey`, `!` for declined), under `maxConflictRepairs`, no unresolved reviewer handoff. The handoff is checked before a repair round is reserved. |
| L60, `/topiary` request | Rework on, no override, a head. The first look only sets the cursor (`prCommentsSeen`). A request counts only after the cursor, from an `OWNER`, `MEMBER` or `COLLABORATOR`, starting with `/topiary`. It is acknowledged once (`firstTime`). The worktree must exist at the PR head and be clean, otherwise one waiting comment is posted. `recordCommentRequests` moves the cursor in the same transaction. |

### Retry of stored feedback

When the first start hit the run limit, the feedback stays and a later sync retries the start.

| Source | Retry | When it no longer holds |
|---|---|---|
| `ci` | if `ciReworkSha` is the head and `ci` feedback is waiting, `GitHubSync.retry` | a new head, run or link drops it before admission; a dirty or moved worktree or the cap drops it at the retry; either way with a note, and its round given back |
| `comment` | waiting `comment` feedback, `GitHubSync.retry` | dropped as for `ci`, with a note asking for the request again |
| `conflict` | after the admission's head and clean checks, `GitHubSync.retry` | a new head, run or link drops it before admission, with a note, and gives the round back; a dirty or moved worktree at the same head holds it, as before m6 |

P11 (m6, done): a retry revalidates before it starts paid work. The feedback row stores its source, head, the card's latest run when it was stored, and the PR it was judged on (`ci_feedback.runId` and `prNumber`). Each pass, before any admission gate reads `ciReworkSha` or `conflictRepairKey` or checks the worktree, `GitHubSync.dropStaleFeedback` drops a waiting row whose PR head, run or PR link moved on, with a note and its round given back; admission then reads the card afresh, so a new head is a first admission charged once. A retry starts only while that still holds, the cap holds, and the card worktree is clean at the head. Otherwise `GitHubSync.retry` drops exactly that row (`drop-feedback`) with a note. Every sync drop, including the stale-failures drop on green checks, carries the sync's read: it writes nothing when the card moved past that read or an approve, push or publish took it meanwhile (P5). The rework's claim then refuses unless the card is still in Review on that run and still stores that very row, and takes the row in the claim's transaction, so a reserved round is never charged twice. A start that fails before Pi gives a taken CI or comment row back (`restoreFeedback`, which leaves newer feedback alone). `tests/lifecycle-m6.test.ts` shows changed or superseded work starts no rework.

The link is the PR number, not P5's `linkGeneration`: a sync writes its observation after its send-back, so a pass that links the PR it judged would make the row stale at once.

Existing negative tests that must keep passing through m5 and m6:

- `tests/github-pr-sync.test.ts`:
  - "a draft PR failing CI is not sent back until it is marked ready"
  - "a PR failing CI goes back to the agent with the failures, once per pushed commit"
  - "CI fix runs retry a start that failed, stop at the limit, and leave work the operator is changing alone"
  - "a CI fix run that changes nothing says so on the PR and the card, once"
  - "any conflict is attempted, and an agent that leaves it alone says so on the PR once"
  - "after three automatic conflict repairs a person is told, once"
  - "topiaryRequests: reads /topiary comments from trusted authors, and whole reviews opened that way"
  - "an /topiary comment on the PR sends the card back once, and its result waits for Approve"
  - "a /topiary request the card can't take yet is acknowledged and explained on the PR, once"
  - "a sync that read the Failed card before it ran again does not link the closed PR back"
- `tests/github-pr.test.ts`: "an unsafe worktree (rebase in progress, detached HEAD) is not merged into and keeps its work".
- `tests/local-conflict-repair.test.ts`: all of it.

## Holds

Operations that await, or write Git state outside a transaction, take a per-card hold through `Lifecycle.begin(cardId, kind)`, kept in memory. One server owns the data directory (`server/lock.ts`). Push intents cover restarts.

A hold is taken before the operation's first Git write and released in `finally`. Guards read holds like stored facts. The model check does not assume releases happen: it checks them (E4).

A card has one operation slot, and a hold is the token for it. Every input reaches the owner as a typed `LifecycleEvent`: a person's action, a claim, a run finishing, a verdict, a sync observation, an operation's outcome, or a recovery. m0 defines the actions the policy table names, each operation's start (its kind) and its outcome (`<kind>.end`); each m card adds its writers' events with their payloads. m1 split a person's `setStatus` into `move-to-ready`, `move-to-triage`, `mark-done` and `reopen`, so each row of the table is one event, and added `restore` and `resolve`. m2 gave `claim` its intent and run slots, and added `finish` and `cut-off`, which carry the run they end. `apply` and `applyWhenFree` take actions only, and `begin` and `beginWhenFree` take operation kinds only; each refuses any other event at runtime as well as in its types, before it can wait on or abort a holder. `apply` stays synchronous, one transaction with no await. A transition's write may not return a promise: the writer type refuses an async function, and `apply` refuses one a cast lets through and rolls back. A write may not reach the owner for its own card: `begin`, `end` or `apply` called from inside a write on that card is refused and leaves the slot as it was, so a start cannot take a second token and an outcome cannot end its operation twice. A long operation calls `begin(cardId, kind)`, which takes the slot, applies the start's transition, and returns an `Operation` token holding the facts it read and an `AbortSignal`. A refused start leaves the slot free. It ends with `end(op)`, the only way to apply an outcome, which applies the outcome's transition and frees the slot, even when the outcome is refused. The `Operation` is frozen, and only the object that holds the slot, with the slot's token, ends it: an ended operation, or a copy with the same token, is dropped and `end` returns false (N7). `beginWhenFree` and `applyWhenFree` wait out, or abort, a holder the policy table says to, then begin or apply in the same synchronous step as their last slot check, so nothing takes the slot in between.

An action with no row from the card's stage is refused; a start or outcome with no row writes nothing and still takes or frees the slot. Every status change a transition writes, on any card, must end with a reason that is not blank by JavaScript's whitespace rule, including one the write set itself. The transition's reason fills each blank `card_events` row the status trigger adds, and when it is blank or missing too, the transaction rolls back (N6).

What a new event does while the slot is taken is a policy table, written as data so the model check reads the same rules: refuse, wait, or preempt. It is the last column of the table below, and `slotPolicy` in `server/lifecycle.ts`. An event a row leaves out goes ahead, except the start of another operation: a card has one slot, so any start a row leaves out is refused (N3). Push and publish share one row, the union of both rows below and P3's list. Events never wait in a per-card line: Close during a push is refused (P3), and a claim during a readiness check preempts it. The evaluation behind this choice, and why a per-card event loop and a durable inbox were rejected, is in the vault note `Topiary/Per-card event queue evaluation.md`.

| Operation | Hold | Taken | Released | Refused or deferred while held |
|---|---|---|---|---|
| Local Approve, retry, Approve all, repair merge (L31 to L41) | `approve` | before its first Git call, including the checks before `commitReviewed` | after any push of main, or on refusal; before a conflict repair tries to claim | claim, close, `setStatus`, comments, request changes, Accept report, readiness, dependent update, a second approve |
| PR push by any path (L50 to L53) | `push` | before the first GitHub check; automatic PR drafting reserves an agent slot but does not hold the card | after the outcome event (L55, L56 or L57) | a second operation, claim, close, `setStatus`, override, comments, Request changes, Accept report, archive, reopen, readiness, dependent update |
| Publish a local merge (L72) | `publish` (same policy as `push`) | before the fetch, while the card is still Done | after `publish.end` | same as a PR push, including archive and reopen |
| Merge cleanup (L65), and `FinishedWorktrees` on a Done or archived card | `cleanup` | for a merge, in the transaction that marks the card Done | after the last Git delete, or when cleanup gives up | reopen, claim, publish, readiness, dependent update, approve |
| Readiness hook check | `readiness`, preemptible worktree hold | before `checkHooks` stages and commits | after Git stops, in `finally` or through the L56 outcome | a claim (person or automatic) or Close aborts it and waits for release before retrying its guards; push and local Approve wait without aborting it |
| Dependent update write section (L27) | `dependent-update`, a worktree hold | at the recheck before the write's first Git call, in the start's transaction | after the index reset, or when the write fails, in `finally` | claim, approve and push wait; another start (readiness included) is refused; no agent review begins (`reviewable`); the update itself defers when held |

### Handing off without bypassing guards

When a hook refusal can be sent back, the outcome settles any matching running agent review as `needs_human`, records the feedback, and tries L10 in the same transaction. It ignores only its own token when checking the claim; dependencies, approvals, other review jobs, and capacity still count. If capacity or dependencies block the claim, the feedback stays in `ci_feedback` for AutoPickup instead of adding a `queued_starts` row. The worker launches the claimed run only after the transaction.

If a restart drain prevents a push refusal from starting a hook fix, the push still records its feedback for AutoPickup. Readiness is different: a hook refusal during drain saves no check result or feedback and starts no fix. The next server checks again, as pinned by [`tests/readiness-drain.test.ts`](../tests/readiness-drain.test.ts). Aborted readiness checks also write no refusal or result.

Readiness and all automatic PR push paths share a streak, capped at `loopGuards.hookSendBacks` (`runs/I2`). The durable `hook_fix_runs` marker counts consecutive hook-fix claims, not retries of feedback while capacity is full. At the cap, the agent-review handoff keeps the redacted hook output in the review job instead of creating retry feedback. A person's Approve may still push and ask for another fix at the cap.

PR Approve rechecks the fingerprint after the PR lookup and fetch, before staging anything in the card's index (`delivery/I2`). The separate tree check in `commitReviewed` still protects against edits during staging.

c4 and `tests/lifecycle-m4a.test.ts` cover the second push and claim refusals, a hook refusing an agent-reviewed push, the shared cap, archive during publish, and a worktree edit during the PR lookup. They also cover person and pickup claims that abort readiness, an Approve that waits for readiness, and a CI-fix push that does not delay another card's sync.

### Push intents across a restart

Before a push or publish writes to GitHub, its holder records a `push_intents` row. It names the card, operation (`review-push` or `publish`), remote, run, `pushedBy`, authorized `candidate`, and the `approvalCandidate` for a publish. `expectedHead` is the exact branch tip the operation intends to put on the PR. It can be a scratch merge of the approved commit with the remote branch, or the branch head already ahead on origin. The push receipt records `remoteHead` and whether Git moved the branch. A successful outcome stores `cards.prPushedHead` and deletes the intent in the same transaction.

`prPushedHead` records the head that holds the run's work, including an unchanged CI fix (L54). It is not `prPushedSha`, which proves Topiary moved the branch for that run (`delivery/I5`). An unchanged run (a CI fix or conflict repair, whoever started it) keeps the earlier push's `prPushedSha` when it is exactly the PR head, since that commit holds the run's work and Topiary's push put it there; any other head gets none. A push that finds origin already at its commit keeps that proof the same way, whichever run recorded it, so the agent reviewer's no-op push and L54 agree in either order. Recovering without a receipt can prove the head at the PR, but does not grant auto-merge authority. Publication retains existing SHA proof only if it names both the approved run and the published head. Existing cards get no inferred head from the migration.

GitHub sync takes an inventory of idle intents before fetching, on its first pass after startup and on later ticks. It includes Done cards awaiting publish. An observation applies only to the same intent, while the card is free and still has the authorized run or local approval. Recovery never sends a push, opens or marks a PR ready, or starts a run.

For a matching open or merged publish, recovery takes the publish slot and restores the worktree asynchronously if needed. Once checkout succeeds, L72 checks the intent, approval, and remote again and puts the card back in Review. Failure before that write leaves the card Done and the intent pending. Both live publish outcomes also check the board's remote before writing.

| What sync finds | Review push | Publish |
|---|---|---|
| The fetch or PR lookup failed | keep the intent, retry next tick | keep the intent, retry |
| Open PR at `remoteHead`, or `expectedHead` if the receipt was lost | record the push for `runId` | complete L72 |
| Merged PR at that exact head, even if GitHub deleted the branch | record the push, then pass the merge to normal settlement | complete L72, then pass the merge to normal settlement |
| PR closed at that exact head after the operation began | record the push, then L64 | delete the intent and note that the local merge is still Done |
| No matching PR and origin contains `candidate`, including an origin branch that moved ahead | note once; a person's Approve can continue | note once; a person can Publish again |
| Lookup succeeded but neither a matching PR nor a branch containing `candidate` remains | delete the intent with a note; current state cannot prove a push | delete the intent with a note |

A different PR head, even a descendant, does not prove that PR is the outcome of the intent. Ordinary sync leaves a card with an unresolved intent alone, except when its already-linked PR closes or merges at a different head. Sync discards that intent and settles the link without recording a new push, even if branch lookup found a different PR or nobody pressed Approve. A PR already closed when the operation started is not a recovered outcome. The restart cases live in `tests/lifecycle-m4b.test.ts`.

## PR settlement and cleanup (`delivery/I3`)

`settle` reads each card at the start of a sync, awaits GitHub, then writes. Each PR observation carries that read and is dropped if the card changed since (m5a, below). A merge verified on `origin/main` is then proved and settled (m5b, below). Separately, `FinishedWorktrees` removes the worktree folder (never the branch) of any Done or archived card whose worktree is clean and on its card branch, at startup and hourly, under the same lifecycle `cleanup` hold (a `cleanup` start with no merge, which only a finished card with no pending approval may take); `restoreWorktree` checks the branch out again when the card runs or reopens to Review.

Before each write for a merged PR (no merge commit, waiting for `origin/main`, and settlement), `settle` re-reads the card's status, PR link, pushed run and latest run. If any changed since the sync read the card, it writes nothing and the next sync decides again, and the settlement's own guard checks the read once more in its transaction. On graceful shutdown, the server starts no new removal and waits for removals in progress before releasing the data-directory lock. A Done card can't start a run without a reopen.

Before m5b, `recordPullRequestMerge` named the latest run as integrated, and `removeWorktree` force-deleted the branch (`wt remove --force-delete`, or `git branch -D`) after a guard (`unmergedWork`) found no newer attempt and no dirty files, holding the card in Board's memory (`cleaningUp`) meanwhile. On a pull-request board, readiness commits each new run at Review. So an older PR that merges after a newer run can delete committed, unpushed work.

### Observations (m5a, P5)

Every sync result is an observation that carries what the card looked like when it was read: the link (`prOverrideUrl`, `prNumber`, `prClosedNumber`), `linkGeneration` (a new column, incremented by every override change and every new PR link), the latest run id, `prPushedRunId` and `prPushedHead`. It also carries what GitHub said: the PR's repository and number, the state, `headRefOid`, the merge commit, and the checks.

`apply` drops the observation when any of the card-side values changed. The PR number alone is not enough, because the same PR gets new heads. An observed head that differs from `prPushedHead` with nothing else changed means someone else pushed. Its state and checks are recorded, and the first-admission guards already refuse automatic feedback for it.

As built (`observe-pr`, row "L63, L64"):

- The card side is `Lifecycle.linkRead`: `linkGeneration`, `prOverrideUrl`, `prNumber`, `prClosedNumber`, the latest run id, `prPushedRunId` and `prPushedHead`. `settleCards` takes it for every card before the PR lookup, and every `recordPullRequest` in `settle` and `autoMerge` passes it. A failed lookup's `prError` note (`settleCards`' per-card catch, a plain write) has the same guards: it is skipped when the read changed, when the board's remote is no longer the one queried, or while any operation holds the card. The other sync `prError` notes report Topiary's own actions (a fix run that could not start, a CI fix push, a refusal before a sign-out), not something read from GitHub. `prUrl` is covered by `linkGeneration`, which a trigger moves on whenever `prNumber`, `prUrl` or `prOverrideUrl` changes, whoever writes it.
- The repository is checked against the card as it is now: the PR's URL must name the override's repository, else the board's remote. A remote changed during the lookup drops the result.
- One exception keeps a sync's own work: a push recorded since the read at exactly the observed head (an unchanged CI fix counted as pushed, L54) agrees with the observation, so a change to `prPushedRunId` and `prPushedHead` alone does not drop it. A new run still does.
- When the sync's merged-PR freeze links the card, the sync takes a new read from that write, and its later writes and `stale()` compare against it. `stale()` now compares the whole read as well as `mergeState`.
- The slot policy refuses `observe-pr` while approve, push or publish holds the card, and `settle` already returns while any hold is taken. The result is dropped, not queued; the next sync reads again.
- Since m6 the sync's feedback writes (`pr-feedback`, `feedback-cursor`) carry the same read and are dropped the same way. Their guard checks the approve, push and publish holds itself instead of the slot policy, because Integration's local conflict repair records its feedback while it holds `approve`, with no read to compare.
- `closePullRequestUnmerged` is gone: the CLOSED observation fails a Review card in the same write, with the same note and event reason.
- A push or Approve that finds the branch's PR merged and unsettled no longer writes the PR fields under its own hold. It ends the operation with a `merged` outcome, which `push.end` writes for a Review or Failed card.
- The merge commit is not compared: GitHub's state and `headRefOid` are, and m5b proves the merge.

### Merge settlement (m5b, P6)

A merge verified on `origin/main` settles one of three ways (`GitHubSync.mergeProof`):

1. Proved by push: `prPushedHead` is set, and the PR head is or contains it. The integrated run is `prPushedRunId`.
2. Proved by content, for links and overrides with no pushed head: the card's worktree exists, is clean (untracked files included), and its `HEAD` and the branch tip are inside the PR head. The integrated run is the latest run.
3. Not proved: no run is guessed and nothing is deleted. The card keeps its status, with `prState='MERGED'` and `prMergeUnproven=1` (row "L65 unproven"; `review.merged_unproven` on a Review card, with no wait and no review action), and one note names the merge and why it is unproven. The same write drops the card's queued start, which was decided without the merge. From then on the card is not `reviewable`, so no agent review is queued or claimed for it, and `claim` refuses every automatic start (a reviewer send-back, CI, hook or conflict rework, pickup). A review already running when the merge is flagged hands its requested changes to a person instead of sending the card back. `mergeUnsettled` is false for it, so the push paths' merged-PR refusal gives way to a refusal that says what to do. The person closes the card, which keeps the work, or runs it again: the run sets the PR aside in `prClosedNumber` as it does a closed one, and clears an override that links it, which a closed PR keeps, so sync and the push paths leave it alone and Approve opens a new PR. A new link or override clears the flag too.

Cases 1 and 2 start a `cleanup` operation carrying the merge. Its start is row L65: it records `external_integrations` and moves the card to `done.merged_external` in the transaction that takes the hold. If the latest run is newer than the integrated one, the note names the attempt the merge left out, and cleanup is skipped.

### Cleanup (m5b, P6)

Cleanup runs under the `cleanup` hold, taken in the transaction that marks the card Done, so reopen, claim, publish, readiness, dependent update and approve are refused until it ends. It has two steps (`removeWorktree`). The model check covers the hold's policy and release; the steps themselves are Git calls, and the m5b tests change the worktree between them through the `cleanupChecked` hook, with no real wait.

1. Check: the worktree is clean (untracked files included), and its `HEAD` and the branch tip are inside the PR head. A detached `HEAD` counts as the worktree's `HEAD`. Ignored files hold no work and go with the worktree.
2. Delete, rechecking right before the first Git write. Without Worktrunk, run `git worktree remove` without `--force` (Git refuses a dirty worktree), then `git update-ref -d refs/heads/topiary/<id> <checked tip>` (Git refuses if the tip moved). With Worktrunk, run `wt remove --no-delete-branch` without `--force`, then the same `update-ref -d`. Neither path force-deletes the branch any more.

Any failure keeps what is left, with a note, and releases the hold.

### Regression tests

m5a, in `tests/lifecycle-m5a.test.ts`:

- A same-PR stale observation: sync reads PR #1 at head A, Topiary pushes run 2 as head B, and the result for head A arrives. Nothing is written.
- A sync response arrives after the override changes. Nothing is written.

m5b, in `tests/lifecycle-m5b.test.ts`:

- An older PR merges after a newer run. Run 1 is integrated, and run 2's commit stays on the kept branch.
- A mutation between settlement and cleanup. Reopen and claim are refused during the hold, and an untracked file or a commit made between check and delete keeps the worktree and branch. The test injects the edit through the `cleanupChecked` hook, with no real wait.
- A merge with no recorded pushed head: proved by content (Done, cleaned), and not proved (`review.merged_unproven`, nothing deleted, one note, cleared by a new link or a rerun). A push to the unproven PR is refused with what to do.
- An unproven merge linked by override: a rerun clears the override and sets the PR aside, sync leaves it, and Approve opens a new PR.
- An unproven merge is not queued or claimed for agent review, drops its queued start, and refuses every automatic start. A review that asks for changes after the merge was flagged hands them to a person.
- A dirty worktree under a merged PR is kept, with and without Worktrunk.
- Ignored files go with the worktree; a detached `HEAD` with a commit the merged head lacks keeps the worktree and branch.
- c4's L65 test now expects the pushed run to be integrated by push, and the latest by content. `tests/merge-cleanup-guard.test.ts` keeps the cases `unmergedWork` used to cover, with a recorded push the merged head lacks now unproven.

## Planned guard changes

| Id | Change | Subtask |
|---|---|---|
| P1 | `setStatus` and `closeReview` refuse during `review.agent_reviewing` (G1). Done in m1: the guard reads the latest run's running review job, as `claim` does, so it also refuses on an open, pushed PR whose stage stays `review.github` while the review runs | m1, done |
| P2 | Adding or deleting comments, requesting changes, `recordApproval` and `Board.acceptFindings` refuse while the latest run's agent review runs (G1), even if the card still waits on GitHub. Local Approve keeps its pre-commit guards: the lifecycle checks the card and run, and Integration checks Git. | m3, done |
| P3 | `push` hold: a second push, claim, close, `setStatus`, override, archive and reopen refuse while a push or publish holds the card (G3). The operator's PR Approve refuses during an agent review (G1). | m4a |
| P4 | `recordPullRequestPush` refuses a run that is not the latest (G6) | m4a |
| P5 | Sync observations are dropped when the link or push generation changed | m5a, done |
| P6 | Merge settlement proves the run or names none, and cleanup deletes only accounted work, rechecked at each Git write | m5b, done |
| P7 | PR Approve rechecks the fingerprint after its last await, before `commitReviewed` | m4a |
| P8 | Hook refusals hand off through an outcome event that settles the review job, and automatic hook send-backs share one capped streak | m4a |
| P9 | Push intents recover publish and Review pushes after a restart | m4b, done |
| P10 | Queued intents keep their row, intent and `byPerson` until claimed or cancelled. Every intent waits while the card is in `review.github` (G4), with one shared status rule (G5). Done: `byPerson` follows from the stored intent rather than a column of its own | m8, done |
| P11 | Retries of stored feedback revalidate the head, clean worktree, run, override and cap | m6, done |
| P12 | Readiness and the dependent update take worktree holds, and claim and close preempt readiness | m4a for readiness, m9 for dependent updates, done |
| P13 | L21 also keeps the earlier handoff when the new attempt is an automatic CI fix or conflict repair and that handoff still waits on a person, so no paid review repeats findings nobody has read | m7, done |

P13 (m7, done): a run records whether it is provably Topiary's own (`runs.byPerson=0`, set by the claim from its start intent: pickup, hook fix, send-back, rework, conflict repair or automatic recovery). Every other start counts as a person's: a person's start, requested changes or recovery, and a restart retry or narration retry, which may replay a person's start. Since m8 a queued start keeps its intent, so a queued send-back or conflict repair is Topiary's own too. Runs from before the column count as a person's too. `runs.ciFix` alone cannot tell, since a person's Fix conflict with Pi, or a queued start that takes waiting conflict feedback, is a repair too. P13 keeps a hand-off on an earlier run without a review, even when the card has send-backs left or the fix changed the card's own files, while the hand-off is still `needs_human` with its text and every attempt since the review that wrote it is a proven automatic CI fix or conflict repair. The scan starts at that review's run, not at a copy of it, so a person's attempt that a copy was kept for still ends the wait. A person's start, or their Approve resolving the hand-off, ends P13's wait. P13 adds no keep for a person's start, but it does not take away the older one: out of send-backs, a person's repair that changed only main still keeps the hand-off through L21's first branch, as it did before m7. The card text must still match. `tests/lifecycle-m7.test.ts` shows the lifecycle guard. `tests/auto-review.test.ts` expects a CI fix after a kept automatic repair to keep the hand-off; a queued start with conflict feedback, and a CI fix after a person's kept repair, to be reviewed; and a person's only-main-moved repair to keep it.

## Guard matrix

| Fact | Checked by | Not checked by |
|---|---|---|
| Agent review running (G1) | `claim`, `setStatus` and `closeReview` (P1), `Integration.approve` (row "L31 check"), `Board.acceptFindings`, `recordApproval`, `requestChanges`, `addReviewComment`, `deleteReviewComment` (P2), the operator's PR Approve (the `push` start, row "L50 to L53"), `updateDependent` and `checkReviewConflict` (defer) | `setPullRequestOverride` |
| Approval in progress (G2) | `claim`, `setStatus`, `closeReview`, `Board.acceptFindings`, `requestChanges`, `addReviewComment`, `deleteReviewComment`, `recordApproval` (pending row only), `pushCiFix`, `updateDependent`, `checkReviewConflict`, `listExternalMergeCandidates` | `setPullRequestOverride` |
| Push, publish or cleanup in progress (G3) | the slot policy blocks competing pushes, claims, close, archive, reopen, and the other actions listed under Holds; PR sync and dependent checks defer while a card's worktree is held | none: since m5b merge cleanup and `FinishedWorktrees` take the lifecycle's `cleanup` hold |
| PR waiting on GitHub (G4) | routes `start` and `request-changes`, the `AutoPickup` slot queue and the drain replay (`queuedRefusal`, P10), and a claim taken from the queue | `Worker.start`, so hook fixes can start beside a waiting PR |
| Which statuses may start (G5) | `claim`, and for a queued start `queuedRefusal` by intent (P10), in both consumers and the claim | `Worker.start` and `queueStart` refuse only `triage`; `Worker.start` does so before its workspace checks, so a Triage card is told that first, and the claim refuses it again |
| The acted-on run or PR is current (G6) | `recordApproval`, `completeApproval`, `acceptFindings`, `requestChanges`, `addReviewComment`, `recordExternalIntegration`, `record-pr-push` and the push outcome, `recordPullRequest` from a sync (P5), merge settlement (P6), the CI, conflict and comment feedback a sync writes (P5) and their retries (P11) | `deleteReviewComment` takes a draft on any run |

d1 removed the checks the old writers made before `apply` that only repeated a row's guard: `setPullRequestOverride`'s Done and merge checks (row L66), `Integration.acceptFindings`' running agent review check (row L30), and `publishLocalMerge`'s board, status and link checks, which the `publish` start (row "L72 start") now makes in the same words, except that the link refusal names the branch as `topiary/<card id>`, since a guard reads facts without the card's id. `Board.mergeUnsettled`, a second copy of the facts' `mergeUnsettled`, went with them. Review again, its cancellation and a conflict repair's settlement now write through the owner too (rows "L27 again" and "L27 again cancelled", and `Lifecycle.settleConflictRepair`).

The checks left before a row look the same but do a different job, so they stay:

- An approval-in-progress check before Git work: the comment, request-changes and PR-draft routes and `Integration.acceptFindings` take a snapshot (`git add` into a scratch index) that must not run beside Approve's clean filters. The row refuses again in its transaction.
- A deferral before Git work: `updateDependent`, `checkReviewConflict` and a sync's merged-PR settlement put off work while the card is held, an approval is pending or its review runs, then recheck at the write.
- A choice of outcome: `pushCiFix` skips a CI-fix push while an approval is pending rather than recording the push start's refusal as a PR error.
- The `start` and `request-changes` routes' GitHub wait (G4), which no row makes for a person's start.

## Rules

What must never happen:

- N1. A card has two runs running at once (`runs/I1`).
- N2. A run starts from `triage`, `done`, `archived`, `interrupted`, `review.agent_reviewing`, `review.approving` or `review.pushing`, except through an outcome event that releases the operation's own hold (`runs/I1`).
- N3. Two holds on one card overlap, apart from a preemptible readiness hold being aborted.
- N4. A card reaches `done.merged_*` without a merge recorded in `approvals.merged=1` or `external_integrations`. The record is evidence of the merge, not its authorization. Two merges happen without a human Approve, both allowed by `delivery/I5`, which replaced `delivery/I1`: GitHub sync's automatic merge of an agent-approved pull request, and L40, the local conflict-repair merge.
- N5. A card leaves `review.approving`, `review.pushing` or the cleanup hold except through that operation's own outcome. After Approve records the merge and marks the card Done, or during cleanup, archive and restore can hide or show it without reopening it.
- N6. A top-level stage changes without a `card_events` row that has a reason. Every status row a transition writes needs one, including another card's and one whose card ends where it started.
  - An event that changes only a review sub-stage adds a note where the table says so: a queued send-back, a hook refusal, a conflict sent back.
  - Derived changes carry no record: backoff expiry, board settings toggles, main moving. They are not events.
- N7. A completion writes for a run, approval, push or PR link that is no longer current. Every multi-step operation's final event carries the generation it read, and `apply` compares it.
- N8. Topiary deletes a worktree or branch holding work the verified merge does not contain (`delivery/I3`).

What must eventually happen, on fair executions:

- E1. A `running` card reaches `review.*`, `failed`, `ready.backoff` or `interrupted`.
- E2. `review.agent_reviewing` ends.
- E3. A queued start is claimed or cancelled, or it waits on a named person or outside action (see "Queued starts").
- E4. Every hold is released and every push intent is settled.

"Fair" means weak fairness for the steps Topiary controls or observes: a process exit, a Git or GitHub call returning or throwing, a release, and the recovery that follows a restart. Each must happen if it stays enabled. Person actions and GitHub's own decisions (merging, check results) get no fairness, because a person may never act. A restart itself gets none either: it drops every hold, so counting it as fair would pass a hold nobody releases.

## Model check

`tests/lifecycle.test.ts` checks the rules on an abstract model, in plain TypeScript. It searches guarded facts and interleavings of step-split operations, not stage-to-stage edges, because a stage walk cannot see two claims, a stale completion, or a lost release.

m0 checked the slot alone, on an empty table. m1 added the card. The model holds one card, every operation in `slotPolicy` (begin, wait, take a freed slot, end), every action a policy row or transition names, a late outcome carrying the last ended token, and a restart that keeps the card. The Approve checkpoint can mark the card Done before the optional push releases the hold. Each start, outcome and action goes through `decide`, the pure lookup `apply` uses, on the real table, and the model applies the effect it has learned for the row taken. A row it has not learned throws, and the test asserts every row is learned and taken somewhere, so later subtasks extend the model as they add rows. Until an operation's start has a row, the model begins it only where the Holds table takes it (Review, or Done for publish and cleanup). The search starts from a card in each status the moved rows read. It frees slots through `releaseSlot`, the function `Lifecycle.end` uses. It checks N3 and E4 per operation, N5 for the `approve`, `push`, `publish` and `cleanup` holds (a Done card under Approve or cleanup may be archived or restored, never reopened), that a card under agent review never moves (P1) while every other reaches Done (a running one once its run ends or a restart cuts it off), and fails when a release is dropped or a stale token frees a newer hold. Unit tests run `begin` and `end` on the real `Lifecycle` for every operation kind, including a refused start and a refused outcome. The state below is what the model grows to by m9. m8's rows (L7, "L7 defer", L8) move no card, and the model does not hold the queued intent: holding it took the search past its state bound, so `tests/lifecycle-m8.test.ts` tests each intent's statuses on the real claim instead.

The state holds:

- the card status and up to three runs;
- the approval, the latest job, the queued start with its intent, and the feedback with its run and head;
- the PR: none, open, closed or merged, with its head;
- `linkGeneration`, `prPushedRunId` and `prPushedHead`;
- the holds, the push intents, and which run's work is in the worktree and on the branch;
- the integrated run, and whether the worktree and branch exist.

The actors take one step at a time, and an operation that awaits is several steps:

- a person (start, close, `setStatus`, approve, request changes, reopen, archive, link a PR);
- pickup and the slot queue;
- the worker (spawn, then close);
- the reviewer (begin, then verdict);
- a pusher (hold, intent, lookup, push, PR, outcome, release, each able to fail);
- sync (read, then apply the observation);
- readiness (hold, commit, release, abortable);
- cleanup (check, then delete);
- a restart, which drops holds and live workers and runs recovery.

Every step uses `transitions` and `deriveStage` from `server/lifecycle.ts`.

The checks:

- N1 to N8 hold in every reachable state.
- Every stage is reachable from `triage`, and `done` is reachable from every stage.
- E1 to E4 hold on fair executions, with one goal per operation or intent, not per stage, so a counterexample names the operation that never finishes:
  - The test computes the strongly connected components of the reachable graph, restricted to states where the goal fails.
  - A state with no step is a deadlock, and a state whose only steps are unfair (a person, GitHub, a restart) can stall forever. Either is a counterexample.
  - Otherwise a component is a counterexample unless some fair step is enabled in all its states but taken on none of its internal edges. That component is an unfair loop, for example one that keeps choosing other steps while a release is available.
  - A component passes only when every state in it names the outside action it waits on (`person` or `github`). This is how E3 accepts a queued intent waiting on a person, and how recovery parks: a push intent whose fetch or PR lookup keeps failing names `github`, and one whose candidate is on origin with no PR names `person` (m4b). A retry loop that names nothing fails, however often it retries.
- One regression case per bug named above.

## Subtasks, in order

Each subtask is one card and one pull request. The c cards only add tests that pin today's behaviour, so they can run in parallel and change no code. Each m card moves one writer group into `server/lifecycle.ts`, flips the planned changes it names, and updates the c assertions those changes invalidate in the same pull request. The d cards remove what the moves left behind, and run last.

| Order | Id | What | Writer group | Depends on | Flips | Verified by |
|---|---|---|---|---|---|---|
| 1 | c1 | Pin creation, person moves, runs and start intents | L0 to L17, "Start intents" | none | none | `tests/lifecycle-c1.test.ts` passes on main unchanged |
| 1 | c2 | Pin review on any board | L20 to L30 | none | none | `tests/lifecycle-c2.test.ts` passes on main |
| 1 | c3 | Pin review on a local board | L31 to L43 | none | none | `tests/lifecycle-c3.test.ts` passes on main |
| 1 | c4 | Pin review on a pull-request board and automatic PR feedback | L50 to L66, "Automatic PR feedback" | none | none | `tests/lifecycle-c4.test.ts` passes on main, plus the existing negative tests listed above |
| 1 | c5 | Pin the review sub-stage rule | `reviewWait`, `reviewAction` | none | none | `tests/lifecycle-c5.test.ts`, a table test over every branch of "Review sub-stages today" |
| 1 | c6 | Pin queued starts and after-Done moves | "Queued starts", L70 to L74 | none | none | `tests/lifecycle-c6.test.ts`, including a drain start that hits a GitHub wait |
| 2 | m0 | Add `server/lifecycle.ts` with `readFacts`, `deriveStage`, the `LifecycleEvent` union, `apply`, the operation slot (`begin`, `end`, `beginWhenFree`, `applyWhenFree`) with its policy table, and an empty transition table, plus `tests/lifecycle.test.ts` with the model check | none moved yet | c5 | none | `deriveStage` reproduces c5 on every case; the model check runs on the empty table and reads the policy table; a mutation that drops a release fails E4, and a stale token's outcome is dropped |
| 3 | m1 | Person moves and card creation | `createCard`, `setStatus`, `moveToReadyWithDependencies`, `closeReview`, `setArchived`, `resolveInterrupted` | m0, c1 | P1 | c1 with the P1 rows updated |
| 4 | m2 | Claim, finish and restart recovery, with explicit start intents | `claim`, `finish`, `recoverInterruptedRuns`, `interruptRun` | m1 | none | c1, c6 |
| 5 | m3 | Comments, request changes, approvals, accept findings | the m3 row of the inputs table | m2, c2, c3 | P2 | c2, c3 |
| 6 | m4a | Every PR push path takes the `push` slot, readiness takes the preemptible `worktree` slot, hook refusals are handed off through outcome events, and sync starts a CI-fix push without waiting for it before checking the rest of the board | the m4a row, readiness | m3, c4 | P3, P4, P7, P8, P12 for readiness | c4 and the m4a interleaving tests, including a claim that preempts a readiness check |
| 7 | m4b | Push intents and `prPushedHead` | the m4b row | m4a | P9 | the m4b restart tests |
| 8 | m5a | Sync observations carry the link and push generation | the m5a row | m4b | P5 | the m5a regression tests |
| 9 | m5b, done | Merge settlement and safe cleanup | the m5b row | m5a | P6 | the m5b regression tests |
| 10 | m6, done | Automatic PR feedback and its cursors | the m6 row | m5b | P11 | c4 and the existing negative tests |
| 11 | m7, done | Agent review jobs | the m7 row | m6, c2 | P13 | c2 and a P13 test |
| 12 | m8, done | Queued starts keep their intent until claimed | the m8 row | m2, m7 | P10 | c6 and the m8 tests |
| 13 | m9, done | The dependent update takes the `dependent-update` slot | `updateDependent` | m4a, m8 | P12 for the dependent update | claim and approve wait for a dependent update's write section, and the update defers while the slot is taken (`tests/lifecycle-m9.test.ts`) |
| 14 | d1, done | Remove the guards the moves duplicated in the old writers | every row of the guard matrix | m1 to m9 | none | the full suite, with no lifecycle write left outside `apply` |
| 15 | d2, done | The ownership test: only `server/lifecycle.ts` writes an input in the inputs table | all | d1 | none | a test that fails on a write elsewhere; then promote the proposed `runs` invariant |

After m5b, redo "Push every attempt to its open PR" (card fddf0bdd, PR #168 closed) on top of the owner. Its reviews list the races it must not reintroduce: a squash merge deleting an unpushed attempt (N8), unapproved work reaching a ready PR, an automatic push undoing someone else's force-push, and findings posted after Close.

### Cases seen since the plan was written

- A conflict repair on an open PR merged main into the worktree and pushed nothing. On 1 December, PR #172 then merged on GitHub with that attempt unpushed, and the card went Done. A guard (`unmergedWork`) then kept the worktree and branch when the latest run was not the pushed one, or the worktree was dirty, and noted the attempt. m5b replaced it: proved by push, the integrated run is `prPushedRunId`, the note names the attempt the merge left out, and cleanup is skipped.
- While a reviewer handoff waited on a person, each automatic repair attempt got a fresh paid review that repeated the handoff (card cf67c9dd: three reviews, nobody had read the first). P13 in m7 covers it.

### Open questions from the last review

The agent reviewer's last pass on this plan raised these. Each belongs to the subtask named, which answers it with a test before it changes behaviour.

- m0, answered: the model check tracks E4 per operation and reports deadlocks and stalls as well as unfair cycles. A restart is not fair, and a test shows that counting it as fair hides a dropped release. Recovery parks only on a named blocker (see "Model check"). `tests/lifecycle.test.ts` covers each.
- m2, answered: the m2 inputs row now lists the `INSERT INTO runs` and both `repair_merges` writes in `claim`, which moved with it into L10. c1 pins them: "L10: claim refuses ..." checks that a refused claim adds no run, and "L10: a claim consumes either kind of queued start, binds a waiting repair merge unless a person started it ..." checks the binding and the delete.
- d2, answered in `tests/lifecycle-d2.test.ts`: all four writes are in `server/lifecycle.ts`: the `interruptions` counter in L25 and L26 (`recoverReview`), the `repair_merges` delete in L8 (`cancelQueued`), and the hook-feedback clears in `Lifecycle.clearFeedback` and `restoreFeedback`. The inputs table now names them. The scan found no other write to an input outside the owner. It did find columns the exceptions list had left out (`cards.updatedAt`, `repo` and `knownGapsPending`, a run's follow and cache columns, `humanChecksRevision`) and tables `readFacts` reads that the plan had not classified (`conflict_hotspot_card_files`). None of these can change the stage, so the list now names them. A purge of an archived card's attachments had written its history line through an old reason writer that only filled an empty reason. Since N6 every status row has one, so the line was lost. It is now a note.
- c2 settled L24, L28, L29 and the `done.closed` encoding in `tests/lifecycle-c2.test.ts`. c4 settled L62: running out of conflict repairs keeps the GitHub wait while checks pass (`tests/lifecycle-c4.test.ts`).
- m4a, answered in `tests/lifecycle-m4a.test.ts`: Approve and push wait for readiness to release its token, then revalidate. A person can retry Approve at the cap; automatic sources start no further paid hook fixes (`runs/I2`).
- m4b, answered in `tests/lifecycle-m4b.test.ts`: persist the authorized candidate and expected branch head before the first remote write. After an interruption before `remoteHead` is saved, only the expected head matches; a scratch merge can match, but a different PR head cannot, and origin ahead without a PR waits for a person.
- m5a, answered in `tests/lifecycle-m5a.test.ts`: every PR observation a sync writes compares the same repository, link, run and push generation, and is dropped while an approve, push or publish holds the card. The merged-PR writes compare the same read. The feedback writers a sync calls move in m6 with P11. `review.merged_unproven` needs `prMergeUnproven`, which m5b adds, so that half of the question moves to m5b: it takes precedence over the GitHub wait and clears on newer work or a new link.
- m5b, answered in `tests/lifecycle-m5b.test.ts`: non-forced Git removal deletes ignored files, which hold no work, so cleanup lets them go; a detached `HEAD` with a commit the merged head lacks keeps the worktree and branch, as do dirty files and moved branch tips. `review.merged_unproven` takes precedence over the GitHub wait and clears on a rerun or a new link (`tests/lifecycle.test.ts` and the m5b tests).
- m6, answered in `tests/lifecycle-m6.test.ts`: P11 retries only the current feedback row for the same source, PR, run and head, and consumes that row in the claim. A reserved CI or conflict round is not charged twice: the claim adds none, and a drop gives back only the row it removed.
- m8, answered in `tests/lifecycle-m8.test.ts`: the migration cancels legacy queue rows whose authorization it can't recover rather than giving them an intent that could start paid work, keeps person-origin starts (`runs/I3`), and binds a restart retry to its interrupted attempt (`runs/I4`). After the migration, a restart retry stays bound because it starts only from Failed and any claim deletes the row.
- N4: a merge record is evidence, not authorization. L40, the local repair merge with no human Approve, is allowed by the last sentence of `delivery/I5`, so its planned transition needs no new invariant.
