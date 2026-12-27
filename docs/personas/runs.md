---
domain: runs
owner: Tom
status: confirmed
---

## Scope

Starting, running and stopping agent work: \`claim\`, run states and restart recovery in \`server/board.ts\`, \`server/worker.ts\`, automatic pickup (\`server/auto-pickup.ts\`), and concurrency, limits and loop guards (\`server/repo-limits.ts\`). Closing, approving and merging belong to delivery.

## Invariants

What this domain refuses. Each id is written in full as `runs/I1` elsewhere. Ids are permanent; a retired invariant keeps its id out of use.

| Id | Rule | Sources |
|---|---|---|
| I1 | A card has at most one run at a time, and a card in Triage, Done or Archived, waiting on dependencies, or mid-approval never starts one. | [board.ts:1849](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L1849) |
| I2 | Every loop that starts paid work is capped, and the caps hold even with a board's limits off: a 60-minute limit on each agent session, the board's reviewer send-back limit (10 unless changed, 99 at most), 2 hook send-backs, 3 CI fixes, 3 failed pull-request conflict repairs (10 in all), 3 local conflict repairs in all, 3 automatic pushes, and a fixed backoff list for automatic retries. | [repo-limits.ts:18](https://github.com/aglowinthefield/topiary/blob/main/server/repo-limits.ts#L18), [repo-limits.ts:45](https://github.com/aglowinthefield/topiary/blob/main/server/repo-limits.ts#L45) |
| I3 | A run a person starts is never refused for machine capacity; only automatic work waits for an agent slot. | [repo-limits.ts:118](https://github.com/aglowinthefield/topiary/blob/main/server/repo-limits.ts#L118) |
| I4 | Topiary never resumes a run on its own, and retries a run cut off by a restart at most once. A run whose Pi outlived the restart is followed again, not restarted. When the cut-off run's Pi process is gone, its card goes to Failed and starts again once a run slot is free; a second cut-off attempt in a row stays in Failed for a person. A run whose Pi may still be running becomes Interrupted and waits for a person. A failed run waits in Failed. The only other automatic retry is an automatic run that hit a temporary provider error or rate limit, which goes back to Ready on a capped backoff. What a restart replays was decided before it (starts queued while the server drained), and a review it cut off is retried once, then left for a person. | [board.ts:509](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L509), [board.ts:536](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L536), [board.ts:1968](https://github.com/aglowinthefield/topiary/blob/main/server/board.ts#L1968), [auto-pickup.ts:7](https://github.com/aglowinthefield/topiary/blob/main/server/auto-pickup.ts#L7), [index.ts:981](https://github.com/aglowinthefield/topiary/blob/main/server/index.ts#L981) |
| I5 | Only `server/lifecycle.ts` changes a card's stage: card and run status, approvals, agent review state, queued starts, CI and PR feedback, and pull request status. Every start path shares one guard set, and each write checks its guards in the transaction that makes it. Migrations are the only other writers. Everything else may write only the fields the lifecycle plan lists as plain writes, none of which can change the stage. | [lifecycle.ts:1462](https://github.com/aglowinthefield/topiary/blob/main/server/lifecycle.ts#L1462), [lifecycle-d2.test.ts:97](https://github.com/aglowinthefield/topiary/blob/main/tests/lifecycle-d2.test.ts#L97), [lifecycle.md](../lifecycle.md#every-input-and-its-owner) |

## Proposed invariants

- The repository and card decide which checks run locally. Topiary does not add a full CI run to implementation, review or repair, even when a resumed session still has that instruction.

- A server restart never ends a card run off Windows and never applies a run's events twice: each batch of events is applied in the same transaction that records how far into the run's event log the board got, and a reattaching server replays up to that offset with effects off. `tests/run-reattach.test.ts` enforces it with a restart mid-run and a run that finished while the server was down.

- No attempt starts on a base main has moved past (origin/main fetched at start on a pull-request board, local main otherwise). `Worker.catchUp` brings the worktree up to date first, keeping uncommitted work uncommitted, or the prompt opens with `currentMainInstructions`. A conflict repair merges main as its task. `tests/fresh-base.test.ts` covers a send-back and a person starting another attempt; promote once a person confirms it.
- After a restart, Topiary follows or signals a run's live processes only if the run's launch record names the server's own data folder. Otherwise it leaves them alone and marks the run Interrupted with the reason. `tests/copied-database.test.ts` enforces it.
- Stop and the run timeout end the whole process tree, so no tool keeps running or spending after its run ends. Card 84da10ba is building it; promote once a test enforces it on each platform.

## Standing questions

- Could this start a paid run nobody decided on? (I1, I2)
- Does this write a card's stage anywhere but `server/lifecycle.ts`? (I5)
- If the server restarts or crashes halfway, what does this leave behind, and does startup clean it up without touching live work? (I4)
- Does a new loop have a cap and a visible cost? (I2)

## Cost model

Agent runs cost money; nothing else here does. On the topiary board a card's runs cost a median $1.36 and a 90th percentile $8. A starvation or retry bug multiplies that, so a start path must say who decided it.

## Key files

- `server/lifecycle.ts`: the transition table, including a run's claim and its checks (L10), its end (L11 to L13) and a restart cutting it off (L15 to L17), and the start intents that say who decided each start.
- `server/board.ts`: card and run states; `claim`, `finish` and `recoverInterruptedRuns` read the run counts and apply those rows.
- `server/worker.ts`: starts and ends Pi runs, timeouts, stop, and `reattach` after a restart.
- `server/pi-shim.mjs`: owns a run's Pi so it outlives a server restart, and records its events and exit.
- `server/auto-pickup.ts`: the pickup tick.
- `server/repo-limits.ts`: concurrency, limits and loop guards.

## How to run things here

- `npm ci`, then `npm test` (Node 24) and `npm run build` (format, lint, typecheck, Vite).
- Focused: `node --import tsx --import ./tests/setup.ts --test tests/worker.test.ts tests/auto-pickup.test.ts`.
- On a running server, `topiary pickup` and `topiary agents` show the limits in force.
