# Sandbox

A tab on a board that shows what a self-directed agent loop is trying in that repository, and lets Tom steer it. Cards stay for structured work. The first loop is Impression's ([its spec](https://github.com/aglowinthefield/impression/blob/main/docs/specs/improvement/improvement-loop.md)).

Tom approved this on 24 December 2026 and lifted the feature freeze for it alone.

## What it is not

- Topiary doesn't run the loop, choose its work or hold its budget. It reads GitHub and writes what Tom clicks.
- No new card state, no database table and no run started from this tab.
- No sandbox for repositories without a loop. Running one inside Topiary needs isolation first, because card runs act as Tom.
- No iOS or CLI version.

## Where the data lives

```mermaid
flowchart LR
  L[Agent loop] -->|comments| I[Log issue on GitHub]
  I -->|read every minute| T[Topiary Sandbox tab]
  T -->|Tom's clicks, as comments| I
  T -->|Make it a card| C[Triage card]
```

- The **log issue** is the open issue labelled `loop:log`. Tom creates it, and the first line of its body is `Loop account: <login>`. On a public repository only people with write access can add a label, so a stranger can't create one.
- A **finding** is a comment on it by that account that holds one block: `<!-- sandbox:finding {"id","kind","question","outcome","summary","costUsd","links"} -->`. `kind` is `exploration` or `upkeep`. `outcome` is `worked`, `didnt-work` or `cant-tell`. The rest of the comment is the write-up.
- **Now** is one comment by that account, edited in place, holding `<!-- sandbox:now {"question","startedAt","costUsd","monthSpentUsd","monthLimitUsd"} -->`.

## Criteria

- S1: A board shows a Sandbox tab when its GitHub repository has a log issue. Other boards look as they do today. With two log issues, the tab uses the oldest and says so.
- S2: The tab shows, in this order: what is being explored now with its cost so far, the month's spending against its limit, then findings, newest first. Each finding shows its question, outcome, summary, cost and links, and opens to the full write-up.
- S3: Only comments by the loop's account count as findings or as Now. A malformed block is skipped, and the tab says how many were skipped. Write-ups render through Topiary's existing Markdown view, and links open only `https` addresses.
- S4: When Now is more than 5 hours old, the tab says the loop may have stopped, not that it is working. A run lasts 4 hours at most.
- S5: **More like this** and **Drop it** post a comment as Tom that names the finding's id. The box for a nudge posts what he typed. Each posts once per click, shows when GitHub has accepted it, and keeps the text when GitHub refuses. Findings show a reaction that was already posted.
- S6: **Make it a card** creates one Triage card on this board, holding the finding's question, summary and links, marked as written by an agent. Clicking twice opens the same card. Nothing starts until Tom moves it to Ready.
- S7: **Pause** opens an issue labelled `loop:pause`, and **Resume** closes every open one. The tab shows the state GitHub reports, not the click.
- S8: The spending limit is shown and can't be edited. It is set at the model providers.
- S9: When GitHub can't be reached, the tab keeps the last findings with their age. No other part of Topiary waits on it.
- S10: Before the first finding, the tab says what will appear and that nothing has been found yet.

## How

- `server/sandbox-feed.ts` follows `PullRequestFeed`: memory only, refreshed in the background, one pass at a time per board. It asks for comments changed since the last pass.
- Three routes in `server/contract.ts`: read the sandbox, post a reaction or nudge, and pause or resume. Make it a card reuses card creation with the finding's id as its key.
- `src/sandbox.tsx`, and `/board/:id/sandbox` in `src/route.ts`.
- `server/agent.ts` and card runs are untouched. A finding's text never goes into a prompt by itself, only through a card Tom moved to Ready.

## Tests

`tests/sandbox.test.ts`, with a stubbed GitHub: no log issue, two, a finding by another account, a malformed block, a stale Now, a refused comment, a double click, pause and resume with two pause issues, and GitHub down after a good read. One browser test covers the tab with a real write-up from Impression.
