# Changelog

Changes since the last release are in [changelog.d](changelog.d), one file per change, until `npm run release` gathers them here.

## 0.2.41 - 2027-01-02

- No user-facing changes.

## 0.2.40 - 2026-12-28

- Each loop on Today opens its own page: what it does, its instructions, schedule, limits script and past runs. You can edit the instructions and schedule there, pause or resume it, and start a run.

## 0.2.39 - 2026-12-28

- Today can list recurring agent loops on the server's machine: when each last finished, when it runs next, and whether it failed, missed its run or waits for you. Set `TOPIARY_LOOPS_COMMAND` to turn it on.

## 0.2.38 - 2026-12-28

- On Windows, `--board` now accepts the repository path of a server on Linux or macOS. It used to answer "Board not found", so clicking a card in Herdr's Topiary panel didn't open it.
- `topiary doctor` no longer opens Windows Terminal's Help window on Windows when it looks for Worktrunk.

## 0.2.37 - 2026-12-28

- A second Topiary server started on a copy of your data no longer stops or takes over the runs of the first. It leaves their processes alone and marks its own copy of each run Interrupted, with the reason.
- With **Open pull requests automatically** on, a run that changed no files no longer tries to open a pull request and fail. Its card waits for **Accept report** without an error.
- Pull requests Topiary drafts no longer leave TODOs it could settle. Screenshots the agent published show as images even when its report linked only their folder, an unknown issue number leaves no line behind, and work that wasn't done is stated as a known gap. If the description needs something only you know, the card asks you before the pull request opens.
- Pressing Escape immediately after opening a screenshot now closes it. The key press could be lost before.

## 0.2.36 - 2026-12-25

- Pick a pot in Nursery and choose **Watch it in 30 seconds**. A cat walks between the files as the agent reads, edits and checks them. Open a step for details, then go back to the same pot. In a live run, scroll up to read without losing your place.

## 0.2.35 - 2026-12-25

- **Nursery shows every agent run as a potted plant.** Open it with `g n` to see active agents across boards, compare finished runs, and replay recorded tool calls without running them again.

## 0.2.34 - 2026-12-25

- **Accept findings** is offered only when a card's run changed no files and it has no open pull request, and the server refuses it otherwise. To end any other card without merging, use **Close without merging**, which now says when the card's pull request stays open.
- **The card dialog has one message box.** Write in it and choose **Request changes**, which starts a new run with your message, files and draft comments, or **Ask**, which only gets an answer. Questions and answers show under the report, so the Discuss tab is gone. The approve button now names its result, such as **Mark PR #12 ready**, **Push to PR #12** or **Merge into local main**, with a line saying what happens. **Run again** is gone from the web app: open the card's status and choose **Move to Ready**, which keeps the worktree, session and unsent feedback. **Accept findings** is now **Accept report**.
- **A Sandbox tab shows what agents are experimenting with in a repository.** When a repository has a local `lab` or `lab/<name>` branch with Markdown in `docs/lab/`, its board lists those entries, latest first, and opens them to read. The agents can name the tab and link a running lab. Topiary only reads the branches.

## 0.2.33 - 2026-12-22

- No user-facing changes.

## 0.2.32 - 2026-12-22

- Mergify's "Merge Protections" check no longer counts as a CI failure. It is red while Mergify waits on CI or a person, so Topiary could show a healthy pull request as failing and start a paid fix run that had nothing to fix. It now shows as pending, and real failures still go back to the agent.

## 0.2.31 - 2026-12-22

- A card's agent now publishes its before/after screenshots for the pull request when the repository's own agent instructions allow that without asking, and the pull request draft includes the links. Before, every card was told not to, so the pull request had TODOs instead.

## 0.2.30 - 2026-12-18

- A rerun that turns main's failed commit green now resumes automatic merging. Before, only a newer passing commit did, so a flaky check on a quiet repository paused merging until someone pushed to main by hand.

## 0.2.29 - 2026-12-17

- When an agent-approved card's work no longer matches the reviewed tree as Topiary commits and pushes it for its pull request (because something else edited the card worktree, say), the agent reviewer reviews it once more instead of handing the card to you. If it changes again, the card is left for you, as before.

## 0.2.28 - 2026-12-17

- A pull request body or comment that opens with a heading or a list keeps its formatting on GitHub. Topiary's role icon now goes inside the heading, or on its own line before a list, instead of turning `## Summary` into plain text.

## 0.2.27 - 2026-12-17

- A pull request whose later fix run changed nothing now merges or queues automatically once the agent reviewer approves it and you tick its checks, as long as its head is still the commit Topiary pushed. Before, it waited on GitHub until a person merged it.

## 0.2.26 - 2026-12-17

- The agent reviewer follows a repository's own review and verification instructions, such as what needs a person or what CI covers, over Topiary's defaults.

## 0.2.25 - 2026-12-17

- Fewer cards stop for a person. When a commit hook rewrites agent-approved work as Topiary commits it for its pull request, the agent reviewer reviews the committed work once more instead of handing the card to you. The reviewer sends a card back for missing evidence it requires that the implementer can produce, such as screenshots, clips, test runs or logs, instead of handing it to you.

## 0.2.24 - 2026-12-17

- The agent reviewer is now told to leave out checks for a person that CI or the merge queue already enforces, or that it can confirm itself. Unticked checks hold automatic merging.

## 0.2.23 - 2026-12-17

- A card whose pull request passes but has unticked checks for a person now shows as your turn and asks you to tick them, instead of Waiting on GitHub.

## 0.2.22 - 2026-12-16

- Card runs and reviews follow the repository's local checks instead of trying to reproduce all of CI. This also applies when you retry a timed-out card.

## 0.2.21 - 2026-12-16

- No user-facing changes.

## 0.2.20 - 2026-12-16

- No user-facing changes.

## 0.2.19 - 2026-12-16

- No user-facing changes.

## 0.2.18 - 2026-12-12

- Purging an archived card's attachments adds a line to the card's history, saying how many files and bytes went.

## 0.2.17 - 2026-12-12

- No user-facing changes.

## 0.2.16 - 2026-12-12

- When Topiary brings a Review card up to date after a card it depends on merges, its Git write no longer freezes the server. A start, Approve or push on that card waits until the write finishes, and no agent review begins partway through it.

## 0.2.15 - 2026-12-12

- A start that waits for a run slot or a server restart now keeps who asked for it. Your own start or requested changes no longer wait for the machine's agent limit, a start queued during a restart waits while its pull request's checks run instead of starting beside them, and a reviewer send-back or restart retry is dropped once its card leaves Review or Failed. Queued starts from older versions whose origin Topiary can't tell are cancelled with a note on the card.

## 0.2.14 - 2026-12-12

- Topiary's own CI fix or conflict repair no longer pays for another agent review while the reviewer's hand-off still waits on a person; it keeps that hand-off. A person's start, or a queued start that may be one, gets no such keep and is reviewed as before.

## 0.2.13 - 2026-12-11

- A CI fix, conflict repair or `/topiary` request that waited for a free run now starts only if the pull request, the card's latest attempt and its worktree are as they were when it was sent back. Otherwise Topiary drops it with a note on the card, and the next sync decides again.

## 0.2.12 - 2026-12-11

- GitHub sync now marks a card Done only when a recorded push or the card's clean worktree ties the merged pull request to a run. Any other merge waits for you, with nothing deleted and no automatic review or rerun. Cleanup never force-deletes a branch, and keeps anything that changed after its check.

## 0.2.11 - 2026-12-11

- GitHub sync no longer writes a pull request result over a card whose link, run or push changed while it waited for GitHub, so an older head's checks or a relinked PR's state can't replace newer ones.

## 0.2.10 - 2026-12-11

- Recover interrupted pull request pushes and publication of local merges without repeating a push or opening a duplicate pull request.

## 0.2.9 - 2026-12-11

- Serialize pull request pushes and publishing per card. A new run waits for an interrupted readiness check to stop, and automatic push and readiness hook refusals share one send-back limit.

## 0.2.8 - 2026-12-11

- Draft comments, requests for changes, and Accept findings now wait for the running agent review to finish, even when the card shows a GitHub wait.

## 0.2.7 - 2026-12-11

- The running view includes Ready and Triage cards so the Herdr sidebar can show both lanes without another poll.

## 0.2.6 - 2026-12-11

- An agent-approved card whose pull request is already open is no longer held for a person when its title fails the repository's title check. The open pull request keeps its own title and body, so the check now applies only when Topiary opens a new one.

## 0.2.5 - 2026-12-11

- The server no longer stalls at every turn end of a run while Git checks the run's worktree for changes. On a busy server those checks held it for 45 seconds in 10 hours. `/metrics` now times them in a new `topiary_async_call_duration_seconds` histogram.
- An agent review no longer fails when one of its known gaps is missing a field, such as its path. The verdict stands, and the gap shows on the card and in the pull request as plain text. The reviewer prompt now lists every field a known gap needs.
- While the agent reviewer is reviewing a card's latest attempt, Close, Move to Ready, Reopen, Mark done and a move back to Triage are refused until it gives its verdict, from the board, the CLI and the API, as Run again already was. **Close without merging** is disabled meanwhile. The refusal reads "Agent review is in progress; wait for its result".
- While the agent reviewer is reviewing a card's latest attempt, Close, Move to Ready, Reopen, Mark done and a move back to Triage are refused until it gives its verdict, from the board, the CLI and the API, as Run again already was. **Close without merging** is disabled meanwhile. The refusal reads "Agent review is in progress; wait for its result".

## 0.2.4 - 2026-12-10

- Topiary no longer opens a second pull request for a card whose pull request was just squash-merged on GitHub. When Approve, an agent approval, a CI fix, an automatic PR or Publish as PR finds the branch's pull request already merged and not yet recorded, it pushes nothing, links the card to that merge, and GitHub sync marks it Done. A card reopened after its pull request merged now goes Done again when its next pull request merges, instead of staying in Review.
- Each board now sets how many times the agent reviewer may send a card back to its implementer before a request for changes comes to you, under **Reviewer send-backs** in its limits settings. It was fixed at 2; every board now starts at 10.

## 0.2.3 - 2026-12-09

- Topiary removes the worktree folders of Done and archived cards once they hold no uncommitted work, keeping their branches, so finished cards no longer fill the disk. Running or reopening such a card checks its branch out again, and conflict repair works on a card whose worktree is gone.
- With automatic pull requests on, every attempt is pushed to the card's pull request, not just the first, so the PR always holds the latest work and conflict repair can run on it. Work nobody approved goes up as a draft, and Approve or an agent approval marks it ready.
- Statistics lists each way Topiary steps into a run (the stuck steer, the wrap-up message, send-backs, CI fixes, conflict repairs, automatic retries, kept hand-offs, findings moved to known gaps) with how often it happened, what the runs it started cost, and how its cards ended, so you can tell which ones pay off.

## 0.2.2 - 2026-12-08

- A new pull request's review record now posts every finding as an inline thread. Findings a later review confirmed fixed or judged not valid carry the replies that settled them and are resolved, and the summary says how many threads posted and resolved. While the PR is open, the GitHub sync answers and resolves the threads later reviews settle, including a re-review that pushes nothing; a fix counts only once the PR holds the reviewed work. Topiary's comments and agent-drafted PR descriptions open with the icon of the agent they speak for (🔍 reviewer, 🛠️ coding agent), and a card whose merge only unresolved review threads block shows Resolve threads, with a link, instead of waiting on GitHub.

## 0.2.1 - 2026-12-07

- Approve on a local board no longer freezes the server. Git's commit, merge and push, with the repository's hooks, filters and fsmonitor, run while the board, the API and other runs carry on.
- Approves on one board still run one at a time, in the order they arrive. While Approve works on a card, starting a run on it, commenting, requesting changes, closing it, Withdraw and agent review are refused, the board's integration settings can't change, and a restart waits for it.
- Topiary checks that the repository root still has `main` checked out after Git prepares its conditional update of `refs/heads/main`. Before, Git could fast-forward or rebase whichever branch was checked out, and Approve still marked the card Done.
- This covers every update of local `main`: Approve's merge, bringing `main` level with `origin/main`, resetting it to `origin/main`, and a pull-request board's fast-forward after a sync.
- An automatic conflict repair that the agent reviewer approved waits in Review for you if its settings stop allowing it while the merge runs, such as unattended review being turned off.
- A re-review checks only the criteria, the fix list, and regressions it reproduced on the card's tree and not on main. It sends the card back only for one of those or a blocker: data loss, or a security or privacy exposure. Topiary makes any other requested change a known gap, and approves a request for changes left with none, keeping its checks for you. A regression counts only when the change names its check and reports it failing on the card's tree and passing on main.
- The reviewer's other findings, and findings that cite a Non-goal from the card's `## Non-goals`, are known gaps. The card shows them, and its pull request lists them under `## Known gaps`, which a later push or GitHub sync rewrites when a review adds more. Cards carry `fixList` and `knownGaps`.
- Topiary no longer offers or makes follow-up cards. The run report's **Add to Triage**, **Add to scope**, **Start** and **Drop** buttons, `GET /api/boards/:board/cards/:card/follow-ups`, the `followUp` field on status and close requests, and the review fields `followUps` and `followUpsIssued` are gone. Implementers list work for later under `## Known gaps` in their report. Reviewer follow-ups recorded before the upgrade become their card's known gaps, and existing follow-up cards are left as they are.
- A card waiting on an unfinished dependency never starts a run, whatever its lane or earlier attempts. Before, the check skipped any card that had run before, so a stopped card moved back to Ready after `topiary depend` was picked up again at once. Start, Run again, Recover, reviewer send-backs, CI, hook and comment fixes, and conflict repairs now refuse such a card too, and an automatic one leaves a note on it. A start already queued, such as the retry of a run a restart cut off or a refused push waiting with its hook output, stays queued and starts once the dependencies are Done. On such a card in Review, the reply box reads **Save reply** and Request changes says the feedback is saved without starting a run. The web, TUI and iOS app no longer offer a start or recover for it. `topiary ready` prints `blocked` after a card that will wait, and its help says that with pickup off Ready starts nothing.
- The Herdr plugin runs on Windows too. Its pane is now a Node script, `herdr/pane.mjs`, which starts `topiary running --watch` through the shell so npm's `topiary.cmd` shim works, and both commands start through `node`.
- `docs/openapi.json` now carries the request rules the server enforces: non-blank titles, messages and comments, at least one known setting in a settings update, a reason with any close note, 1 to 500 cards in a bulk action, a new card's uploads each listed once, rooted repository paths, the pull request link and board remote formats, a file comment's line from 1, the numbers `days` and `after` take, and the raw uploads' 1 GiB limit and Content-Type. Approve is described per board. Rules JSON Schema cannot hold, such as the limits the server counts in UTF-16 code units, are in the field's description. Attachments, chat images and metrics list the media types they come as. A test checks the document and the server's checks against the same valid and invalid requests, and the contract test checks those answers' Content-Type and bytes. The server accepts and refuses exactly what it did before, with the same messages.
- Each repository has a **How pull requests merge** setting, used by the Pull requests page's merge button and by **Merge automatically**: merge directly with `gh pr merge --squash`, or comment `@mergifyio queue` or `/trunk merge`. Topiary reads it from `main` on GitHub: a Mergify config (`.mergify.yml`, `.mergify/config.yml`, `.github/mergify.yml`) means Mergify, a top-level `merge` key in `.trunk/trunk.yaml` means Trunk's merge queue, and anything else merges directly. When main can't be read, nothing merges until it can. You can override it in the settings. The button used to post `/trunk merge` on every repository; now it sends the PR URL, method, and head it showed, and a changed repository, method, or head is refused rather than merged another way. It reports what GitHub confirmed: a posted queue command reads "Queue command posted", and "Still open" keeps the button. With a comment-driven queue, automatic merging posts the command once under the same conditions as a direct merge, holding the card meanwhile; GitHub's own merge queue still leaves the PR for a person. Topiary remembers each queue it put a PR in, and before any push to a branch it takes every open PR from that branch out of each of them with `@mergifyio dequeue` or `/trunk cancel`, pushing nothing if one fails. Queue comments and pushes on one branch run one at a time. A `trunk.yaml` GitHub can't return whole counts as unknown, not as no queue.
- Agent reviews are easier to read. Each one says what it came to and why the card is with you, such as "Changes requested · out of reruns". The reviewer keeps its reason to a sentence or two and lists what it checked (each acceptance criterion, fix-list item and persona invariant) as `criteria`, shown as rows with the ones not met first. Requested changes lead with severity and title, and only the newest attempt is open. Reviews carry `criteria`, and `topiary show --key` fills the contract verdict's `criteria` from it.
- A server restart no longer waits for card runs or ends them. Each run's Pi belongs to a small detached shim, under systemd in its own scope (`topiary-run-<run id>.scope`, in the service's slice), so updates, `topiary service restart`, `systemctl --user restart topiary` and code reloads under `npm run dev` leave it running. The shim writes Pi's events to a log in the data directory. The next server replays that log up to where the last one stopped without applying anything twice, then follows it again, so the card reaches Review with its whole transcript. A run that ended while the server was down gets the status it would have had, and only a run whose shim is gone becomes Interrupted. Restarts still wait for agent reviews, chat replies, pull request drafts and pushes, Publish, and runs still in Worktrunk hooks, and refuse new ones meanwhile; `topiary service restart` now signals the server process alone, where it used to stop the whole service at once. A run's time, wrap-up and cost limits hold even with no server running, and count from when it started, so a restart gives it no extra time or money. `topiary service stop` and `uninstall` still end card runs. A hosted server's restart updates install themselves while card runs are going, since those no longer hold a restart back; Review's pull request drafts and hook checks under way still do, and queued ones wait for the next server. A secret Topiary learns while a run is going (a webhook saved in Settings, say) reaches the run's shim over a socket, so the run's log hides it from then on. Windows keeps the old behaviour: restarts wait for runs, and stopping the server ends them.
- A Review card whose agent review stopped without a verdict (the reviewer's time or output limit, a crash, or an unusable reply) offers **Review again**, as does `topiary review-again CARD_ID --yes`. It queues another agent review of the same attempt without a new run, under the board's reviewer concurrency, and only while the work is unchanged since that review. If the work changes before the reviewer starts, even across a restart, Topiary cancels it and the card goes back to the stopped review's hand-off; your Approve while it waits cancels it too. On a pull-request board, an approval on Review again marks a legacy hand-off draft pull request ready for review when its branch is exactly the approved commit; if someone pushed to the branch, or GitHub refuses, the card stays in Review for you. `topiary show` prints the command when it applies. Reviews that already stopped with the reviewer-failure hand-off, such as those cut off at the old 20-minute limit, qualify too.
- The Review diff opens for a change of any size. It used to refuse more than 200 files or 2 MB of patches, so such a card couldn't be approved, commented on or sent back in Topiary. Now every changed file is listed; past 2 MB of patches, the remaining files show without a patch, with a notice pointing to the card's worktree. Approve, Request changes and card comments work as usual, and line comments go on the patches shown. **Accept findings** is now offered on any review: on a run that changed files, it moves the card to Done without merging, and the changes stay on the card's branch and worktree. In `GET /api/boards/:board/cards/:card/review`, such a file's `patch` is `null`. The iOS app lists those files by path.
- An agent review that groups findings into one kind of problem now lists every instance it found and the search that finds them. A re-review counts that fix-list item done when those instances are fixed and the same search finds no more. An instance found some other way becomes a known gap unless it is a blocker, so a fix item no longer stays "partly done" round after round. The implementer runs the reviewer's search to find every instance.
- A card the agent reviewer hands to you says why on its tile, in `topiary running` and in the Herdr pane: "Changes requested" when it asked for changes the card is out of reruns for, "Review stopped" when the review ended before a verdict, and "Needs you" for anything else. `reviewAction` gains `changes_requested` and `review_stopped`. The Reviews tab uses the same words.
- When Topiary opens a pull request for a card the agent reviewer checked, including through **Publish as PR**, it posts the review record on it: one comment with how many review rounds ran, how many findings a later review confirmed fixed, and how many are left for a person. Each finding left for a person goes on the diff as an inline review comment, as "Severity · Category: title" with why and the fix. It sits on its line only when its file is unchanged since the review; otherwise it goes on its file and names the line. A fix-list item counts as fixed only when a later review records it as met, and findings no later review recorded a status for are left for a person and marked as such. Topiary keeps every review that reaches a verdict as a round, so a second review of the same attempt counts, and upgrading turns each existing verdict into one round. Posting starts once the pull request is recorded and nothing waits for it; a failure is only logged.
- On cards with acceptance criteria, the reviewer reports which criteria it checked. A card's first agent review sets its fix list: the changes it requests join the card's scope. Every later attempt gets the fix list, including one you start by hand after the send-backs run out.
- `topiary running --json` and the running view now carry each waiting card's pull request state and checks, so a pane can say a card waits on failing CI rather than just "Your turn".
- `topiary running` makes one request per poll, `GET /api/running/view`, which the server answers with the running view already computed. It used to fetch every card on every board each time. In `--json`, a waiting card now carries only `id`, `title`, `repo`, `status`, `reviewWait`, `reviewAction`, `reviewSince`, `updatedAt` and `failureSummary`. Against an older server, `running` still works the old way.
- On Linux, stopping or restarting the Topiary service no longer marks it failed. npm exits 143 when systemd sends SIGTERM, and the unit `topiary service install` writes now counts that as a clean stop. Run `topiary service install` again to update an installed unit.
- A run's error and a card's pull request error keep their line breaks. The first line reads as a sentence, and the Git or hook output under it sits in a scrollable block that opens at its end, where the failing check is. A long pull request error now keeps that end instead of cutting it off at 4,000 characters.
- Conflict hotspots are a Triage card instead of banners on the board. When a file conflicts on 3 or more cards within 14 days, Topiary lists it on the repository's one **Plan fixes for files that keep conflicting** card, which asks an agent to find why each file keeps conflicting and plan a fix that fits the repository, or call it ordinary churn. The card lists paths as JSON, so a path with backticks or newlines stays one file name, and names each card's pull request, merge commit and branch. Topiary writes the card's description, so editing it is refused. Later hotspots join the card while it is in Triage, a card that left Triage can't go back, and closing it dismisses its files until they conflict again. Hotspots from before the upgrade get their card when the server starts, and a removed board gets none. The banners, their **Dismiss** button and `POST /api/boards/:board/conflict-hotspots/dismiss` are gone, and the board list no longer carries `conflictHotspots`.
- A `topiary-plan` block holding an empty list is a plan with nothing to do: the report says no cards are needed and offers no **Create cards** button. Before, it showed as an error.
- A service installs releases, not every commit on `main`. The update check asks GitHub for the latest published release and installs the commit its tag points at on `origin`, and the update notice shows the release's published notes instead of commit subjects. A fresh install starts on the latest release with `node scripts/latest-release.mjs checkout` before `npm install`. To keep following `main`, set `TOPIARY_UPDATE_CHANNEL=main` in `~/.config/topiary/topiary.env` and run `topiary service restart`. **Settings > Updates** shows the channel.

## 0.2.0 - 2026-11-30

Topiary's first tagged release. Later releases upgrade from this one. If you run Topiary from a checkout of `main`, read **Before you upgrade** first.

### Before you upgrade

- The product is now called Topiary, and older names are no longer read. The repository is github.com/aglowinthefield/topiary, the CLI is `topiary`, settings are `TOPIARY_*` in `~/.config/topiary/topiary.env`, data lives in `~/.local/share/topiary/topiary.sqlite`, the service is `topiary.service`, card branches are `topiary/<card>`, metrics are `topiary_*`, the PR command is `/topiary` and app ids are `dev.topiary.*`.
- To upgrade an install that ran as Alice or Bakery, follow [Upgrading from Alice](https://github.com/aglowinthefield/topiary/blob/v0.2.0/docs/upgrading-from-alice.md) before you start this release. It keeps the data directory where it is and points `TOPIARY_DATA_DIR` at it, renames the database to `topiary.sqlite` and the card branches to `topiary/<card>`, and rebuilds the UI. Started without these steps, Topiary opens a new, empty database in `~/.local/share/topiary`, and serves the old UI if `dist/` is already built.
- Topiary needs Node 24.10 or newer and Pi 1.0.4 or newer. `topiary doctor` fails an older Node or Pi with the version it found and how to update, and the server stops at startup on an older Node before it touches the database.
- Schema changes run as migrations, one file each in `server/migrations`, recorded by name in the database so each runs once. The first, the baseline, brings a database from any earlier version to the 0.2.0 schema on its first start: it adds missing tables and columns, rebuilds tables whose checks reject newer values, and backfills values once, such as card sources, close reasons, run time limits, webhook settings and retired board icons. Each migration applied, the baseline included, raises `PRAGMA user_version` by one from 5.
- Before a start applies any migration, Topiary copies the database to `<data dir>/backups/`. The pending migrations run in one transaction, so if one fails none is applied and the server refuses to start, naming the copy. `topiary backup` takes a copy at any time, `topiary restore-backup FILE` puts one back with the server stopped, and only the newest five copies are kept.
- Topiary refuses to start on a database a newer release has migrated, and says to update Topiary instead. To go back to an older release after upgrading, restore the backup taken before the upgrade, which loses changes made since.
- Sentinels are gone: the Sentinels page, the `/api/sentinels` routes, `topiary sentinels` and the `sentinel-*` commands, the PR lock comments, `/topiary` comments on PRs Topiary didn't open, and `TOPIARY_FEATURE_SENTINELS`, `TOPIARY_SENTINEL`, `TOPIARY_SENTINEL_MS` and `TOPIARY_OWNER`. On first start, Topiary archives the job cards sentinels made; their history keeps the status they had. `/topiary` comments on a card's own PR still send it back.
- GitHub pull request mode is always available. The `TOPIARY_FEATURE_PULL_REQUESTS` switch is gone, and a board stored as GitHub pull requests integrates that way again.
- The auto-review verification command, the merge limit, `topiary board --merge-limit` and `scripts/verify.sh` are gone. The agent reviewer runs the repository's checks itself.
- The Discord webhook is now a general **Webhook** in Settings, and a saved Discord webhook moves over in the Discord format. `TOPIARY_DISCORD_WEBHOOK_URL` and `ALICE_DISCORD_WEBHOOK_URL` still work when Settings has none, with a deprecation warning at startup. Both go away in the next release, so paste the URL into Settings instead. The settings API's `discordWebhookUrl` is now `webhookUrl` and `webhookFormat` (`json` or `discord`).
- Spend limits sit behind one **Limits** switch per board, and existing boards start with it off. Turn it on in the board settings or with `topiary limits on` to keep a daily start limit, cost budget or reviewer diff cap you had set.

### Runs

- Stop and the run timeout end everything a run started, not only Pi. Each card run, agent review, chat and discussion runs in its own process group, or on Windows in its own job object, so a test runner or dev server the agent left running ends with it. A process that ignores SIGTERM gets SIGKILL 5 seconds later. On Windows, a program that asks to leave the run's job fails to start.
- The run time limit is a board setting in **Limits**, from 15 minutes to 24 hours, defaulting to 60 minutes, and it always applies. With Limits on, a per-run cost limit stops a run as soon as Pi reports it has spent more and marks it Failed with "Over cost limit". Such a run is never retried automatically. `topiary limits` shows both limits.
- Ten minutes before a run reaches its time limit, Topiary tells it to stop starting new work and write its report with evidence attached. A run that settles in time reaches Review with that report instead of being killed without one.
- The attempt after a run timeout continues the timed-out Pi session with a short message asking it to finish the remaining work and write its report, instead of sending the whole task again. If the session file is gone, it starts a fresh session with the whole task.
- A run that seems to be going in circles shows **May be stuck** on its card and sends a browser notification, long before the run timeout. Topiary flags a run that repeats one tool call 5 times in its last 20 calls, or goes 25 turns without changing files (60 at the start). It asks the agent once to try another approach, and the flag clears when the run changes files again.
- A machine-wide limit on agents at once covers card runs and agent reviews on every board. It defaults to a quarter of the CPU cores, and you set it in **Settings > General** or with `topiary agents N|auto`. Automatic work waits for a slot; a run you start yourself always starts.
- A free agent slot goes to a waiting agent review or automatic pull request before pickup starts another card, so finished cards no longer pile up in Review with nothing reviewing them. Pull request drafts outside an agent review take an agent slot while Pi writes them and wait for one when the machine is full. A draft you ask for in the pull request dialog starts at once.
- A failed or interrupted automatic run no longer pauses pickup. Its card waits for you and the next Ready card starts. Only an authentication or billing refusal from the provider still pauses pickup, since every card would fail the same way.
- A run cut off by a server restart whose Pi process is gone no longer waits in Interrupted for you to click Release. Its card moves to Failed and starts again once, waiting for a free run slot; if the attempt before it was also interrupted, the card stays in Failed. Only a run whose Pi may still be running keeps the Interrupted banner.
- A work prompt over 15,000 characters goes to Pi as a file Pi reads, so a long card or many review comments no longer stop a run from starting on Windows or Linux. The limit of 25 review comments per request is gone.

### Agent review

- The agent reviewer runs the repository's checks itself instead of sending a card back for missing proof. It gets the implementer's report and the card's attachments, and opens attached screenshots to judge them.
- The agent reviewer has the board's run time limit, 60 minutes by default, instead of a fixed 20 minutes, so a repository with a long test suite gets a verdict.
- A finished review counts whatever the length of its reason, change comments or checks; only a malformed verdict is refused. A comment past GitHub's 65,536-character limit is cut to fit, with a note.
- When the reviewer hands a card to you, it lists the checks only a person can do (a device run, a look at both themes, staging) as checkboxes on the card. Ticks are saved per attempt, a re-review that replaces the list starts it fresh, and `topiary show` prints the list.
- A second agent review starts from the first one's findings: it checks each change it asked for as fixed, partly fixed, not fixed or not a real problem, then reviews what changed since and the rest of the diff. When several findings are one kind of problem, it names the kind, and the implementer is asked to fix every instance.
- Cards show how often the reviewer sent them back, for example 1/2, and say when the next request for changes goes to you.
- A card out of send-backs is no longer reviewed again when only `main` moved under it and its own changes are exactly as reviewed. Any edit to the card's changes is reviewed as before, and so is every manual retry.
- A repository with personas (`docs/personas/*.md` on `main`) has the reviewer check each change against their invariants too, citing an invariant's id when it sends work back for breaking one.
- The reviewer, the pull request drafter and discussions read the whole card description. Before, they read only its first 8,000 or 4,000 characters.
- On a local board, an agent-approved card waits for your Approve. Pull-request boards still open the PR. The one exception is a conflict repair, below.

### Review and merging

- On a local board, **Approve N** in the Review lane header (or `topiary approve-approved`, then `--yes`) approves every agent-approved card, oldest first, after one confirmation that names the count. It stops at the first card that conflicts, fails or changed since the agent reviewed it, and reports which cards merged.
- Local boards repair merge conflicts without you, as pull-request boards do. A conflict at Approve starts a repair run, and after any card merges into local `main`, Topiary repairs the cards in Review that now conflict. **A repaired card can reach `main` without your Approve**: it merges when the agent reviewer approves the repair and it changed only the files that conflicted.
- When a card merges, cards in Review that depend on it are brought up to date with `main`, keeping their uncommitted work, and reviewed again. One that would conflict is left unchanged and shows the conflict.
- A diff you loaded in Review stays approvable when another card merges into `main` and this card's own diff is unchanged.
- Requesting changes while the board is at its run limit queues the next attempt instead of dropping it. The card shows as **Rerun queued** and starts with your comments once a run finishes.
- The Review tab opens with the files the run saved with `topiary attach`, above the diff: screenshots as thumbnails that open at their natural size, other files as download links.
- Topiary's commits and merges use your Git name and email instead of `Topiary <topiary@localhost>`, so a commit signed with your key shows as verified.
- A file that conflicts on 3 or more cards within 14 days gets a notice on its board, with a structural fix such as generating the file, ordering the cards with dependencies, or `merge=union` for prose and list files. **Dismiss** hides it until the file conflicts again.
- A review diff whose Git output overflows says which command printed too much, and a patch over 8 MB shows the viewer's usual 2 MB refusal.

### Pull requests
- On a pull-request board, Topiary also follows a title policy in `config/pr-title-policy.json` (a `types` list, and `scopes` as a list or null for any scope). It reads the file from `origin/main`, since such a check runs on the base commit, ahead of any title workflow in the card's checkout, which the card could have changed, and checks titles with the same grammar: one scope compared whole, so `feat(web,api)` and `feat( web )` fail a `web`/`api` list. The drafting agent is given the policy, the Approve dialog flags a title that fails it, and Approve, unattended review, automatic pull requests and **Publish as PR** refuse such a title before pushing. A draft kept from before the policy changed on main is checked against the new one. If a PR Topiary found open closes before it opens one, it stops and asks you to try again instead of opening a PR whose title it never checked. Before, these boards opened PRs under the card title, such as `gh-7803/t1: Add connectable table`, which the check rejected. A policy file the check cannot parse is reported, since it fails every title. The task key stays in the PR body's footer.

- Every attempt starts on current main, and every agent review judges the work against it: `origin/main`, fetched at start, on a pull-request board, and local `main` otherwise. Before Pi starts, Topiary brings the card's worktree up to date, keeping its uncommitted work uncommitted. If that would conflict, it changes nothing and the attempt starts by doing it. Before, only a first attempt started from fresh `origin/main`, and a retry was rebased only when its branch was clean and never pushed. A local board's card now starts from local `main` rather than the checkout's `HEAD` or `origin/main`. A pull-request board's review whose fetch fails now stops for a person rather than judging the work against the last fetched `origin/main`. The review brings the worktree up to date the same way, so the reviewer's build and tests run on the merged tree, and work that doesn't merge cleanly is sent back naming the conflicting files without a reviewer run. **Run again on current main** in Today is now **Run again**, and the start API ignores its `currentMain` field.
- Topiary merges approved pull requests itself. On a pull-request board with **Merge automatically** on, GitHub sync runs `gh pr merge --squash --match-head-commit <head>` on a card's PR when the agent reviewer approved its latest attempt at the exact tree of the PR head, every check it left for a person is ticked, the head is the commit Topiary's push put on GitHub for that attempt, and the card has no local work beyond it. GitHub must also report, live, that the PR targets main with no conflict, no merge queue and passing combined checks. Topiary checks the board and card again just before merging, starts no run on the card while it merges, never uses `--admin`, and says on the PR that it merged it and why only after GitHub confirms its squash merge (a PR `gh` reports already merged is not Topiary's). A refusal, or a `gh` that exits without merging, stays on the card while that head is open, that head isn't tried again, and the PR waits for a person as before. While main's latest commit fails its checks, automatic merging pauses on that board and the banner names the commit; only a newer passing commit built on the failed one resumes it, not a rerun or a rollback. The setting is on for new boards and, at upgrade, for existing boards with a known GitHub remote other than `silkcx/silk-remix`. After a PR merges, Topiary now keeps a card's worktree and branch when they hold commits the merged head lacks. The delivery persona retires I1 (only a person merges) for I5, this rule.
- Only failed conflict repairs count toward the 3-repair limit on a pull request. A repair fails when its run fails, or when the PR head it leaves, changed or not, still conflicts with the `origin/main` tip the run fetched and was told to merge. A repair waiting for a run slot has no outcome yet, and a run the provider blocks passes its repair to its retry. A blocked CI fix or conflict repair's retry is now pushed without Approve again, as the blocked run would have been. While approved PRs merge one at a time, main moves under the rest, so a repair that worked was followed by a new conflict within minutes and used up the limit: on 2026-11-29, #161 to #164 used all three in about an hour. A card stops after 10 repairs in all, so a file every merge touches can't loop forever. A PR stopped under the old count gets another repair on the next sync.

- Pull-request boards draft the PR and run the repository's commit and pre-push hooks when a run reaches Review, so **Approve and open PR** opens with the draft ready and pushes without running the hooks again. A hook that fails at Review goes back to the agent, up to 2 times in a row.
- A card the agent reviewer hands to you, or sends back too often, still gets a draft pull request with its findings.
- The pull request drafter works on diffs of any size. Before, a run that changed more than 200 files or 2 MB failed to open a pull request. It sends Pi its prompt on stdin, so a long template and patch no longer stop it on Windows.
- **Approve and update PR #N** pushes to the open PR without a confirmation prompt.
- Topiary keeps one status comment per pull request and edits it in place. Its PR comments end in a plain-text "Posted by Topiary" line instead of an icon loaded from GitHub.
- A Failed card whose pull request someone fixes and merges on GitHub goes to Done.
- Running a card again after its pull request closed no longer fails it again: the new attempt waits for Approve, which opens a new PR.

### Cards

- New cards start in Ready when someone already decided on them: cards typed in the board, Capture or the CLI, accepted plan tasks, and cards from agents such as Hermes. Follow-ups, and API cards that name no source, still start in Triage. Use `topiary add --triage`, `"triage": true` in the API, or the Triage option in Capture and the new-card dialog to hold a card there.
- Moving a Triage card to Ready checks its text first. A card that asks for something only a person can do, or never says what done looks like, shows its flags with **Edit** and **Ready anyway**. `topiary ready` prints the flags and needs `--yes` to move a flagged card.
- Creating a card can't make a duplicate or a half-made card. A second submit is ignored, trying again after a lost reply returns the card already made, and a card with files is made with them in one request or not at all. If you edit the draft before trying again, Topiary settles the first try first, so your edits are never dropped.
- Pasting an image into the New card form attaches it.
- Cards record where they came from (`ui`, `cli`, `plan`, `follow-up`, `pr-comment`, or the agent name an API caller sends as `source`), shown on the Details tab.
- Closing a card without merging asks why: duplicate, wrong approach, not needed, superseded, or other with a note. `topiary close CARD --reason duplicate` and the iOS app do the same, and Statistics counts closes by reason.
- Marking a card with run work Done points you to **Close without merging** or `topiary close CARD_ID`, which works from Triage, Ready, Failed and Review.
- You decide a run's follow-ups while you review its card: **Start** makes one a Ready card and **Drop** closes it without a run. A row shows the follow-up's current title and acts only on that card, and an open report checks the list every 4 seconds.
- A plan keeps all its subtasks. Before, a plan of more than 20 was refused after the planning run had finished.

### Boards and the web app

- With no boards, Topiary opens a setup screen. It runs the `topiary doctor` checks with the fix for each problem, asks for a repository, and offers a first card with its expected cost (about $0.10 to $0.50). The card waits in Triage, so nothing paid starts until you move it.
- Topiary has its own look, house-topiary, as the Default palette: faint sage paper in light, Everforest's dark hard in dark, a Fraunces display title, and cards edged in hairlines, with only failed cards keeping a status stripe.
- Today has two columns. Stale reviews, the rest of Needs you and Agent approved, each with Approve, Run again and Close, sit on the left. In progress and Finished since your last visit sit on the right, and a running card shows a small growing hedge.
- Topiary's mark and repository icons are pixel trees and wild plants, in the web app, on iOS and in the favicon. Each board moves to a tree once, and the old icon images stay in `public/icons` so old PR comments still show theirs.
- Empty lanes stay collapsed, and lanes holding only Done or archived cards start collapsed. The Auto-collapse checkbox and its `autoCollapseEmptySwimlanes` setting are gone.
- Statistics has a **Churn** panel with one row per board and week: runs, runs per card, rework's share of spend by reason, agent reviewer send-backs by reason, runs that timed out or that you stopped, and the cards with the most runs.

### Notifications

- **Webhook** in Settings posts the run-finished and run-failed messages to any `http` or `https` URL without a username or password, as JSON or as a Discord embed.
- Browser notifications use Web Push: turn on **Notify this browser when a card needs you** in Settings to get one when a card becomes your turn or fails, even with no Topiary tab open. It needs HTTPS or localhost.

### Command line

- Every `topiary doctor` warning and failure links to its section of the new [docs/troubleshooting.md](docs/troubleshooting.md): on a terminal on its own `help:` line under the row, and piped (even with `FORCE_COLOR` set) at the end of the row's detail after `; help: `, so each check stays one tab-separated record. Tabs and line breaks in a name or detail, such as a multiline GitHub error, print as `\t` and `\n`. `--json` gives the link as `help` and keeps the detail as it was. A test checks that every check that can fail or warn has a section. Doctor's warning for a lock without a PID, and the server's refusal to start on one, now point to the troubleshooting page's check that no process owns the data directory instead of saying to remove the lock if no server is starting. The README fits on one screen before the tour: what Topiary is, install with `npm link`, `npm run dev` or the service as alternatives, a first card, and links. The reference is split into topic pages ([GitHub pull request mode](docs/github.md), [automation](docs/automation.md), [CLI](docs/cli.md) and [server and hosting](docs/server.md), which now has [Windows](docs/server.md#windows) steps), and the CLI page shows commands as `topiary ...`. [docs/upgrading.md](docs/upgrading.md) and [CONTRIBUTING.md](CONTRIBUTING.md) are new. Upgrading covers stopping every server before touching the database, backing up and rolling back the database with its `-wal` file and attachments, rebuilding the UI when you switch versions by hand, and moving an Alice install across. Doctor's `worktrunk` row no longer prints `wt` twice.

- `topiary` has a help screen, per-command help (`topiary help start`), typo suggestions, and aligned, coloured output on a terminal. Piped output is unchanged. `npm link` puts it on your `PATH`.
- `topiary tui` looks like the web board and fills the terminal, with a board sidebar, Today on `0`, mouse support, and `/` to find a card.
- `topiary running [--watch]` shows what Topiary is doing on every board, sized for a terminal pane about 40 columns wide. A Herdr plugin in `herdr/` opens it as a narrow split; see the CLI section of `docs/reference.md` to install it.
- `topiary open [CARD_ID]` opens the board, or a card, in the browser and prints the URL.
- A CLI request that times out says Topiary didn't answer in time and may still be working, instead of "Cannot reach Topiary".
- `topiary doctor` names the server it reached and whether it's local or remote, checks Node, Git, your Git identity, Pi and its models, gh, Worktrunk and the data directory side by side, and ends with `INFO` rows on the CLI and server. It fails `pi models` when Pi prints "No models available".

### Security

- [docs/security.md](https://github.com/aglowinthefield/topiary/blob/v0.2.0/docs/security.md) is Topiary's trust model: what a run can read and write, the commands Topiary runs, what leaves the machine, what Topiary stores, and when it pushes. The run confirmation links to it and says Pi runs with the Topiary server account's files and credentials.
- Topiary replaces secrets with `[redacted]` wherever an agent, a command or a person could repeat them: its log, the text it stores and shows, push progress, webhook messages, and pull request titles, bodies and comments. A secret is the webhook URL and its token, or any environment value of 12 or more characters whose name contains `TOKEN`, `SECRET`, `KEY`, `PASSWORD` or `WEBHOOK`. Agents and hooks no longer inherit the webhook environment variables.

### Running the server

- A hosted server installs an update that needs a restart by itself when nothing is running. While work runs, it waits for **Update and restart**.
- `topiary service restart` drains only the server process, so active runs finish before it restarts. Before, it signalled every Pi run in the service too.
- The server stays responsive on a busy machine. The 2-second pickup tick took 880 ms on a 29-card queue and now takes 17 ms.
- `TOPIARY_METRICS=1` serves Prometheus metrics on `/metrics`: runs, outcomes, run time, spend and tokens per repository and model, agent reviews, cards per lane, each run going now, blocking Git call times by call site, and event loop delay. See `docs/metrics.md`.
- `scripts/install-desktop.sh` keeps a Mac's Topiary.app built from `origin/main`, rebuilding only when desktop code changed; `--launchd` runs it every hour.

### API and development

- Every API route is declared once in a route table in `server/index.ts`, with Zod schemas for its path parameters and request body. A body that fails its schema answers 400 with an `issues` list naming each field that failed.
- `docs/openapi.json` (OpenAPI 3.1) is the API's contract for other clients, generated by `npm run openapi` from `server/contract.ts`. It covers every route's parameters, request body and responses, including the chat event stream. The build fails when it is out of date, and a test checks every route's answer against its schema.
- `npm run build`, and so CI, runs [knip](https://knip.dev) and fails on unused files, dependencies and exports.
- CI splits the test files into three jobs per OS, with the build in the first, so a pull request's checks finish in about 9 minutes instead of 15.
- Docs and examples use generic host names such as `topiary.example.ts.net`. The iOS scripts need `MAC_HOST` and `TOPIARY_URL` set.
