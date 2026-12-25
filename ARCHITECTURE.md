# Architecture

## Goals

Topiary takes a Ready coding card through review and merge. An external planner can submit work with `topiary create --key KEY` and read the result with `topiary show --key KEY --json`.

Topiary runs Pi in a worktree, checks the reviewed change and handles failed checks or merge conflicts. The board shows the card's state and cost.

## Context

```mermaid
flowchart LR
  tom["Tom"]:::ext -->|inspects, HTTP or CLI| app
  planner["External<br/>planner"]:::ext -->|sends keys, CLI| app
  herdr["Herdr"]:::ext -->|opens a pane, CLI| app
  subgraph context["Topiary"]
    app["Card lifecycle<br/>server/index.ts"]
  end
  app -->|runs, JSONL| pi["Pi"]:::ext
  app -->|runs, CLI| git["Git + Worktrunk"]:::ext
  app -->|merges, gh| github["GitHub and CI"]:::ext
  app -->|notifies, HTTP| push["Web Push<br/>Webhook receiver"]:::ext
  app -->|sends, OTLP| collector["OTLP collector"]:::ext
  app -->|installs, npm| registry["npm registry"]:::ext
  classDef ext stroke-dasharray:5 4
```

The server owns card state. GitHub supplies evidence of a PR merge. Clients display the result.

## Containers

```mermaid
flowchart TB
  subgraph plugin["Herdr plugin · Node"]
    h["pane.mjs"]
  end
  subgraph cmd["CLI · Node"]
    k["topiary.mjs"]
  end
  subgraph native["Desktop · Tauri"]
    d["main.rs"]
  end
  subgraph push["Push worker · service worker"]
    w["sw.js"]
  end
  subgraph web["Browser · React"]
    a["entry.tsx"]
  end
  subgraph phone["iOS · SwiftUI"]
    i["AppStore.swift"]
  end
  subgraph server["Server · Node"]
    s["server/index.ts"]
  end
  subgraph store["SQLite · embedded"]
    b[("topiary.sqlite")]
  end
  subgraph keeper["Run keeper · detached Node"]
    p["pi-shim.mjs"]
  end
  subgraph updater["Updater · Bash and Node"]
    u["update.sh"]
  end
  h -->|watches, CLI| k
  d -->|loads, webview| a
  w -->|opens, URL| a
  k -->|calls, HTTP| s
  a -->|polls, HTTP| s
  i -->|polls, HTTP| s
  s -->|reads and writes, SQL| b
  s -->|launches, stdin| p
  p -->|logs, JSONL| s
  s -->|installs, shell| u
  u -->|stages builds, files| s
```

- **One card:** The CLI calls the [keyed route](server/index.ts). [Card reports](server/task-state.ts) finds the card by repository and key, selects the latest review with a verdict and reads the card's SHA from the repository's merge map. The [contract](docs/contract/README.md) defines the result.
- **One run:** [Run](server/worker.ts) claims the card and starts the run keeper. The keeper enforces [run limits](docs/personas/runs.md) across server restarts. On restart the server checks the run's identity and replays the log.
- **One merge:** [Delivery](server/integration.ts) handles local approval or a GitHub pull request. Review applies to a snapshot. Automatic PR merge requires a fresh check of the approved head and the other [delivery/I5 conditions](docs/personas/delivery.md).

## Components

Follow a container link to its calls, files and tests. Dependencies include callbacks and shared rules, so they can run in both directions.

<details open>
<summary>Entry points and dependencies</summary>

| Component | Container | Owns | Entry point | Depends on |
| --- | --- | --- | --- | --- |
| Requests | [Server](#server) | Routes, host checks, uploads, API schema | [`index.ts`](server/index.ts) | Card, Run, Review, Delivery, Card reports, Health, Conversation, Notifications |
| Card | [Server](#server) | Boards, lifecycle, settings, history | [`board.ts`](server/board.ts)<br>[`lifecycle.ts`](server/lifecycle.ts) | Records, Run, Review, Delivery, Board view |
| Run | [Server](#server) | Pickup, worktrees, Pi runs, replay | [`worker.ts`](server/worker.ts) | Card, Records, Run custody, Git, Worktrunk, Pi |
| Review | [Server](#server) | Review evidence, verdicts, readiness | [`auto-review.ts`](server/auto-review.ts) | Card, Delivery, Run, Git, Pi |
| Delivery | [Server](#server) | Diff, push, PR, repair, merge | [`integration.ts`](server/integration.ts)<br>[`github.ts`](server/github.ts) | Card, Review, Run, Git, GitHub, Pi |
| Card reports | [Server](#server) | Keyed task state, usage, activity | [`task-state.ts`](server/task-state.ts) | Card, Review |
| Health | [Server](#server) | Startup, locks, diagnostics, updates | [`doctor.ts`](server/doctor.ts) | Git, Updater, host filesystem |
| Conversation | [Server](#server) | Chat and card questions | [`chat.ts`](server/chat.ts) | Card, Pi |
| Notifications | [Server](#server) | Push, webhooks, telemetry | [`push.ts`](server/push.ts) | Card, Records, Web Push, webhook receiver, telemetry collector |
| Records | [SQLite](#sqlite) | Schema, migrations, backups | [`migrate.ts`](server/migrate.ts)<br>[`backup.ts`](server/backup.ts) | SQLite, filesystem |
| Run custody | [Run keeper](#run-keeper) | Pi process, limits, event log and redaction | [`pi-shim.mjs`](server/pi-shim.mjs) | Pi, filesystem, process groups |
| Wrap-up | [Run keeper](#run-keeper) | Wrap-up message and session record | [`pi-wrap-up.mjs`](scripts/pi-wrap-up.mjs) | Pi, mailbox file |
| Commands | [CLI](#cli) | Commands and board selection | [`topiary.mjs`](scripts/topiary.mjs) | Requests, Terminal, Service, Records |
| Terminal | [CLI](#cli) | Interactive board and rendering | [`cli-tui.mjs`](scripts/cli-tui.mjs) | Commands, Card, terminal |
| Service | [CLI](#cli) | Host checks and service registration | [`service.mjs`](scripts/service.mjs) | Host scheduler |
| Release selection | [Updater](#updater) | Release metadata and tag verification | [`latest-release.mjs`](scripts/latest-release.mjs) | GitHub, Git |
| Installation | [Updater](#updater) | Update fetch, build, staging | [`update.sh`](scripts/update.sh) | Release selection, Git, npm |
| Board view | [Browser](#browser) | Navigation, Today, polling, card selection | [`main.tsx`](src/main.tsx)<br>[`api.ts`](src/api.ts) | Requests, Card details, Chat, Visualizer, Settings, Presentation |
| Card details | [Browser](#browser) | Attempts, review, comments, PR actions | [`card-details.tsx`](src/card-details.tsx) | Requests, Board view, Presentation |
| Chat | [Browser](#browser) | Topics, streams, history | [`chat.tsx`](src/chat.tsx) | Requests, Presentation |
| Visualizer | [Browser](#browser) | Graph, layout, scene | [`visualizer.tsx`](src/visualizer/visualizer.tsx) | Board view, Presentation, layout worker |
| Settings | [Browser](#browser) | Setup, usage, logs, push, updates | [`settings.tsx`](src/settings.tsx) | Requests, Push worker, Presentation |
| Presentation | [Browser](#browser) | Theme, controls, Markdown, assets | [`style.css`](src/style.css) | Browser APIs, fonts |
| Notification click | [Push worker](#push-worker) | Notification display and click handling | [`sw.js`](public/sw.js) | Web Push, Board view |
| Board screens | [iOS](#ios) | Display, session state, actions | [`AppStore.swift`](ios/Topiary/App/AppStore.swift) | Card draft, Server connection |
| Card draft | [iOS](#ios) | Retrying a create after a lost reply | [`CardDraft.swift`](ios/Topiary/Networking/CardDraft.swift) | Server connection |
| Server connection | [iOS](#ios) | Transport and decoding | [`APIClient.swift`](ios/Topiary/Networking/APIClient.swift) | Requests, URLSession |
| Connection screen | [Desktop](#desktop) | Server address and opt-in | [`connection.js`](desktop/connection.js) | Native window |
| Native window | [Desktop](#desktop) | Server probe, saved address, navigation | [`main.rs`](src-tauri/src/main.rs) | Requests, Board view, operating system |
| Pane selection | [Herdr](#herdr) | Session lock and pane toggle | [`toggle.mjs`](herdr/toggle.mjs) | Herdr |
| Running pane | [Herdr](#herdr) | Watching active work and displaying errors | [`pane.mjs`](herdr/pane.mjs) | Commands, Herdr |

</details>

## Files and tests

Each path has one owner here, even when several components import it. Update the map in the same commit that moves a file. In the tables, `**` includes a directory's descendants and `.` means the repository root.

In `tests/`, bare names omit `.test.ts` and `*` matches a group of names. Other tests and helpers include their extensions.

### Server

```mermaid
flowchart LR
  subgraph node["Server · Node"]
    direction LR
    req["Requests<br/>index.ts"] -->|starts, JS| run["Run<br/>worker.ts"]
    req -->|reads, JS| rep["Card reports<br/>task-state.ts"]
    req -->|checks, JS| health["Health<br/>doctor.ts"]
    req -->|wires, JS| push["Notifications<br/>push.ts"]
    req -->|starts, JS| chat["Conversation<br/>chat.ts"]
    req -->|wires, JS| rev["Review<br/>auto-review.ts"]
    rev -->|checks, JS| del["Delivery<br/>integration.ts"]
    run -->|claims, JS| card["Card<br/>board.ts"]
    rep -->|reads, JS| card
  end
```

<details>
<summary>Server files and tests</summary>

[Lifecycle](server/lifecycle.ts) applies [transitions](docs/lifecycle.md). Delivery records merge results through [Board](server/board.ts), which in turn reads Delivery's GitHub URL rules.

| Component | Directory | Files |
| --- | --- | --- |
| Requests | `docs/` | `openapi.json` |
| Requests | `server/` | `attachments.ts` `contract.ts` `index.ts` `openapi.ts` `router.ts` `schemas.ts` `staged-uploads.ts` |
| Requests | `shared/` | `api.ts` `wire.ts` |
| Requests | `tests/` | `api` `attachment-evidence` `attachments` `contract` `issue-templates` `new-cards-api` `openapi` `remote-host` `route-parity` `routes` `server.ts` `staged-uploads` |
| Card | `docs/` | `later.md` `lifecycle.md` `reference.md` |
| Card | `server/` | `board.ts` `card-history.ts` `lifecycle.ts` `repo-limits.ts` |
| Card | `shared/` | `card-state.ts` |
| Card | `tests/` | `approve-action` `board` `card-body-prompts` `card-history` `card-sort` `close-failed-card` `conflict-hotspot*` `dependencies` `interventions` `lifecycle*` `new-cards` `repo-limits` `review-action` `review-wait-text` |
| Run | `docs/` | `personas/runs.md` |
| Run | `server/` | `agent.ts` `auto-pickup.ts` `failure-summary.ts` `pi-events.ts` `platform.ts` `provider-failure.ts` `run-identity.ts` `secrets.ts` `shared-cache-env.ts` `stuck.ts` `turbo-summary.ts` `worker.ts` |
| Run | `shared/` | `agent-models.ts` `pi.ts` `run-limits.ts` `shared-caches.ts` |
| Run | `tests/` | `agent-models` `agent` `auto-pickup` `drain-start` `failure-summary` `fixtures/run-errors.ts` `fresh-base` `kill-tree-callers` `long-work-prompt` `pi-events` `platform` `provider-failure` `queued-start-replay` `run-reattach` `run-text-redaction` `secrets` `stuck` `turbo-summary` `worker` `worktree-fingerprint-async` |
| Review | `server/` | `auto-review.ts` `fences.ts` `readiness.ts` |
| Review | `shared/` | `criteria.ts` `findings.ts` |
| Review | `tests/` | `auto-review` `frozen-fix-list` `readiness-drain` `review-again` `review-findings` `review-secret-diagnostics` `reviewer-*` |
| Delivery | `docs/` | `automation.md` `github.md` `personas/delivery.md` |
| Delivery | `server/` | `auto-pull-request.ts` `catch-up.ts` `finished-worktrees.ts` `git-identity.ts` `github-markdown.ts` `github-url.ts` `github.ts` `integration.ts` `origin-main.ts` `origin.ts` `pr-draft.ts` `pull-request-feed.ts` `review-record.ts` `root-main.ts` |
| Delivery | `shared/` | `merge-method.ts` |
| Delivery | `tests/` | `auto-merge` `auto-pull-request` `catch-up-input` `conflict-repair-limit` `dependent-update` `finished-worktrees` `git-identity` `github-*` `github-pr-fixture.ts` `integration` `local-*` `merge-cleanup-guard` `merge-method` `merged-pr-no-duplicate` `origin-main` `pr-title-policy` `pull-request-feed` `push-every-attempt` `review-large-diff` `review-record` |
| Delivery | `tests/` | `review-thread-block` `root-main` |
| Card reports | `docs/` | `contract/**` |
| Card reports | `server/` | `nursery.ts` `nursery-session.ts` `read-command.ts` `run-story.ts` `running.ts` `sandbox.ts` `stats.ts` `task-state.ts` |
| Card reports | `shared/` | `run-story.ts` |
| Card reports | `tests/` | `churn` `fixtures/invented-run.ts` `nursery` `running-view` `sandbox` `stats` `task-state` `timelapse` |
| Health | `.config/` | `wt.toml` |
| Health | `.` | `.gitattributes` `.gitignore` `.oxfmtrc.json` `.oxlintrc.json` `.worktreeinclude` `AGENTS.md` `ARCHITECTURE.md` `CHANGELOG.md` `CONTRIBUTING.md` `LICENSE` `README.md` `knip.json` `package-lock.json` `package.json` `tsconfig.json` `vite.config.ts` |
| Health | `.github/` | `ISSUE_TEMPLATE/**` `workflows/ci.yml` |
| Health | `docs/` | `hermes.md` `metrics.md` `personas/server.md` `security.md` `server.md` `troubleshooting.md` `upgrading-from-alice.md` `upgrading.md` |
| Health | `scripts/` | `ci-changes.mjs` `dev-server.mjs` `restart-page.html` |
| Health | `server/` | `blocking.ts` `data-dir.ts` `doctor.ts` `lock.ts` `logs.ts` `metrics.ts` `updates.ts` |
| Health | `tests/` | `ci-changes` `dev-origin` `doctor-*` `doctor` `lock` `log-file` `metrics` `restart-drain` `running-now-metric` `server-start` `setup-server` `shutdown` `updates` |
| Conversation | `server/` | `chat-images.ts` `chat.ts` `discuss.ts` |
| Conversation | `tests/` | `chat-images` `chat` `discuss` |
| Notifications | `docs/` | `telemetry.md` |
| Notifications | `server/` | `push.ts` `telemetry.ts` `webhook.ts` |
| Notifications | `tests/` | `push` `telemetry` `webhook` |

</details>

Nursery reads at most 200 finished attempts on visible boards. [Its session reader](server/nursery-session.ts) runs in a worker thread on demand, checks the session root and header, and slices shared sessions by attempt time. [The report](server/nursery.ts) keeps bounded tool previews in memory, not in SQLite. Only the selected trail goes to the browser. The live strip comes from `/api/running/view`. On demand the same worker reader builds [a time-lapse](server/run-story.ts) for one attempt, including live attempts. It returns short steps or one expanded step, never a whole session.

### SQLite

```mermaid
flowchart LR
  subgraph data["SQLite · topiary.sqlite"]
    db["Records (migrate.ts)"]
  end
  b["Card (board.ts)"] -->|reads and writes, SQL| db
  run["Run (worker.ts)"] -->|stores and checks identities, SQL| db
  n["Notifications (push.ts)"] -->|tracks subscriptions and notices, SQL| db
  cli["Commands (topiary.mjs)"] -->|backs up, SQLite API| db
```

<details>
<summary>SQLite files and tests</summary>

One server locks the data directory before opening the database ([server/I4](docs/personas/server.md)). Migration and backup code runs in the caller's process.

| Component | Directory | Files |
| --- | --- | --- |
| Records | `server/` | `backup.ts` `migrate.ts` `migrations/**` |
| Records | `tests/` | `database-backup` `fixtures/pre-migration.sql` `migrations` `newer-database` `pre-migration.ts` |

</details>

### Run keeper

```mermaid
flowchart TB
  subgraph keeper["Run keeper · detached Node"]
    shim["Run custody (pi-shim.mjs)"]
    steer["Wrap-up (pi-wrap-up.mjs)<br/>loaded in Pi"]
    shim -->|requests wrap-up, file| steer
  end
  worker["Run (worker.ts)"] -->|launches, stdin| shim
  shim -->|starts, CLI| pi["Pi"]:::ext
  pi -->|loads, extension API| steer
  worker -->|requests wrap-up, file| steer
  classDef ext stroke-dasharray:5 4
```

<details>
<summary>Run keeper files and tests</summary>

The shim records redacted events in `events.jsonl` and signs the process identity and exit records. The server and shim compete to claim `wrap-up-sent` so only one sends the message.

| Component | Directory | Files |
| --- | --- | --- |
| Run custody | `server/` | `pi-shim.mjs` `pi-spool.ts` |
| Run custody | `tests/` | `fixtures/pi-events/**` `fixtures/poisoned-session-request.json` `pi-shim` `pi-spool` |
| Wrap-up | `scripts/` | `pi-wrap-up.mjs` |

</details>

### CLI

```mermaid
flowchart TB
  subgraph cli["CLI · Node"]
    k["Commands (topiary.mjs)"] -->|opens, JS| t["Terminal (cli-tui.mjs)"]
    k -->|configures, JS| o["Service (service.mjs)"]
  end
  k -->|calls, HTTP| s["Requests (index.ts)"]
  t -->|calls, HTTP| s
  o -->|installs, files| host["systemd or launchd"]:::ext
  classDef ext stroke-dasharray:5 4
```

<details>
<summary>CLI files and tests</summary>

| Component | Directory | Files |
| --- | --- | --- |
| Commands | `docs/` | `cli.md` |
| Commands | `scripts/` | `cli-help.mjs` `topiary.mjs` |
| Commands | `tests/` | `topiary` |
| Terminal | `scripts/` | `cli-board.mjs` `cli-screen.mjs` `cli-style.mjs` `cli-tui.mjs` |
| Terminal | `tests/` | `cli-tui` |
| Service | `scripts/` | `doctor.mjs` `service.mjs` `version.mjs` |
| Service | `tests/` | `service` |

</details>

### Updater

```mermaid
flowchart TB
  host["systemd or launchd"]:::ext -->|fetches every 2 min, shell| j
  subgraph update["Updater · Bash and Node"]
    j["Installation (update.sh)"] -->|resolves release, Node| r["Release selection (latest-release.mjs)"]
  end
  r -->|reads release, HTTPS| g["GitHub"]:::ext
  h["Health (updates.ts)"] -->|requests install, shell| j
  j -->|stages UI, files| h
  classDef ext stroke-dasharray:5 4
```

<details>
<summary>Updater files and tests</summary>

The timer fetches the latest release or `origin/main`. The server decides when to install. Some files under `src/` also run on the server, so [restart detection](server/updates.ts) follows imports from `server/index.ts`.

| Component | Directory | Files |
| --- | --- | --- |
| Release selection | `.github/` | `workflows/release.yml` |
| Release selection | `scripts/` | `latest-release.mjs` `release.mjs` |
| Release selection | `tests/` | `release` `update-channel` |
| Installation | `scripts/` | `update.sh` |

</details>

### Browser

```mermaid
flowchart TB
  subgraph tab["Browser · React"]
    b["Board view<br/>main.tsx"] -->|opens, React| f["Card details<br/>card-details.tsx"]
    b -->|routes, React| x["Visualizer<br/>visualizer.tsx"]
    b -->|opens, React| q["Chat<br/>chat.tsx"]
    b -->|routes, React| y["Settings<br/>settings.tsx"]
    f -->|uses styles, CSS| z["Presentation<br/>style.css"]
    x -->|reads theme, CSS| z
    y -->|uses styles, CSS| z
    q -->|uses styles, CSS| z
  end
```

<details>
<summary>Browser files and tests</summary>

[Board view](src/main.tsx) and [Card details](src/card-details.tsx) each wait two seconds between polls. An open card checks push progress in that poll and again every 700 ms while busy or pushing.

| Component | Directory | Files |
| --- | --- | --- |
| Board view | `src/` | `api.ts` `approve-all.tsx` `card-lint.ts` `close-card.tsx` `command-palette.tsx` `entry.tsx` `local-merges.tsx` `main.tsx` `model.ts` `nursery.tsx` `nursery-plant.tsx` `page-header.tsx` `plan.ts` `pull-requests.tsx` `ready-check.tsx` `remote-link.ts` `repo-appearance.ts` `repo-badge.tsx` `route.ts` `run-kinds.ts` `sandbox-files.ts` `sandbox.tsx` `stale-review.ts` `today.tsx` |
| Board view | `tests/` | `app-startup-ui` `approve-all-ui` `archive-ui` `auto-retry-ui` `card-activity-ui` `card-chips.test.tsx` `card-lint` `card-search-ui` `card-sort-ui` `card-source-ui` `close-reason-ui` `command-palette-ui` `dependencies-ui` `drag-dependencies-ui` `drag-move-ui` `empty-plan-ui` `global-setup.ts` `interventions-ui` `keyboard-shortcuts-ui` `lane-status-ui` |
| Board view | `tests/` | `new-card-lane-ui` `new-cards-flows-ui` `new-cards-ui` `new-tab-repo-ui` `nursery-ui` `page-fade-ui` `plan` `priority-ui` `pull-requests-ui` `ready-check-ui` `remote-link` `repo-appearance-ui` `repository-path-ui` `route` `run-kinds` `sandbox-ui` `setup.ts` `sidebar-*` `stale-review` `today-live-ui` `today-ui` `vite.ts` |
| Board view | `src/` | `timelapse/**` |
| Board view | `tests/` | `timelapse-ui` |
| Card details | `src/` | `attachments.tsx` `attempts.tsx` `card-details.tsx` `card-history.tsx` `card-status-menu.tsx` `diff-lines.ts` `diff-themes.ts` `discussion.tsx` `pr-dialog.tsx` `pr-title.ts` `push-progress.tsx` `review-diff.ts` `review-patch.ts` `review.tsx` |
| Card details | `tests/` | `attachments-ui` `attempt-count-ui` `attempt-path-ui` `card-body-sections-ui` `card-dialog-server` `card-dialog-ui` `card-history-ui` `failure-summary-ui` `findings-ui` `known-gaps-ui` `merge-reload-ui` `pr-dialog-ui` `request-changes-ui` `review-attachments-ui` `review-diff` `review-findings-ui` `review-lanes-ui` `review-large-diff-ui` `review-navigation-ui` |
| Card details | `tests/` | `review-thread-block-ui` `rework-cost-ui` `send-back-ui` |
| Chat | `src/` | `chat-format.ts` `chat-sidebar.ts` `chat.tsx` |
| Chat | `tests/` | `chat-format` `chat-pane-ui` `chat-ui-fixture.ts` `chat-ui` |
| Visualizer | `src/` | `visualizer/**` |
| Visualizer | `tests/` | `visualizer-*` |
| Settings | `src/` | `logs.tsx` `settings.tsx` `setup.tsx` `statistics.tsx` `update-notice.tsx` `usage.ts` `web-push.ts` |
| Settings | `tests/` | `auto-merge-ui` `auto-pickup-ui` `auto-review-ui` `first-run-ui` `integration-mode-ui` `logs-ui` `merge-method-ui` `model-ladder-ui` `push-ui` `remote-url-ui` `settings-page-ui` `setup-ui` `statistics-ui` `update-notice-ui` `usage-ui` |
| Presentation | `.` | `DESIGN.md` `components.json` `index.html` |
| Presentation | `assets/` | `**` |
| Presentation | `docs/` | `images/**` |
| Presentation | `public/` | `favicon.png` `icons/**` |
| Presentation | `src/` | `apply-theme.ts` `brand-icon.tsx` `components/**` `confirm.tsx` `dialog.tsx` `error-message.tsx` `fonts/**` `grow.tsx` `lib/utils.ts` `markdown-view.tsx` `markdown.ts` `style.css` `styles/**` `theme-palettes.css` `themes.ts` `window-controls.tsx` |
| Presentation | `tests/` | `compline-theme-ui` `density-ui` `markdown-file` `markdown-ui` `markdown` `readable-errors.test.tsx` `theme-ui` |

</details>

### Push worker

```mermaid
flowchart TB
  net["Web Push"]:::ext -->|delivers, push event| p
  subgraph push["Push worker · browser background"]
    p["Notification click<br/>sw.js"]
  end
  p -->|opens, URL or postMessage| a["Board view<br/>entry.tsx"]
  classDef ext stroke-dasharray:5 4
```

<details>
<summary>Push worker files and tests</summary>

| Component | Directory | Files |
| --- | --- | --- |
| Notification click | `public/` | `sw.js` |

</details>

### iOS

```mermaid
flowchart TB
  subgraph ios["iOS · SwiftUI"]
    a["Board screens (AppStore.swift)"] -->|submits, Swift| d["Card draft (CardDraft.swift)"]
    d -->|creates or resolves, Swift| c["Server connection (APIClient.swift)"]
    a -->|polls, Swift| c
  end
  c -->|calls, HTTP| s["Requests (index.ts)"]
```

<details>
<summary>iOS files and tests</summary>

The app polls while active. A retry of the same draft on the same board reuses its key. After an edit, Card draft resolves the earlier attempt before submitting another create.

| Component | Directory | Files |
| --- | --- | --- |
| Board screens | `.github/` | `workflows/ios.yml` |
| Board screens | `ios/` | `README.md` `Topiary/App/**` `Topiary/Resources/**` `Topiary/Theme/**` `Topiary/Views/**` `TopiaryUITests/**` `project.yml` `scripts/**` |
| Card draft | `ios/` | `Topiary/Networking/CardDraft.swift` `TopiaryTests/CardDraftTests.swift` |
| Server connection | `ios/` | `Topiary/Models/**` `Topiary/Networking/APIClient.swift` `TopiaryTests/DecodingTests.swift` |

</details>

### Desktop

```mermaid
flowchart TB
  subgraph tauri["Desktop · Tauri"]
    a["Connection screen (connection.js)"] -->|connects, local IPC| w["Native window (main.rs)"]
  end
  w -->|probes, HTTP| r["Requests (index.ts)"]
  w -->|loads, webview| b["Board view (entry.tsx)"]
```

<details>
<summary>Desktop files and tests</summary>

Only the bundled connection window can manage the saved address. The remote webview loads the server's board, not a bundled server.

| Component | Directory | Files |
| --- | --- | --- |
| Connection screen | `desktop/` | `**` |
| Connection screen | `tests/` | `desktop-ui.test.mjs` |
| Native window | `.github/` | `workflows/desktop-installers.yml` |
| Native window | `docs/` | `desktop.md` |
| Native window | `scripts/` | `install-desktop.sh` |
| Native window | `src-tauri/` | `**` |
| Native window | `tests/` | `desktop-native.test.mjs` |

</details>

### Herdr

```mermaid
flowchart TB
  subgraph plugin["Herdr plugin · Node"]
    a["Pane selection (toggle.mjs)"]
    b["Running pane (pane.mjs)"]
  end
  a -->|toggles, CLI| h["Herdr"]:::ext
  h -->|launches, CLI| b
  b -->|watches, CLI| c["Commands (topiary.mjs)"]
  classDef ext stroke-dasharray:5 4
```

<details>
<summary>Herdr files and tests</summary>

| Component | Directory | Files |
| --- | --- | --- |
| Pane selection | `herdr/` | `herdr-plugin.toml` `toggle.mjs` |
| Pane selection | `tests/` | `herdr-plugin` |
| Running pane | `herdr/` | `pane.mjs` |

</details>
