# Topiary reference

How Topiary works on the board: cards, dependencies, review and merge. For an overview, see the [README](../README.md).

Topiary is a local kanban board that hands coding tasks to Pi agents, one Git worktree per card. Nothing reaches your `main` branch until you approve it, apart from an agent-approved [local conflict repair](automation.md#conflict-repair-on-local-boards) or an [automatic pull request merge](github.md).

New boards start with [unattended review](automation.md#unattended-review) on. On a GitHub pull request board, an agent reviewer's approval pushes `topiary/<card>` and opens a PR without you. With **Merge automatically** on (the default), Topiary can also merge it after checks pass. Turn that setting off to keep the merge manual. On a local board, an agent-approved conflict repair merges into local `main` without you. Apart from that, Topiary doesn't push, deploy, or write to an issue tracker unless you turn it on. PRs open only on GitHub pull request boards, and a board can opt in to pushing `main` after each local merge (see [Reviewing and merging](#reviewing-and-merging)).

## Contents

On this page:

- [Quick start](#quick-start)
- [Today](#today)
- [Card lifecycle](#card-lifecycle)
- [Dependencies](#dependencies)
- [Visualizer](#visualizer)
- [Sandbox](#sandbox)
- [Reviewing and merging](#reviewing-and-merging)
- [Watching a run](#watching-a-run)
- [Time-lapse](#time-lapse)
- [Boards and lanes](#boards-and-lanes)
- [Safety](#safety)

Topic pages:

- [GitHub pull request mode](github.md): boards that integrate through pull requests, CI fixes and PR comments.
- [Automation](automation.md): automatic pickup, spend limits and unattended review.
- [CLI](cli.md): every `topiary` command.
- [Server and hosting](server.md): data, environment variables, restarts, hosting on another machine and running as a service.
- [Upgrading](upgrading.md): updating Topiary and Pi, and backing up first.
- [Troubleshooting](troubleshooting.md): what each `topiary doctor` warning and failure means.
- [Trust model](security.md): what a run can reach and when Topiary pushes.
- [Desktop client](desktop.md), [telemetry](telemetry.md) and [metrics](metrics.md).

## Quick start

You need Node 24.10, Git, and [Pi](https://docs.pi.dev/latest/quickstart) 1.0.4 or newer as `pi` on your `PATH`, with a [model provider set up](https://docs.pi.dev/latest/providers).

```sh
npm install
npm run dev
```

Open http://127.0.0.1:5173.

`npm run dev` runs the server under a supervisor that owns ports 4317 and 5173 (the server listens on 14317 and Vite on 15173) and reloads the server when code changes. While the server or Vite is down, page loads on either port get a static status page with elapsed and typical restart time, which reloads when the server is back.

To run a single production server instead, run `npx vite build && TOPIARY_SERVE_UI=1 npm start` and open http://127.0.0.1:4317. It uses the same port and data directory as `npm run dev`, so run only one. To keep it running in the background, see [Running as a service](server.md#running-as-a-service).

`npm run dev` and the service don't work on Windows. Follow [Windows](server.md#windows) instead.

Then:

1. Add a repository by entering its Git root, either an absolute path or a `~/` path. The repository needs at least one commit, because worktrees start from `HEAD`.
2. Create a card. New cards start in **Ready**; tick **Start in Triage** to hold one you're unsure of. To attach files, use **Attach files** or paste an image (such as a screenshot) into the form. A pasted screenshot is named `pasted-image-1.png`, `pasted-image-2.png` and so on. A paste that also has text, such as cells copied from a spreadsheet, pastes the text and attaches nothing.
3. Start it. Starting a run uses paid model tokens, and with auto pickup on, Topiary starts Ready cards itself within the board's limits.
4. When Pi finishes, the card moves to **Review**. Read the diff, then **Merge into local main** (or **Open PR…** on a github-pr board), or say what to change and click **Request changes**.

Uncommitted or untracked files in your checkout don't appear in card worktrees.

## Today

Topiary opens on **Today**, which covers every repository at once. After you open a board, Topiary reopens on that board until you click **Today** in the sidebar again.

- **Since your last visit** gives a count of cards merged since you last opened Topiary, how many cards need you, and the last-24h cost across repositories.
- **Capture** adds a Ready card to the repository you pick, or a Triage card with **Triage** ticked. Topiary remembers the repository. From a terminal, `topiary add ...` does the same thing for the repository you're in.
- **Needs you** lists Review cards (longest-waiting first), then Failed and Interrupted cards. The sidebar shows the same count next to **Today**.
- **Review N cards** opens Review cards one at a time, oldest first. When a card leaves Review, either because you approved it or because it ran again, the next card opens. **Next card** skips ahead. Closing the card ends the queue.
- **Running** and **Finished since your last visit** list the rest. Click any card to open its details.

### Worktrunk hooks

If [Worktrunk](https://worktrunk.dev) is installed, Topiary runs your repository's creation hooks in each new card worktree before Pi starts. Use them to install dependencies or copy `.env` and other ignored files (`wt step copy-ignored`). Hooks live in `.config/wt.toml` in the repository, or in `~/.config/worktrunk/config.toml`.

- `pre-start` hooks run first, and Pi waits for them. If one fails, the attempt fails with the hook output in its transcript. Topiary removes the new worktree and branch so the next attempt runs the hooks again.
- `post-start` hooks start in the background, as they do under `wt switch`.
- Hooks run only when Topiary creates the worktree. Retries and conflict repairs reuse it without running them.
- Topiary passes `--yes`, so project hooks run without Worktrunk's approval prompt. Pi runs commands in the same worktree anyway.
- Topiary still picks the worktree path and handles review and merge itself. It doesn't call `wt switch` or `wt merge`.

## Card lifecycle

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Ready: you, an agent you directed, or a plan
  [*] --> Triage: follow-up, unnamed API caller, conflict hotspot, or --triage
  Triage --> Ready: approve
  Ready --> Running: start
  Running --> Review: Pi finished
  Running --> Failed: error or stop
  Running --> Failed: server died and Pi is gone
  Running --> Interrupted: server died and Pi may still run
  Interrupted --> Failed: release
  Failed --> Ready: Move to Ready
  Review --> Running: request changes
  Review --> Ready: Move to Ready
  Review --> Done: approve and merge
  Review --> Done: close without merging
  Done --> Archived: archive
```

- **A finished run only reaches Review.** Only your approval, a pull request opened by unattended review merging on GitHub, or an agent-approved [conflict repair on a local board](automation.md#conflict-repair-on-local-boards) moves a card to Done.
- **Stop**, the run time limit (60 minutes unless the board's Limits settings change it, from 15 minutes to 24 hours) and the per-run cost limit all end a run as Failed. A run whose reported spend goes over its board's cost limit is stopped at once and fails on that, even if Pi settles or exits cleanly first; its error and tile say "Over cost limit" with what it spent, its attempt keeps the cost, and nothing retries it automatically. A run Topiary stops is Failed even if Pi answers by settling and exiting cleanly. On macOS and Linux, Pi runs in its own process group, and stopping a run signals the whole group, including tool processes Pi started. If the run hasn't closed 5 seconds later, Topiary kills the group. Ten minutes before the time limit, Topiary steers a run that is still going to stop starting new work, commit nothing, and write its report with evidence attached. A run that settles before the timeout keeps that report and reaches Review. Topiary loads `scripts/pi-wrap-up.mjs` into each run with `pi -e` to deliver the message, since Pi's JSON mode reads no input.
- **Close without merging** moves a Triage, Ready, Failed or Review card to Done, or from the CLI with `topiary close CARD_ID`. The dialog asks why: duplicate, wrong approach, not needed, superseded, or other with a note. One click on a reason closes the card, and **Close without a reason** skips it. The CLI takes `--reason duplicate` (or `wrong-approach`, `not-needed`, `superseded`, `other`) and `--note TEXT`. The reason shows in the card's history, and Statistics counts closes by reason, with closes from before reasons existed counted as not given. The worktree and branch stay, and **Reopen** returns it to Review. It never touches Linear or GitHub: an open pull request stays open and can still merge, which the dialog says. Cards waiting on the closed card can start, since it is Done.
- **A card waits for its agent review.** While the agent reviewer is reviewing a card's latest attempt, **Close without merging** is disabled, and Close, Move to Ready, Reopen, Mark done and a move back to Triage are refused with "Agent review is in progress; wait for its result" until the reviewer gives its verdict. This holds on a pull-request board too, while the pull request shows its checks.
- **Mark done** closes a Triage or Ready card that never ran. An unrun Ready card can also go back to Triage.
- **Retries reuse the card's worktree and Pi session**, so Pi continues where it left off.
- **Every attempt starts on current main**: `origin/main`, fetched at start, on a [pull-request board](github.md), and local `main` otherwise, whatever branch the repository's own checkout has checked out. A repository without that main can't start a run. This covers a start by hand, pickup, requested changes, reviewer send-backs, CI and hook fixes, and recoveries. When main has moved past the card's branch, Topiary brings the worktree up to date before Pi starts; the run shows as running meanwhile, and **Stop** works. The card's uncommitted work stays uncommitted, and the branch fast-forwards or gets a merge commit when it has commits of its own. If that would conflict, would overwrite a local file Git ignores, or the worktree is in the middle of a Git operation (a rebase of yours, say), Topiary changes nothing, and the attempt's first step is to bring the work up to date itself. Git's own output goes to the run log, never to the agent. That attempt may commit the merge on the card branch, and nothing beyond it. A [conflict repair](automation.md#conflict-repair-on-local-boards) is the exception: it merges main in as its task.
- **A timed-out run is continued, not restarted.** The attempt after a run timeout (started by hand or by pickup) resumes that run's Pi session with a short message, "You ran out of time on the previous attempt…", plus any review comments or feedback added since, instead of the whole task again. When the session file is missing, it starts a fresh session with the whole task and the last report instead. A continued session the provider rejects gets the fresh-session recovery below. Topiary learns where Pi keeps each session from `scripts/pi-wrap-up.mjs`. Other failures retry with the whole task in the same session.
- **A rejected session is recovered, not resumed.** When the provider answers HTTP 400 `invalid_request_error` about the `messages` array (for example `messages.103: role 'system' must precede an 'assistant' message`), the saved session replays the same history and fails every time. The run is marked as a provider failure, not a clean exit, and starting another attempt in it is refused (HTTP 409 `session_rejected`). Topiary starts one automatic recovery: a fresh Pi session in the same worktree, with the card's uncommitted edits, review comments, CI feedback and last report. A recovery that is rejected again stops; **Recover in a fresh session** on the card (or `topiary recover CARD_ID --yes`) tries again by hand, and the card offers that instead of Move to Ready. The old session file and run log are kept, and the card history records each recovery. Billing, authentication, other HTTP 400 errors and temporary errors (429, 5xx, network) are never recovered this way.
- **A run cut off by a server restart is released on its own when its Pi process is gone**, which is the usual case under systemd, since stopping the service stops its Pi processes too. The card moves to Failed and starts again once, waiting for a free run slot like any automatic start, so a restart never runs more agents than the board and machine limits allow. If the attempt before it was also cut off by a restart, the card stays in Failed for you.
- **Interrupted** means the server restarted while that run's Pi process may still be running, or that it is running and the server couldn't show that its own data directory started it. The card can't be retried until you check the worktree and release it, and Release refuses while the recorded PID still looks like the run's Pi. On Linux a PID counts only while its working directory is the run's worktree, so a PID the system reused for another process doesn't block release. Elsewhere any live process with that PID blocks it.
- **Reopen** returns a Done card to Review when its work was left unmerged in the worktree. If the card was already merged, it returns to Ready.
- **History** (Details tab, collapsed) lists every status change with its reason, plus agent-review verdicts and notes such as a failed restart after the reviewer sent a card back. Changes made before this existed show attempts and reviews only.
- **Restore to Done** brings an archived card back. **Archive** only changes the lane. Runs, worktrees, branches, and history stay.
- Only Done cards can be archived. To archive several at once, use **Select** in the Done lane.
- **Moving a Triage card to Ready** (its button, a drag, or a bulk move) checks the card's text first, since these are the cards reviewers send back most. A card that asks for something only a person can do (a physical device, screenshots or recordings by hand, staging or production, someone's sign-off) or never says what done looks like (no Acceptance section, checklist, or "should"/"must" sentence) shows its flags with **Edit** and **Ready anyway**. Nothing is blocked: **Ready anyway** moves it, **Edit** opens the card's edit form, and closing the dialog leaves it in Triage. Cards that already ran are not checked. The rules are plain text matching in `src/card-lint.ts`.
- **Drag a card** to move it to a lane its buttons could also reach: Triage ↔ Ready, an unrun card to Done, Ready or Failed to Running (this starts Pi and asks first if run confirmations are on), Done ↔ Archive. While you drag, valid lanes are outlined and the others fade. Review, Interrupted, and Reopen still go through the card's buttons, since they need a diff review or a worktree check.

## Dependencies

A card can depend on other cards on the same board. It doesn't start until every card it depends on is Done or archived, so its worktree is cut from a `main` that already has their work.

- A blocked card stays in Ready and shows **Waiting on N**. Its details list the cards it depends on, each linking to that card, and let you add or remove one. The cards it blocks show under **Needed by**.
- Automatic pickup skips blocked cards. They don't use a concurrency slot or the daily limit.
- Start refuses a blocked card and names its unfinished dependencies. During a restart drain it refuses the request instead of queuing it. The same dependency check applies to retries, recovery, send-backs, fixes, and repairs, regardless of earlier attempts.
- If a dependency becomes unfinished *after* a start was accepted, the queued start waits without holding a run slot. Restarting again does not lose it.
- On a blocked Review card, **Request changes** saves the feedback without starting or queuing a run. Move the card to Ready to send it to Pi in the next attempt, which can start once the dependencies are Done.
- When a card merges (Approve on a local board, or its pull request merging), Topiary brings each card in Review that depends on it up to date with `main` (`origin/main` on a pull-request board), so it doesn't conflict later. The card's work stays uncommitted, and anything staged stays staged. The branch fast-forwards, or gets a merge commit when it has commits of its own. A clean update queues agent review again. A card out of reviewer send-backs whose own changes are exactly as reviewed (the reviewed tree, merged cleanly onto the new main, equals the current one) keeps the reviewer's last hand-off instead of another review, and its history says so. A CI fix or conflict repair that merges newer main in and leaves the card's own changes as they were does the same, and that kept hand-off does not count as an agent review in Statistics or metrics. A manual retry is always reviewed, and a review that failed is never kept. On a local board a conflict goes to an automatic [conflict repair](automation.md#conflict-repair-on-local-boards). A local file Git ignores that main now tracks changes nothing and shows as the usual merge conflict, with **Fix conflict with Pi**. A card with an agent review or an approval in progress is updated once that finishes, and then reviewed again. On a pull-request board, an agent approval given while the card waits for that update opens no pull request; the review on the updated card does. Cards with an open pull request are left alone, since GitHub already checks them against main.
- Topiary rejects a card depending on itself, on a card from another board, or on a card that would create a cycle.
- If a card you depend on is gone from the database, Topiary drops that dependency on startup.
- The API takes `dependsOn: [ids]` when creating a card, `POST /api/boards/:board/cards/:id/dependencies` with `{ "dependsOn": id }`, and `DELETE .../dependencies/:dependsOn`. Card JSON includes `dependsOn` and `blocked`.
- Done means Topiary's own Done. If a card's work reaches `main` some other way, such as a squash-merged PR you `git pull`, Topiary doesn't notice, and a started card can't be marked Done by hand. Remove the dependency with `undepend` instead.

## Visualizer

**Visualizer** under a repository in the sidebar draws that board's cards as a dependency graph, with each card pointing at the cards that depend on it. Colors and motion show state: a working card pulses, a blocked one is dashed, a done one is solid.

- Hover a card to trace its whole chain, upstream and downstream. Everything else dims.
- Click a card to open its details over the graph, the same panel the board uses. Escape closes it. Drag to pan, scroll to zoom, `f` or double-click to fit.
- The header counts cards per state and has the **Done** filter. **Relevant** (the default) keeps finished cards only while an unfinished card still depends on them. **All** and **Hide** do what they say. The legend sits in the corner of the graph.
- Without WebGL, the graph is drawn as plain SVG from the same layout, with the same colors and labels but no animation.
- The graph updates from the same 2 s card poll as the board. The **Glow** control only applies to the WebGL view.

## Sandbox

**Sandbox** appears under a repository in the sidebar when agents keep a lab there: Markdown files, with their images, in `docs/lab/` on a local branch named `lab` or `lab/<name>`. The tab only reads.

- Each lab branch shows its latest commit message and age. The entries of every branch follow, latest change first. An entry that is the same on two branches is listed once, unless it mentions an image. The latest 20 branches and newest 200 entries are listed.
- An entry links only to web and mail addresses and to other listed entries and images on its branch. Links to other files, such as HTML pages, are plain text, and images from anywhere else don't load. An entry that would take too much work to parse is shown as plain text.
- Files over 1 MB, symbolic links and files that can't be read are named under the list and skipped.
- `docs/lab/open.txt` holds the address of a running lab on its first line. `docs/lab/name.txt` holds a name for the tab, up to 40 characters.

## Reviewing and merging

The Review diff shows what the card changed since its branch split from `main`, including unignored files the agent didn't commit. Newer work on `main` doesn't show up as deletions.

It lists every changed file, however many. Patches are shown in path order up to 2 MB; the files after that are listed without their patch, and a notice names the card's worktree so you can inspect them there. You can still approve, request changes and ask questions about such a diff. Line comments go only on the patches shown.

**Accept report** moves a card whose run changed no files to Done, with its report as the result. Topiary doesn't offer it, and refuses it, when the run changed files or the card has an open pull request. To end such a card without merging, use [**Close without merging**](#card-lifecycle).

The diff toolbar switches between unified and split layouts and picks a syntax theme (Topiary, GitHub, One, Catppuccin, Solarized, Gruvbox, Rosé Pine, or Vitesse). Each theme has a light and a dark variant that follows Topiary's theme. This browser remembers both choices.

To request revisions:

1. Say what to change in the message box at the bottom of the card. To comment on one line, select it in the Review tab, write a comment, and add it as a draft.
2. Click **Request changes** (Cmd/Ctrl+Enter in the box). It sends the message, its attached files and your draft comments. Topiary starts the next attempt right away, and Pi gets them in its prompt. If the attempt can't start, the card says why; move it to Ready once it can.

**Ask** sends the message as a question instead. The agent answers under the report, in **Conversation**, without starting a run or changing the card.

The card's status is a menu. A Review or Failed card can **Move to Ready**, which keeps its worktree, Pi session and requested changes, and sends your unsent message and draft comments with the next attempt. When it can't send them, such as a draft comment on an older diff or a file still uploading, the move is off and the menu says why. The same menu offers **Close without merging**. A Running card can **Stop run**.

Drafts must be submitted or removed before you can approve. Comments stay as history on later diffs, where their line positions may have moved.

When you approve:

```mermaid
flowchart TD
  A[Merge into local main] --> B{Card's work or merge base changed<br/>since the diff loaded?}
  B -->|yes| R[Refuse: refresh the diff]
  B -->|no| C[Commit all unignored changes<br/>on the card branch]
  C --> D[Merge with current main<br/>in a temporary worktree]
  D --> E{Conflicts or<br/>whitespace errors?}
  E -->|conflicts| F[Card shows the conflicting files<br/>and Pi starts a conflict repair]
  F --> J{Agent reviewer approves and<br/>only conflicting files changed?}
  J -->|yes| D
  J -->|no, or after 3 repairs| G[Card waits in Review:<br/>Fix conflict with Pi, or resolve it yourself]
  E -->|whitespace errors| G
  G --> A
  E -->|no| H[Fast-forward main]
  H --> I[Done]
```

In the repository's settings, **Push main to origin after merging** (local-merge boards, off by default) runs `git push origin main` after the fast-forward. If the push fails, the card stays Done and its History says why.

- Manual approval doesn't run tests or CI, and doesn't push.
- Topiary commits and merges as you: your Git `user.name` and `user.email`, signed if your config signs commits (`commit.gpgsign`). Only a repository with no name or email configured gets `Topiary <topiary@localhost>` in its place.
- Your own uncommitted edits on `main` stay in place. Git refuses a merge that would overwrite them.
- Approve runs Git hooks and filters without blocking the server. While it works, the card cannot start a run, take comments or change status, and its board cannot change integration mode.
- If Topiary stops after writing the root checkout but before moving `main`, retry the same operation. Topiary checks the saved old and new commits, the index and the files; for Approve it also checks the card, run and reviewed work. It finishes the ref update without checking out files again. A partial checkout or a later staged or unstaged change can require manual recovery.

  To inspect an interruption, run `git status`, `git diff` and `git diff --cached` at the repository root. `git show -s --format='%P %s' refs/worktree/topiary-main-move` shows the old and intended commits and the operation. Preserve any local work, including untracked and ignored files, before reconciling the checkout. If abandoning the operation, stop Topiary, wait for its Git processes to exit, and reconcile the index and files with the branch you intend to keep. Only then remove the marker with `git update-ref -d refs/worktree/topiary-main-move <inspected-marker-oid>` (`git rev-parse refs/worktree/topiary-main-move` gives that OID). Removing the marker alone does not repair a checkout.
- A conflict at Approve starts an automatic repair run, which can merge without a second Approve. See [Conflict repair on local boards](automation.md#conflict-repair-on-local-boards).
- **Fix conflict with Pi** starts a new attempt in the card's worktree. Pi may merge `main` into the card branch and commit there, but must not touch `main`.
- After a conflict fix you start yourself, you review the result again before it merges.
- A file that conflicts on 3 or more cards within 14 days is a conflict hotspot. Topiary lists it on the board's **Plan fixes for files that keep conflicting** card in Triage, and makes that card when there is none. The list is JSON, one line per file, with the exact path, how many cards it conflicted on, and which. A second JSON list gives each of those cards' pull request, the commit that merged it, and its branch, as recorded, and the card names the board for `topiary show CARD_ID --board BOARD_ID --json` to find a pull request opened later. A secret Topiary knows is redacted from both lists. The card asks the agent to find each file's cause in the `conflict_events` table and the cards' diffs, then plan a fix that fits the repository's `AGENTS.md`, `PHILOSOPHY.md` and `docs/personas/`, or say "ordinary churn, no fix". It ends with a `topiary-plan` block, which is an empty list when every file is churn; the report then shows that no cards are needed instead of **Create cards**. Later hotspots join the card while it is in Triage. Topiary writes the description, so editing it is refused; the title and priority stay editable, and questions go in the message box. Once it leaves Triage, its text stays as it was, it can't move back to Triage, its files stay off newer cards, and new hotspots start the next card. Closing it any way (Approve, Close without merging, Mark done) dismisses its files until they conflict again. Topiary checks for hotspots after each conflict and when the server starts, on boards that aren't removed. Only Topiary makes these cards: an API caller can't send their `conflict-hotspot` source. Conflicts count at Approve, in conflict repairs, and in CI fixes and pull request repairs that merge main in.
- If approval fails in another way, **Withdraw approval** unlocks the card for revision. It never removes commits or worktrees. If `main` has already moved, Topiary refuses and asks you to inspect.
- Binary files need checking in the worktree.
- If you merge a card's branch into `main` yourself, Topiary notices on its next tick and marks the card Done. This only applies when the worktree is clean and the merge actually changed `main`.

## Watching a run

Each attempt in a card's **Attempts** list shows:

- The agent that ran it as `provider/model`, for example `anthropic/claude-…` or `openai-codex/gpt-…`. The board card shows the latest run and review agents.
- A transcript: assistant text, plus one line per turn with tool counts, failures, and changed files. Tool arguments and results aren't stored. Pi's own session has the full conversation.
- Its cost, as reported by Pi on each assistant message. Hover it for input, output, and cache token counts. Attempts from before Topiary tracked usage show `—`, not `$0.00`. The heading shows the card's total across all attempts and agent reviews.
- The worktree path, with **Copy path**. Failed attempts have **Copy error** instead, which copies a prompt you can paste into an agent: card, repo, worktree, error, and the end of the output.

The clock on a card counts completed Pi turns across attempts. Older runs show an estimate marked with `~` or `?`.

A card that has run more than once shows an amber attempt count, in every lane including Done and Archive, so cards that needed rework stand out. The **Attempts** list in card details starts with the attempt count and the number of review rounds, meaning reviews that ended in **Request changes**.

Provider errors show only their HTTP status. Pi's stderr goes to the server console, not the board, because it can contain request details.

## Time-lapse

**Nursery** (`g` then `n`) shows up to 200 finished runs. Pick a pot and choose **Watch it in 30 seconds** to open its time-lapse. **Back to Nursery** returns to that pot. You can also open a time-lapse from a card’s attempts. A live run shows what it is doing now. Scroll up to read earlier steps and return to the bottom to follow new ones.

- Each plant is a file, in the order the run came to it. A sprout was only read and a full plant was changed. Hedges are code, sunflowers tests, lavender writing, and mushrooms data and settings. A potted plant is outside the repository. It rains while the last check stands failed.
- Files come from tool calls and the text of commands, so a file a script changed without naming it is missing. A check's result comes from its exit code or printed tally, and is left unclear when neither says.
- **Moments** quotes the agent where its wording suggests a cause, a slip or a change of course. One marked **A guess** comes from the pattern of steps and can be wrong. The rest is recorded.
- The cost of helpers, summaries and keeping the cache warm is shown apart, because a card's total leaves it out.
- `Space` plays and pauses. The left and right arrows go one step back or on.
- A missing or invalid session, or one over 64 MiB, can’t be replayed. Partial sessions are marked.

## Boards and lanes

- Topiary expands `~`, stores the canonical Git root, and shows the absolute path.
- To fix a board's path, edit the board. Its cards move only if none has run yet, because attempts keep their worktrees in the original repository.
- **Remove repository** hides a board without deleting anything, attached files included. Add the same repository again to restore it.
- Topiary never deletes cards, so a card's attached files stay in `<data dir>/attachments/<card>` until you delete the attachment or purge an archived card's attachments (below). At startup Topiary removes files that no attachment points to, such as an upload cut off by a crash.
- A lane with no cards stays collapsed and can't be expanded. A lane holding only Done or archived cards starts collapsed, and any lane can be collapsed by hand, even with active cards. Manual choices last until you reload the page.
- Card descriptions support common Markdown: headings, emphasis, lists and task lists, quotes, code, and `http`, `https`, or `mailto` links. Card details render it, and board cards show a plain-text preview. Raw HTML appears as text and is never rendered.
- In **Settings**, you can turn on a confirmation before each run and choose whether card details open as a popup or a side panel.
- Each repository can have an optional `http` or `https` remote link, such as its GitHub page. Set it with the pencil button next to the repository (Edit repository). It appears below the board heading. The link itself is only a link; pushing is the separate opt-in setting below.

### Pi models

Topiary starts Pi for three kinds of runs. Each can use its own model and thinking level:

- **Card runs**: normal runs and, unless the repository sets Card retries, retries.
- **Conflict fixes**: runs that repair a merge conflict.
- **Agent review**: the reviewer used by [unattended review](automation.md#unattended-review).

Set global defaults in **Settings → Pi models**. To override them for one repository, use **Pi models** in its Edit repository dialog. A blank field inherits: the repository value comes first, then the global value, then the default in your Pi settings. Model and thinking level inherit separately, so a repository can change only the model and keep the global thinking level.

A model is a Pi model pattern such as `anthropic/claude-sonnet-4-5` or `openai-codex/gpt-5.5`. Topiary passes it as `--model`, and the thinking level as `--thinking` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`). It only passes flags you set. The model field suggests the models `pi --list-models` reports. Topiary caches that list for 10 minutes. A change applies to runs that start after you save it. Retries keep their Pi session but use the current model.

A repository can also set **Card retries**, a model ladder for card runs: a card's first attempt uses the Card runs model, and every later attempt (after a failure, a send-back, or a CI, hook or comment fix) uses the Card retries model. A blank Card retries thinking level keeps the Card runs level. Leave Card retries blank to run every attempt on Card runs. It is per repository only and does not change conflict fixes, agent review or PR drafts. The attempt history shows which model each attempt used.

## Safety

Pi runs with the Topiary server account's files and credentials, and Topiary doesn't sandbox it. The [trust model](security.md) lists what a run can read and write, the commands Topiary runs, what leaves the machine, what Topiary stores, and when it pushes.

- Pi is told not to commit, push, or publish during a run. **That instruction isn't a sandbox.** Only run agents on repositories you trust.
- Topiary sets `IMPRESSION_SESSION` on every Pi process it starts. Card runs get `read`: Impression, if installed, gives them memories but never uploads their transcripts. Reviewers, PR drafts and chat topics get `off`, so a reviewer judges from the card, the diff and the repository alone. Chats and card discussions run Pi as you would.
- Every run, retry, pickup, and review can spend model tokens. Topiary records the tokens and cost Pi reports. A daily cost budget stops automatic pickup, and a per-run cost limit stops a run that spends more than it. Both apply only while the board's Limits switch is on; the run time limit always does.
