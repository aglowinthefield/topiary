# Changelog

Changes since the last release are in [changelog.d](changelog.d), one file per change, until `npm run release` gathers them here.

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
